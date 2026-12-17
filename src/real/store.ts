// The Real engine's own record, kept in data-real/real.sqlite beside its other stores: a person's
// approvals of the first real orders, buys and closes alike, eToro's measured costs for each buy asked about, and when a
// person last cleared the rejection streak. Nothing here leaves the data folder.
import { DatabaseSync } from 'node:sqlite';
import { initializeLegacyStore, type IsolatedOwner } from '../environment.ts';
import { cacheStatements } from '../sqlite.ts';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { InstrumentKey } from '../broker/adapter.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_sha256 TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('buy', 'close')),
  symbol TEXT NOT NULL,
  instrument TEXT NOT NULL,
  position_id INTEGER,
  cost_cents INTEGER NOT NULL CHECK (cost_cents >= 0),
  units REAL,
  limit_rate REAL,
  decision TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('waiting', 'approved', 'used', 'changed', 'declined', 'expired')),
  decided_at TEXT,
  decided_by TEXT,
  CHECK ((kind = 'buy' AND position_id IS NULL AND cost_cents > 0 AND units > 0 AND limit_rate > 0) OR (kind = 'close' AND position_id > 0))
);
CREATE INDEX IF NOT EXISTS approvals_state ON approvals (state, kind, instrument, position_id);
CREATE TABLE IF NOT EXISTS cost_quotes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  symbol TEXT NOT NULL,
  instrument TEXT NOT NULL,
  cost_cents INTEGER NOT NULL,
  spread_bps INTEGER,
  total_bps INTEGER,
  verdict TEXT NOT NULL,
  answer TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS real_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

// A buy is approved for its stock, cost, units and limit, and for the one decision that asked for it:
// a scheduled run's fire time, or every-check for an engine that decides at every check. A close is
// approved for its one position. The order sent on an approval may cost and buy no more, at no higher
// limit, than the person was shown.
export interface Approval {
  id: number;
  kind: 'buy' | 'close';
  symbol: string;
  instrument: InstrumentKey;
  positionId: number | null;
  costCents: number;
  units: number | null;
  limitRate: number | null;
  decision: string | null;
  createdAt: string;
  expiresAt: string;
  state: 'waiting' | 'approved' | 'used' | 'changed' | 'declined' | 'expired';
  decidedAt: string | null;
}

export type ApprovalTarget = { kind: 'buy'; instrument: InstrumentKey } | { kind: 'close'; positionId: number };
export type ApprovalRequest =
  | { kind: 'buy'; symbol: string; instrument: InstrumentKey; costCents: number; units: number; limitRate: number; decision: string }
  | { kind: 'close'; symbol: string; instrument: InstrumentKey; positionId: number; costCents: number; units: number | null };

