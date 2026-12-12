import { DatabaseSync } from 'node:sqlite';
import { cacheStatements } from '../sqlite.ts';
import { initializeLegacyStore } from '../environment.ts';
import type { InstrumentKey } from '../broker/adapter.ts';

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
  // The highest equity read strictly before the latest reading since the restart, which the
  // drawdown is measured from; none when no reading came before it.
  drawdownPeakCents: number | null;
  // The latest portfolio reading by the time it was read, and that time.
  lastCents: number | null;
  lastAt: string | null;
  // When a person last restarted after a halt; readings taken before it play no part in the peak,
  // the latest equity or the halt.
  restartAt: string | null;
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
CREATE INDEX IF NOT EXISTS ai_spend_day ON ai_spend (day);
CREATE TABLE IF NOT EXISTS intent_costs (intent_id TEXT PRIMARY KEY, cents INTEGER NOT NULL CHECK (cents > 0), at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS buy_reservations (approval INTEGER PRIMARY KEY, day TEXT NOT NULL, instrument TEXT NOT NULL, cents INTEGER NOT NULL CHECK (cents > 0), intent_id TEXT);
CREATE TABLE IF NOT EXISTS equity_readings (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  day TEXT NOT NULL,
  cents INTEGER NOT NULL CHECK (cents > 0),
  source TEXT NOT NULL CHECK (source IN ('reading', 'restart'))
);
DROP INDEX IF EXISTS equity_readings_once;
CREATE UNIQUE INDEX IF NOT EXISTS equity_readings_seen_once ON equity_readings (at, cents) WHERE source = 'reading';
CREATE INDEX IF NOT EXISTS equity_readings_source ON equity_readings (source, seq);
CREATE INDEX IF NOT EXISTS equity_readings_day ON equity_readings (day, at);
`;

// Thrown when saved safety state is present but not in the shape the engine wrote, so the engine
// blocks instead of reading it as off or clear.
export class UnreadableStateError extends Error {}

export function openRiskStore(path: string, owner?: 'ibkr-recorded') {
  const db = new DatabaseSync(path);
  cacheStatements(db);
  db.exec('PRAGMA busy_timeout = 5000;');
  initializeLegacyStore(db, path, SCHEMA, owner);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
  // reserved rows hold a planning call's most it may cost until its charge is known.
  if (!(db.prepare('PRAGMA table_info(ai_spend)').all() as { name: string }[]).some(column => column.name === 'state')) {
    db.exec("ALTER TABLE ai_spend ADD COLUMN state TEXT NOT NULL DEFAULT 'charged' CHECK (state IN ('charged', 'reserved'))");
  }
  // A file from before instrument keys keeps each reservation's eToro id; the eToro-only build wrote
  // them all, so each becomes its etoro: key. The table is rebuilt in one transaction, so a
  // reservation is never missing; a pre-key build still writing to the file then fails its reads,
  // and its engine blocks the buy. The column is checked inside the transaction, so a second
  // process opening the file at the same time finds the table already rebuilt.
  db.exec('BEGIN IMMEDIATE');
  try {
    if ((db.prepare('PRAGMA table_info(buy_reservations)').all() as { name: string }[]).some(column => column.name === 'instrument_id')) {
      db.exec(`CREATE TABLE buy_reservations_keyed (approval INTEGER PRIMARY KEY, day TEXT NOT NULL, instrument TEXT NOT NULL, cents INTEGER NOT NULL CHECK (cents > 0), intent_id TEXT);
        INSERT INTO buy_reservations_keyed (approval, day, instrument, cents, intent_id) SELECT approval, day, 'etoro:' || instrument_id, cents, intent_id FROM buy_reservations;
        DROP TABLE buy_reservations;
        ALTER TABLE buy_reservations_keyed RENAME TO buy_reservations;`);
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }

  const readState = db.prepare('SELECT value FROM risk_state WHERE key = ?');
  const writeState = db.prepare('INSERT INTO risk_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  // undefined when nothing was ever saved under the key; a saved null comes back as null.
  const get = (key: string): unknown => {
    const row = readState.get(key) as { value: string } | undefined;
    return row ? JSON.parse(row.value) : undefined;
  };
  const set = (key: string, value: unknown) => { writeState.run(key, JSON.stringify(value)); };
  const clear = (key: string) => { db.prepare('DELETE FROM risk_state WHERE key = ?').run(key); };

  const insertEvent = db.prepare(`INSERT INTO risk_events (at, day, kind, gate, gate_name, limit_name, symbol, before_cents, after_cents, detail)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

  // Returns the row's seq.
  function logEvent(at: Date, event: Omit<RiskEvent, 'seq' | 'at' | 'day'>): number {
    return Number(insertEvent.run(at.toISOString(), londonDate(at), event.kind, event.gate, event.gateName, event.limit, event.symbol, event.beforeCents, event.afterCents, event.detail).lastInsertRowid);
  }

  const listEvents = db.prepare('SELECT * FROM risk_events WHERE seq <= ? AND seq > ? ORDER BY seq DESC LIMIT ?');
  function events(limit = 100, from = Number.MAX_SAFE_INTEGER, after = 0): RiskEvent[] {
    return (listEvents.all(from, after, limit) as Record<string, any>[]).map(row => ({
      seq: row.seq, at: row.at, day: row.day, kind: row.kind, gate: row.gate, gateName: row.gate_name, limit: row.limit_name,
      symbol: row.symbol, beforeCents: row.before_cents, afterCents: row.after_cents, detail: row.detail ?? null }));
  }

  // Approved buys and closes count toward the day's order limit; a forced close during a drawdown
  // halt is journaled as 'forced close' and does not.
  const ordersApprovedOn = (day: string) => (db.prepare("SELECT COUNT(*) AS n FROM risk_events WHERE day = ? AND kind = 'approve' AND limit_name IN ('buy', 'close')").get(day) as { n: number }).n;
  // Orders approved for a stock since a time, newest first: buys and closes of every kind, the
  // forced and flatten closes included; one shown never to have been sent is renamed and left out.
  const approvedOrders = (symbol: string, since: string) => (db.prepare(`SELECT at, limit_name FROM risk_events WHERE kind = 'approve' AND symbol = ? AND at >= ?
    AND limit_name IN ('buy', 'close', 'forced close', 'flatten close') ORDER BY at DESC, seq DESC`).all(symbol, since) as { at: string; limit_name: string }[])
    .map(row => ({ at: row.at, kind: row.limit_name === 'buy' ? 'buy' as const : 'close' as const }));
  // A release edits an older row without a new sequence. Only a running history index
  // needs the changed keys, and no copy belongs in the ledger.
  let released: Set<number> | undefined;
  let releases = 0;
  const version = db.prepare('PRAGMA data_version');
  const eventsRevision = () => `${version.get()!.data_version}:${releases}`;
  function releasedApprovals() {
    const ids = released ?? new Set<number>();
    released = new Set();
    return ids;
  }

  // An approved order shown never to have been sent gives its day's slot back, and no longer counts
  // toward the churn brakes: its row stays in the journal, renamed so it no longer counts. A forced or
  // flatten close holds no day's slot, but is renamed the same way for the brakes.
  function releaseApproval(seq: number) {
    const changed = transaction(() => {
      const result = db.prepare("UPDATE risk_events SET limit_name = limit_name || ' not sent' WHERE seq = ? AND kind = 'approve' AND limit_name IN ('buy', 'close', 'forced close', 'flatten close')").run(seq);
      db.prepare('DELETE FROM buy_reservations WHERE approval = ?').run(seq);
      return result.changes;
    });
    if (changed) {
      releases++;
      released?.add(seq);
    }
  }

  // A buy approved to be sent holds its stock and cost here from the moment of approval until the
  // journal's intent for it carries its cost, so a writer sharing the store counts it even before
  // the journal shows it. Only today's count: one from an earlier day can no longer be sent.
  function reserveBuy(approval: number, day: string, instrument: InstrumentKey, cents: number) {
    db.prepare('INSERT INTO buy_reservations (approval, day, instrument, cents, intent_id) VALUES (?, ?, ?, ?, NULL)').run(approval, day, instrument, cents);
  }
  const openReservations = (day: string) => (db.prepare('SELECT instrument, cents FROM buy_reservations WHERE day = ? AND intent_id IS NULL ORDER BY approval').all(day) as { instrument: InstrumentKey; cents: number }[])
    .map(row => ({ instrument: row.instrument, notionalCents: row.cents, orderId: null }));

  // The US cents an open order intent was approved at, saved under the journal's intent id before
  // the order is written to the venue; the buy's reservation passes to the intent in the same write.
  function bindIntentCost(intentId: string, cents: number, at: Date, approval: number | null = null) {
    if (!Number.isSafeInteger(cents) || cents <= 0) throw new RangeError('Cost must be whole positive cents');
    transaction(() => {
      db.prepare('INSERT INTO intent_costs (intent_id, cents, at) VALUES (?, ?, ?)').run(intentId, cents, at.toISOString());
      if (approval !== null) db.prepare('UPDATE buy_reservations SET intent_id = ? WHERE approval = ?').run(intentId, approval);
    });
  }
  // Every equity reading by the time the portfolio was read, and each restart with the equity it
  // set, so the loss rules can be worked out again from all readings whatever order they arrive in.
  // Times are ISO strings from toISOString, so they sort as text. The same reading seen again, as
  // when each check passes the same portfolio, is kept once; addReading says whether it was new.
  const insertReading = db.prepare('INSERT OR IGNORE INTO equity_readings (at, day, cents, source) VALUES (?, ?, ?, ?)');
  const addReading = (at: string, cents: number, source: 'reading' | 'restart') => insertReading.run(at, londonDate(new Date(at)), cents, source).changes > 0;
  // The day's start and the lowest reading taken after it. Readings with the same time cannot be
  // ordered, so none of them is a fall from another: the start is the highest of the day's
  // earliest readings, and the low comes only from readings taken strictly later.
  const dayReadings = (day: string) => {
    const first = db.prepare("SELECT at, MAX(cents) AS cents FROM equity_readings WHERE day = ? AND source = 'reading' AND at = (SELECT MIN(at) FROM equity_readings WHERE day = ? AND source = 'reading')").get(day, day) as { at: string | null; cents: number | null };
    if (first.at === null) return null;
    const low = db.prepare("SELECT MIN(cents) AS n FROM equity_readings WHERE day = ? AND source = 'reading' AND at > ?").get(day, first.at) as { n: number | null };
    return { firstCents: first.cents!, lowCents: low.n };
  };
  // Readings that count toward the peak and the halt: those read after the latest restart, with the
  // restart's own equity as the first of them. A reading with the restart's own time cannot be
  // ordered against it, so it counts as from before the restart, wherever it was saved.
  // A fall is a later reading under an earlier one, so readings with the same time never pair.
  const restartSeq = () => (db.prepare("SELECT MAX(seq) AS n FROM equity_readings WHERE source = 'restart'").get() as { n: number | null }).n ?? 0;
  function sinceRestart(restartAt: string | null) {
    const since = restartAt ?? '';
    const seq = restartSeq();
    const one = (sql: string, ...args: (string | number)[]) => (db.prepare(sql).get(since, seq, ...args) as { n: number | null }).n;
    const where = "((source = 'reading' AND at > ?) OR seq = ?)";
    return {
      peakCents: one(`SELECT MAX(cents) AS n FROM equity_readings WHERE ${where}`),
      highestBefore: (at: string) => one(`SELECT MAX(cents) AS n FROM equity_readings WHERE ${where} AND at < ?`, at),
      lowestAfter: (at: string) => one(`SELECT MIN(cents) AS n FROM equity_readings WHERE ${where} AND source = 'reading' AND at > ?`, at),
    };
  }

  const intentCost = (intentId: string) => (db.prepare('SELECT cents FROM intent_costs WHERE intent_id = ?').get(intentId) as { cents: number } | undefined)?.cents ?? null;

  // Each value is either never saved or in the shape markEquity and restart write: a real calendar
  // day, whole positive cents, and a day saved only together with the equity it started at and a
  // peak. A peak without a day is what a restart before any reading leaves.
  const readLoss = <T>(key: string, valid: (value: unknown) => boolean, read: (key: string) => unknown = get): T | null => {
    const value = read(key);
    if (value === undefined) return null;
    if (!valid(value)) throw new UnreadableStateError(`Saved ${key} cannot be read`);
    return value as T;
  };
  const calendarDay = (value: unknown) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
  const readingTime = (value: unknown) => typeof value === 'string' && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;
  const positiveCents = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0;
  const lossHalted = (read: (key: string) => unknown = get) => readLoss<boolean>('loss.halted', value => typeof value === 'boolean', read) === true;
  // The latest time of any saved reading or restart.
  const latestReadingAt = () => (db.prepare('SELECT MAX(at) AS at FROM equity_readings').get() as { at: string | null }).at;
  // All the loss keys come from one statement, so a reader outside a transaction never pairs keys
  // from two commits, such as one commit's drawdown peak with the next one's latest equity.
  function lossState(): LossState {
    const saved = new Map((db.prepare("SELECT key, value FROM risk_state WHERE key LIKE 'loss.%'").all() as { key: string; value: string }[]).map(row => [row.key, row.value]));
    const read = (key: string): unknown => { const text = saved.get(key); return text === undefined ? undefined : JSON.parse(text); };
    const state = { day: readLoss<string>('loss.day', calendarDay, read), dayStartCents: readLoss<number>('loss.dayStart', positiveCents, read), peakCents: readLoss<number>('loss.peak', positiveCents, read), drawdownPeakCents: readLoss<number>('loss.drawdownPeak', positiveCents, read),
      lastCents: readLoss<number>('loss.last', positiveCents, read), lastAt: readLoss<string>('loss.lastAt', readingTime, read), restartAt: readLoss<string>('loss.restartAt', readingTime, read), pausedDay: readLoss<string>('loss.pausedDay', calendarDay, read), halted: lossHalted(read) };
    if ((state.day === null) !== (state.dayStartCents === null)) throw new UnreadableStateError('Saved loss.day and loss.dayStart do not match');
    if (state.day !== null && state.peakCents === null) throw new UnreadableStateError('Saved loss.day has no saved peak');
    // markEquity and restart save the latest equity with its time, and a restart with both.
    if ((state.lastCents === null) !== (state.lastAt === null)) throw new UnreadableStateError('Saved loss.last and loss.lastAt do not match');
    if (state.restartAt !== null && state.lastAt === null) throw new UnreadableStateError('Saved loss.restartAt has no saved latest equity');
    return state;
  }

  // Runs a change to several state keys as one transaction, so a stop part-way never leaves a
  // halt recorded without its peak, or the reverse. Inside another transaction it is a savepoint.
  function transaction<T>(run: () => T): T {
    const nested = db.isTransaction;
    db.exec(nested ? 'SAVEPOINT change' : 'BEGIN IMMEDIATE');
    try { const result = run(); db.exec(nested ? 'RELEASE change' : 'COMMIT'); return result; } catch (error) {
      db.exec(nested ? 'ROLLBACK TO change; RELEASE change' : 'ROLLBACK'); throw error;
    }
  }

  // Runs a check whose writes are thrown away afterwards, so a preview reads the live state and
  // its rows but changes nothing a later decision reads.
  function preview<T>(run: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try { return run(); } finally { db.exec('ROLLBACK'); }
  }

  // Charged spend plus every open reservation for the London day.
  const spentOn = (day: string) => (db.prepare('SELECT COALESCE(SUM(micros), 0) AS n FROM ai_spend WHERE day = ?').get(day) as { n: number }).n;
  const insertSpend = db.prepare('INSERT INTO ai_spend (at, day, micros, purpose, state) VALUES (?, ?, ?, ?, ?)');
  const wholeMicros = (micros: number) => { if (!Number.isSafeInteger(micros) || micros < 0) throw new RangeError('Spend must be whole non-negative micro-dollars'); };
  function recordSpend(at: Date, micros: number, purpose: string) {
    wholeMicros(micros);
    insertSpend.run(at.toISOString(), londonDate(at), micros, purpose, 'charged');
  }
  // Reserves maxMicros for one call when the day's spend and reservations leave room under
  // capMicros, in one transaction so two callers cannot both take the last room. Returns the
  // reservation's id, or null when there is no room.
  function reserveSpend(at: Date, maxMicros: number, capMicros: number, purpose: string): number | null {
    wholeMicros(maxMicros);
    return transaction(() => {
      if (spentOn(londonDate(at)) + maxMicros > capMicros) return null;
      return Number(insertSpend.run(at.toISOString(), londonDate(at), maxMicros, purpose, 'reserved').lastInsertRowid);
    });
  }
  // Replaces a reservation with what the call was charged, on the day it was reserved, whatever the
  // charge: a charge over the reservation is recorded in full and returned as the overage, with
  // the day's total after it.
  function settleSpend(id: number, micros: number): { overReservationMicros: number; dayMicros: number } {
    wholeMicros(micros);
    return transaction(() => {
      const row = db.prepare("SELECT micros, day FROM ai_spend WHERE seq = ? AND state = 'reserved'").get(id) as { micros: number; day: string } | undefined;
      if (!row) throw new RangeError(`No open spend reservation ${id}`);
      db.prepare("UPDATE ai_spend SET micros = ?, state = 'charged' WHERE seq = ?").run(micros, id);
      return { overReservationMicros: Math.max(0, micros - row.micros), dayMicros: spentOn(row.day) };
    });
  }

  return { get, set, clear, transaction, preview, logEvent, events, eventsRevision, releasedApprovals, ordersApprovedOn, approvedOrders, releaseApproval, reserveBuy, openReservations, bindIntentCost, intentCost, addReading, dayReadings, sinceRestart, latestReadingAt, lossState, lossHalted, spentOn, recordSpend, reserveSpend, settleSpend,
    close: () => db.close() };
}

export type RiskStore = ReturnType<typeof openRiskStore>;
