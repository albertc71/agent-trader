import { DatabaseSync } from 'node:sqlite';

// The risk engine's own SQLite record: the dashboard's kill switch, the loss-rule state, the clamp
// journal and the AI spend ledger. Days are London calendar days, the trader's home market.

const londonDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' });
export const londonDate = (at: Date) => londonDay.format(at);

export type EventKind = 'clamp' | 'block' | 'approve';

export interface RiskEvent {
  seq: number;
  at: string;
  day: string;
  kind: EventKind;
  gate: number;
  gateName: string;
  limit: string;
  symbol: string;
  beforeCents: number;
  afterCents: number;
  detail: string | null;
}

export interface LossState {
  day: string | null;
  dayStartCents: number | null;
  peakCents: number | null;
  pausedDay: string | null;
  halted: boolean;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS risk_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS risk_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  day TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('clamp', 'block', 'approve')),
  gate INTEGER NOT NULL,
  gate_name TEXT NOT NULL,
  limit_name TEXT NOT NULL,
  symbol TEXT NOT NULL,
  before_cents INTEGER NOT NULL,
  after_cents INTEGER NOT NULL,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS risk_events_day ON risk_events (day, kind);
CREATE TABLE IF NOT EXISTS ai_spend (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  day TEXT NOT NULL,
  micros INTEGER NOT NULL CHECK (micros >= 0),
  purpose TEXT NOT NULL
);
`;

export function openRiskStore(path: string) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
  db.exec(SCHEMA);

  const readState = db.prepare('SELECT value FROM risk_state WHERE key = ?');
  const writeState = db.prepare('INSERT INTO risk_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const get = (key: string): unknown => {
    const row = readState.get(key) as { value: string } | undefined;
    return row ? JSON.parse(row.value) : null;
  };
  const set = (key: string, value: unknown) => { writeState.run(key, JSON.stringify(value)); };

  const insertEvent = db.prepare(`INSERT INTO risk_events (at, day, kind, gate, gate_name, limit_name, symbol, before_cents, after_cents, detail)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

  function logEvent(at: Date, event: Omit<RiskEvent, 'seq' | 'at' | 'day'>) {
    insertEvent.run(at.toISOString(), londonDate(at), event.kind, event.gate, event.gateName, event.limit, event.symbol, event.beforeCents, event.afterCents, event.detail);
  }

  function events(limit = 100): RiskEvent[] {
    return (db.prepare('SELECT * FROM risk_events ORDER BY seq DESC LIMIT ?').all(limit) as Record<string, any>[]).map(row => ({
      seq: row.seq, at: row.at, day: row.day, kind: row.kind, gate: row.gate, gateName: row.gate_name, limit: row.limit_name,
      symbol: row.symbol, beforeCents: row.before_cents, afterCents: row.after_cents, detail: row.detail ?? null }));
  }

  const buysApprovedOn = (day: string) => (db.prepare("SELECT COUNT(*) AS n FROM risk_events WHERE day = ? AND kind = 'approve' AND limit_name = 'buy'").get(day) as { n: number }).n;

  // The US cents the engine last approved an open order at, found by the order's saved text.
  const approvedCost = (detail: string) => (db.prepare("SELECT after_cents AS n FROM risk_events WHERE kind = 'approve' AND limit_name = 'buy' AND detail = ? ORDER BY seq DESC LIMIT 1").get(detail) as { n: number } | undefined)?.n ?? null;

  function lossState(): LossState {
    return { day: get('loss.day') as string | null, dayStartCents: get('loss.dayStart') as number | null, peakCents: get('loss.peak') as number | null,
      pausedDay: get('loss.pausedDay') as string | null, halted: get('loss.halted') === true };
  }

  // Runs a change to several state keys as one transaction, so a stop part-way never leaves a
  // halt recorded without its peak, or the reverse.
  function transaction<T>(run: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try { const result = run(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  const spentOn = (day: string) => (db.prepare('SELECT COALESCE(SUM(micros), 0) AS n FROM ai_spend WHERE day = ?').get(day) as { n: number }).n;
  const insertSpend = db.prepare('INSERT INTO ai_spend (at, day, micros, purpose) VALUES (?, ?, ?, ?)');
  function recordSpend(at: Date, micros: number, purpose: string) {
    if (!Number.isSafeInteger(micros) || micros < 0) throw new RangeError('Spend must be whole non-negative micro-dollars');
    insertSpend.run(at.toISOString(), londonDate(at), micros, purpose);
  }

  return { get, set, transaction, logEvent, events, buysApprovedOn, approvedCost, lossState, spentOn, recordSpend, close: () => db.close() };
}

export type RiskStore = ReturnType<typeof openRiskStore>;