export interface CostRecord {
  at: string;
  symbol: string;
  instrument: InstrumentKey;
  costCents: number;
  spreadBps: number | null;
  totalBps: number | null;
  verdict: string;
  answer: unknown;
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
// 256 bits from the system's random source, written as 64 hex characters.
const TOKEN = /^[0-9a-f]{64}$/;

const toApproval = (row: Record<string, any>): Approval => ({ id: row.id, kind: row.kind, symbol: row.symbol, instrument: row.instrument, positionId: row.position_id ?? null,
  costCents: row.cost_cents, units: row.units ?? null, limitRate: row.limit_rate ?? null, decision: row.decision ?? null, createdAt: row.created_at, expiresAt: row.expires_at, state: row.state,
  decidedAt: row.decided_at ?? null });

// A buy's open request is found by its stock, a close's by its position.
const targetWhere = (target: ApprovalTarget): [string, (string | number)[]] => target.kind === 'buy'
  ? ["kind = 'buy' AND instrument = ?", [target.instrument]]
  : ["kind = 'close' AND position_id = ?", [target.positionId]];

export function openRealStore(path: string, owner?: IsolatedOwner) {
  const db = new DatabaseSync(path);
  cacheStatements(db);
  db.exec('PRAGMA busy_timeout = 5000;');
  if (owner !== undefined) initializeLegacyStore(db, path, SCHEMA, owner);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
  if (owner === undefined) db.exec(SCHEMA);
  // A store made before buys named their decision gains the column; its older requests name none,
  // so no decision can send on them.
  if (!(db.prepare('PRAGMA table_info(approvals)').all() as { name: string }[]).some(column => column.name === 'decision')) db.exec('ALTER TABLE approvals ADD COLUMN decision TEXT');

  function transaction<T>(run: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try { const result = run(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  // Marks every waiting or approved request past its expiry as expired.
  function expire(at: Date) {
    db.prepare("UPDATE approvals SET state = 'expired', decided_at = COALESCE(decided_at, ?) WHERE state IN ('waiting', 'approved') AND expires_at <= ?").run(at.toISOString(), at.toISOString());
  }

  // Opens a request for a person's approval of one order and returns its token, which only the
  // dashboard page shown to that person carries; the store keeps its hash alone. One stock's buy and
  // one position's close each have at most one open request at a time.
  function request(at: Date, expiryMs: number, order: ApprovalRequest): { approval: Approval; token: string } | null {
    const target: ApprovalTarget = order.kind === 'buy' ? { kind: 'buy', instrument: order.instrument } : { kind: 'close', positionId: order.positionId };
    return transaction(() => {
      expire(at);
      const [where, args] = targetWhere(target);
      const open = db.prepare(`SELECT 1 FROM approvals WHERE ${where} AND state IN ('waiting', 'approved') LIMIT 1`).get(...args);
      if (open) return null;
      const token = randomBytes(32).toString('hex');
      const id = Number(db.prepare(`INSERT INTO approvals (token_sha256, kind, symbol, instrument, position_id, cost_cents, units, limit_rate, decision, created_at, expires_at, state)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting')`).run(sha256(token), order.kind, order.symbol, order.instrument,
        order.kind === 'close' ? order.positionId : null, order.costCents, order.units, order.kind === 'buy' ? order.limitRate : null,
        order.kind === 'buy' ? order.decision : null,
        at.toISOString(), new Date(at.getTime() + expiryMs).toISOString()).lastInsertRowid);
      return { approval: get(id)!, token };
    });
  }

  function get(id: number): Approval | null {
    const row = db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as Record<string, any> | undefined;
    return row ? toApproval(row) : null;
  }

  // A person's answer to one request, by its token. The token is good once: a request that was
  // answered, expired or is unknown is refused, and the comparison takes the same time whatever it holds.
  function decide(at: Date, id: number, token: string, approve: boolean, by: string): { ok: true; approval: Approval } | { ok: false; reason: string } {
    if (!Number.isSafeInteger(id) || typeof token !== 'string' || !TOKEN.test(token)) return { ok: false, reason: 'Unknown approval request' };
    return transaction(() => {
      expire(at);
      const row = db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as Record<string, any> | undefined;
      if (!row) return { ok: false as const, reason: 'Unknown approval request' };
      const given = Buffer.from(sha256(token), 'hex');
      const kept = Buffer.from(row.token_sha256, 'hex');
      if (given.length !== kept.length || !timingSafeEqual(given, kept)) return { ok: false as const, reason: 'Unknown approval request' };
      if (row.state !== 'waiting') return { ok: false as const, reason: `The request is ${row.state}` };
      db.prepare('UPDATE approvals SET state = ?, decided_at = ?, decided_by = ? WHERE id = ?').run(approve ? 'approved' : 'declined', at.toISOString(), by, id);
      return { ok: true as const, approval: get(id)! };
    });
  }

  // Takes the approved request for the order about to be sent, once: the one numbered id when given,
  // and only while it is still approved for that target. matches names how the order differs from
  // what the person approved, or null; a match is marked used and a mismatch changed in the same
  // write, so no second order is sent on it and a changed order is asked about afresh.
  function useApproved(at: Date, target: ApprovalTarget, matches: (approval: Approval) => string | null, id?: number): { approval: Approval; mismatch: string | null } | null {
    return transaction(() => {
      expire(at);
      const [where, args] = targetWhere(target);
      const [byId, idArgs]: [string, number[]] = id === undefined ? ['', []] : [' AND id = ?', [id]];
      const row = db.prepare(`SELECT * FROM approvals WHERE ${where}${byId} AND state = 'approved' ORDER BY id LIMIT 1`).get(...args, ...idArgs) as Record<string, any> | undefined;
      if (!row) return null;
      const mismatch = matches(toApproval(row));
      const state = mismatch === null ? 'used' : 'changed';
      db.prepare('UPDATE approvals SET state = ? WHERE id = ?').run(state, row.id);
      return { approval: toApproval({ ...row, state }), mismatch };
    });
  }

  // Ends an open request that a different decision now replaces, so that decision can ask afresh;
  // nothing is sent on it afterwards.
  function supersede(at: Date, id: number) {
    db.prepare("UPDATE approvals SET state = 'changed', decided_at = COALESCE(decided_at, ?) WHERE id = ? AND state IN ('waiting', 'approved')").run(at.toISOString(), id);
  }

  // The open request for a stock's buy or a position's close, waiting or approved, without using it.
  function openFor(at: Date, target: ApprovalTarget): Approval | null {
    transaction(() => expire(at));
    const [where, args] = targetWhere(target);
    const row = db.prepare(`SELECT * FROM approvals WHERE ${where} AND state IN ('waiting', 'approved') ORDER BY id LIMIT 1`).get(...args) as Record<string, any> | undefined;
    return row ? toApproval(row) : null;
  }

  function pending(at: Date): Approval[] {
    transaction(() => expire(at));
    return (db.prepare("SELECT * FROM approvals WHERE state IN ('waiting', 'approved') ORDER BY id").all() as Record<string, any>[]).map(toApproval);
  }

  function recent(limit = 20): Approval[] {
    return (db.prepare('SELECT * FROM approvals ORDER BY id DESC LIMIT ?').all(limit) as Record<string, any>[]).map(toApproval);
  }

  function recordCosts(record: CostRecord) {
    db.prepare('INSERT INTO cost_quotes (at, symbol, instrument, cost_cents, spread_bps, total_bps, verdict, answer) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(record.at, record.symbol, record.instrument, record.costCents, record.spreadBps, record.totalBps, record.verdict, JSON.stringify(record.answer));
  }

  function costQuotes(limit = 20): CostRecord[] {
    return (db.prepare('SELECT * FROM cost_quotes ORDER BY seq DESC LIMIT ?').all(limit) as Record<string, any>[]).map(row => ({ at: row.at, symbol: row.symbol,
      instrument: row.instrument, costCents: row.cost_cents, spreadBps: row.spread_bps, totalBps: row.total_bps, verdict: row.verdict, answer: JSON.parse(row.answer) }));
  }

  const getState = (key: string): string | null => (db.prepare('SELECT value FROM real_state WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
  const setState = (key: string, value: string) => { db.prepare('INSERT INTO real_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value); };

  return { request, decide, useApproved, supersede, openFor, pending, recent, get, recordCosts, costQuotes, getState, setState, close: () => db.close() };
}

export type RealStore = ReturnType<typeof openRealStore>;
