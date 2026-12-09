// The Real engine's own record, kept in data-real/real.sqlite beside its other stores: a person's
// approvals of the first real buys, eToro's measured costs for each buy asked about, and when a
// person last cleared the rejection streak. Nothing here leaves the data folder.
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { InstrumentKey } from '../broker/adapter.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_sha256 TEXT NOT NULL UNIQUE,
  symbol TEXT NOT NULL,
  instrument TEXT NOT NULL,
  cost_cents INTEGER NOT NULL CHECK (cost_cents > 0),
  units REAL NOT NULL,
  limit_rate REAL NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('waiting', 'approved', 'used', 'declined', 'expired')),
  decided_at TEXT,
  decided_by TEXT
);
CREATE INDEX IF NOT EXISTS approvals_state ON approvals (state, symbol);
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

export interface Approval {
  id: number;
  symbol: string;
  instrument: InstrumentKey;
  costCents: number;
  units: number;
  limitRate: number;
  createdAt: string;
  expiresAt: string;
  state: 'waiting' | 'approved' | 'used' | 'declined' | 'expired';
  decidedAt: string | null;
}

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

const toApproval = (row: Record<string, any>): Approval => ({ id: row.id, symbol: row.symbol, instrument: row.instrument, costCents: row.cost_cents,
  units: row.units, limitRate: row.limit_rate, createdAt: row.created_at, expiresAt: row.expires_at, state: row.state, decidedAt: row.decided_at ?? null });

export function openRealStore(path: string) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
  db.exec(SCHEMA);

  function transaction<T>(run: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try { const result = run(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  // Marks every waiting or approved request past its expiry as expired.
  function expire(at: Date) {
    db.prepare("UPDATE approvals SET state = 'expired', decided_at = COALESCE(decided_at, ?) WHERE state IN ('waiting', 'approved') AND expires_at <= ?").run(at.toISOString(), at.toISOString());
  }

  // Opens a request for a person's approval of one buy and returns its token, which only the
  // dashboard page shown to that person carries; the store keeps its hash alone. One stock has at
  // most one open request at a time.
  function request(at: Date, expiryMs: number, buy: { symbol: string; instrument: InstrumentKey; costCents: number; units: number; limitRate: number }): { approval: Approval; token: string } | null {
    return transaction(() => {
      expire(at);
      const open = db.prepare("SELECT 1 FROM approvals WHERE instrument = ? AND state IN ('waiting', 'approved') LIMIT 1").get(buy.instrument);
      if (open) return null;
      const token = randomBytes(32).toString('hex');
      const id = Number(db.prepare(`INSERT INTO approvals (token_sha256, symbol, instrument, cost_cents, units, limit_rate, created_at, expires_at, state)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'waiting')`).run(sha256(token), buy.symbol, buy.instrument, buy.costCents, buy.units, buy.limitRate,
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

  // Takes the stock's approved request for the buy about to be sent, once: it is marked used in the
  // same write, so no second buy can be sent on it.
  function useApproved(at: Date, instrument: InstrumentKey): Approval | null {
    return transaction(() => {
      expire(at);
      const row = db.prepare("SELECT * FROM approvals WHERE instrument = ? AND state = 'approved' ORDER BY id LIMIT 1").get(instrument) as Record<string, any> | undefined;
      if (!row) return null;
      db.prepare("UPDATE approvals SET state = 'used' WHERE id = ?").run(row.id);
      return toApproval({ ...row, state: 'used' });
    });
  }

  // The stock's open request, waiting or approved, without using it.
  function openFor(at: Date, instrument: InstrumentKey): Approval | null {
    transaction(() => expire(at));
    const row = db.prepare("SELECT * FROM approvals WHERE instrument = ? AND state IN ('waiting', 'approved') ORDER BY id LIMIT 1").get(instrument) as Record<string, any> | undefined;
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

  return { request, decide, useApproved, openFor, pending, recent, get, recordCosts, costQuotes, getState, setState, close: () => db.close() };
}

export type RealStore = ReturnType<typeof openRealStore>;
