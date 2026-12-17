import { candidates, historyIndex } from '../history-index.ts';
import { lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { cacheStatements } from '../sqlite.ts';
import { assertLegacyStore, assertOwnedStore, initializeLegacyStore, isIbkrOwner, type IsolatedOwner } from '../environment.ts';
import { randomUUID } from 'node:crypto';
import { BrokerStatusError, BrokerUnconfirmedError, NotSentError, refusedBeforeExecution } from '../broker/errors.ts';
import { instrumentKey, isInstrumentKey } from '../broker/adapter.ts';
import type { BrokerAdapter, ClosedPosition, Fill, InstrumentKey, OpenOrder, VenueExit } from '../broker/adapter.ts';
import type { CloseRecord, TradeHistory } from '../risk/brakes.ts';
import type { StrategyBuy } from '../lab/live.ts';

// Every order intent is written to SQLite before it is sent, and what is sent is the saved copy, so
// a caller changing its own object later cannot send something other than what was saved. An
// intent is sent at most once: the journal has no way to send a saved intent again, and one left
// saved by a stopped run becomes unknown, never resent. Its outcome is settled only by looking the
// order up by its number. While an intent is unresolved, the journal refuses a new intent for the
// same instrument, position or order, so a caller cannot resend it under a new id either.
//
// The journal serves any venue: an open's subject names its instrument by its venue-scoped key, such
// as instrument:etoro:1001, so two venues' instruments never share a subject.

export type IntentKind = 'open' | 'close' | 'cancel' | 'edit';

// saved: written, send not answered yet. refused: nothing was sent, or eToro answered with a 4xx
// other than 408 and 409, which it raises before acting, so no order exists. accepted: eToro took it
// and gave an order number where it has one. unknown: no usable answer, or a 3xx, 5xx, 408 or 409
// answer that does not show whether eToro acted, so the order may or may not exist. terminal-partial: a close eToro
// ended part-filled, which a person reconciles in eToro, so it keeps holding its position.
// operator-resolved: a person checked in eToro an intent the journal cannot settle by lookup and
// released it, with a reason kept in operator_actions.
export type IntentState =
  | 'saved' | 'refused' | 'accepted' | 'unknown' | 'pending' | 'partial'
  | 'filled' | 'partial-terminal' | 'filled-closed' | 'rejected' | 'cancelled' | 'closed' | 'terminal-partial' | 'done'
  | 'operator-resolved';

// States that show an order never filled, unless a fill was recorded before one.
const NEVER_FILLED: readonly IntentState[] = ['refused', 'rejected', 'cancelled'];

export const UNRESOLVED: readonly IntentState[] = ['saved', 'accepted', 'unknown', 'pending', 'partial', 'terminal-partial'];

export interface Intent {
  id: string;
  kind: IntentKind;
  subject: string;
  payload: unknown;
  state: IntentState;
  orderId: number | null;
  positionId: number | null;
  detail: string | null;
  lookups: number;
  createdAt: string;
  updatedAt: string;
}

export type Lookups = Pick<BrokerAdapter, 'lookupOpen' | 'lookupClose' | 'portfolio' | 'closedPositions'> & Pick<Partial<BrokerAdapter>, 'lookupOpenByRequestId'>;

// Units within this of each other differ only by floating-point roundoff in sums of eToro's fractional
// units; any larger gap, however small, is real units left unvalued.
export const UNITS_ROUNDOFF = 1e-9;

// The states of a close the app sent, with an order number, that a lookup can still settle: such a
// close may still bring its own fill. An unknown close without an order number and a terminal-partial
// close are never looked up again (stuckReason), so they are not among them.
const CLOSE_SETTLES_BY_LOOKUP = UNRESOLVED.filter(state => state !== 'saved' && state !== 'terminal-partial');

// eToro's closed-trade history reaches back less than a year.
const HISTORY_DAYS = 364;
const DAY_MS = 86_400_000;

// Files written before instrument keys existed came from the eToro-only build: their open subjects
// read instrument:1001 and their payloads carry eToro's numeric instrumentId.
const LEGACY_VENUE = 'etoro';
const LEGACY_OPEN_SUBJECT = "subject GLOB 'instrument:[1-9]*' AND subject NOT GLOB 'instrument:*:*'";

const openSubject = (instrument: InstrumentKey) => `instrument:${instrument}`;

// The subjects that cover the same instrument, position or order as this one: an eToro open's
// pre-key spelling too, so a row a pre-key build saves while this one runs still blocks.
function sameSubjects(subject: string): string[] {
  const legacy = /^instrument:etoro:([1-9]\d*)$/.exec(subject);
  return legacy ? [subject, `instrument:${legacy[1]}`] : [subject];
}

// The instrument an open or cancel intent acts on, read from its saved payload in either spelling.
export function intentInstrument(payload: unknown): InstrumentKey | null {
  const saved = payload && typeof payload === 'object' ? payload as Record<string, unknown> : null;
  if (!saved) return null;
  if (isInstrumentKey(saved.instrument)) return saved.instrument;
  const id = saved.instrumentId;
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? instrumentKey(LEGACY_VENUE, id) : null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS intents (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('open', 'close', 'cancel', 'edit')),
  subject TEXT NOT NULL,
  payload TEXT NOT NULL,
  state TEXT NOT NULL,
  order_id INTEGER,
  position_id INTEGER,
  detail TEXT,
  lookups INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS intent_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  intent_id TEXT NOT NULL REFERENCES intents(id),
  at TEXT NOT NULL,
  state TEXT NOT NULL,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS intents_open ON intents (subject, state);
CREATE INDEX IF NOT EXISTS intents_recent ON intents (updated_at, created_at, id);
CREATE INDEX IF NOT EXISTS intents_state ON intents (state);
CREATE INDEX IF NOT EXISTS intents_open_position ON intents (position_id) WHERE kind = 'open';
CREATE TABLE IF NOT EXISTS fills (
  intent_id TEXT PRIMARY KEY REFERENCES intents(id),
  kind TEXT NOT NULL CHECK (kind IN ('open', 'close')),
  order_id INTEGER NOT NULL,
  position_id INTEGER NOT NULL,
  instrument TEXT NOT NULL,
  price REAL NOT NULL,
  units REAL NOT NULL,
  conversion_rate REAL NOT NULL,
  fees_usd REAL NOT NULL,
  executed_at TEXT NOT NULL,
  slippage_bps REAL,
  realized_pnl_cents INTEGER,
  recorded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS fills_position ON fills (position_id, kind);
CREATE INDEX IF NOT EXISTS fills_executed ON fills (executed_at);
CREATE TABLE IF NOT EXISTS operator_actions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  intent_id TEXT NOT NULL REFERENCES intents(id),
  action TEXT NOT NULL,
  operator TEXT NOT NULL,
  reason TEXT NOT NULL,
  from_state TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS venue_closes (
  position_id INTEGER PRIMARY KEY,
  open_intent_id TEXT NOT NULL REFERENCES intents(id),
  instrument TEXT NOT NULL,
  units REAL NOT NULL,
  close_rate REAL NOT NULL,
  closed_at TEXT NOT NULL,
  exit TEXT NOT NULL CHECK (exit IN ('stop-loss', 'take-profit', 'other')),
  stop_loss_rate REAL,
  take_profit_rate REAL,
  net_profit_usd REAL NOT NULL,
  fees_usd REAL NOT NULL,
  realized_pnl_cents INTEGER NOT NULL,
  recorded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS venue_closes_closed ON venue_closes (closed_at);
CREATE TABLE IF NOT EXISTS attributions (
  intent_id TEXT PRIMARY KEY REFERENCES intents(id),
  strategy_id TEXT,
  plan_seq INTEGER,
  plan_id TEXT,
  entry_condition TEXT,
  conviction REAL,
  exit_reason TEXT,
  git_head TEXT,
  risk_config_sha256 TEXT,
  planner_config_sha256 TEXT,
  recorded_at TEXT NOT NULL
);
`;

export type ExitReason = 'flatten' | 'drawdown-halt' | 'news-early-exit' | 'signal' | 'time' | `venue-${VenueExit}`;

// Why an order was placed and what code and settings placed it. Every field may be unknown.
export interface Attribution {
  strategyId?: string | null;
  planSeq?: number | null;
  planId?: string | null;
  entryCondition?: string | null;
  conviction?: number | null;
  exitReason?: ExitReason | null;
  gitHead?: string | null;
  riskConfigSha256?: string | null;
  plannerConfigSha256?: string | null;
}

// A close the venue made itself, at a position's stop loss or take profit or in the venue's own app,
// has no intent, order number or conversion rate: intentId, orderId and conversionRate are null, its
// exitReason is venue-stop-loss, venue-take-profit or venue-other, its realized P&L is the venue's
// own net profit, and its strategy, plan and code and config are its buy's.
export interface FillRow {
  intentId: string | null;
  kind: 'open' | 'close';
  symbol: string | null;
  orderId: number | null;
  positionId: number;
  instrument: InstrumentKey;
  price: number;
  units: number;
  conversionRate: number | null;
  feesUsd: number;
  executedAt: string;
  slippageBps: number | null;
  realizedPnlCents: number | null;
  strategyId: string | null;
  planSeq: number | null;
  entryCondition: string | null;
  conviction: number | null;
  exitReason: string | null;
  gitHead: string | null;
  riskConfigSha256: string | null;
  plannerConfigSha256: string | null;
}

const placeholders = UNRESOLVED.map(() => '?').join(',');

function toIntent(row: Record<string, any>): Intent {
  return { id: row.id, kind: row.kind, subject: row.subject, payload: JSON.parse(row.payload), state: row.state,
    orderId: row.order_id ?? null, positionId: row.position_id ?? null, detail: row.detail ?? null, lookups: row.lookups,
    createdAt: row.created_at, updatedAt: row.updated_at };
}

// A Saxo open without an order number is still looked up by ExternalReference on reconcile.
// A person can release it only while that lookup has not settled it.
export function stuckReason(intent: Pick<Intent, 'kind' | 'state' | 'orderId'>, owner?: IsolatedOwner): string | null {
  if ((intent.kind === 'open' || intent.kind === 'close') && intent.state === 'unknown' && !intent.orderId) {
    if ((owner === 'saxo-sim' || owner === 'saxo-sim-recorded') && intent.kind === 'open') return 'unknown with no order number; Saxo can still match the intent id as ExternalReference. Check it before resolving';
    return 'unknown with no order number to look up';
  }
  if (intent.kind === 'close' && intent.state === 'terminal-partial') {
    if (owner === 'ibkr-recorded') return 'close ended part-filled; its fill is saved and IBKR is not asked again, so the unsold rest is left to a person, and once resolved the next close of the position sells it';
    if (isIbkrOwner(owner)) return 'close ended part-filled; its fill is saved and IBKR is not asked again, so the unsold rest is left to a person';
    if (owner === 'saxo-sim' || owner === 'saxo-sim-recorded' || owner === 'saxo-live' || owner === 'saxo-live-recorded') return 'close ended part-filled; its fill is saved and Saxo is not asked again, so the unsold rest is left to a person';
    return 'close ended part-filled; eToro is not asked again';
  }
  return null;
}

type OpenedFill = { price: number; units: number; conversion_rate: number; fees_usd: number };

type PracticeOwner = 'ibkr-recorded' | 'saxo-sim';

function checkPracticeFile(path: string) {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) throw new Error(`No order journal at ${path}`);
  // A link to another folder's journal would put the lock and SQLite's WAL beside the wrong file.
  if (!file.isFile() || file.nlink !== 1) throw new Error(`Expected a regular order journal without links at ${path}`);
}

// Even a refused read-write open can checkpoint another engine's WAL on close. Check read-only
// before creating a lock in the folder, then again under the lock before opening for writes.
export function checkOperatorJournal(path: string, owner?: PracticeOwner) {
  if (owner) checkPracticeFile(path);
  const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  try {
    if (owner) assertOwnedStore(db, path, owner);
    else assertLegacyStore(db, path);
  } finally { db.close(); }
}

// A recovery command must not claim an empty store, upgrade a schema or recover mid-send intents.
export function openPracticeJournalForOperator(path: string, owner: PracticeOwner, access: 'read' | 'resolve'):
    Pick<Journal, 'unresolved' | 'awaitingCloseRecord' | 'untimedCloses' | 'operatorResolve' | 'operatorActions' | 'close'> {
  if (access === 'resolve') checkOperatorJournal(path, owner);
  else checkPracticeFile(path);
  const db = new DatabaseSync(path, { readOnly: access === 'read' });
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;');
    assertOwnedStore(db, path, owner);
    return journalOn(db, () => new Date(), { owner, recoverSaved: false, recoverOwnBook: true });
  } catch (error) {
    db.close();
    throw error;
  }
}

// recoverSaved: false opens the journal for reading and operator actions beside a running service,
// whose saved intents may be mid-send and must not be turned unknown. recoverOwnBook: a Real
// engine's loss limits need the cost even while a position is held, and value closes recorded before
// that cost arrived. Demo needs the opening units once closed to time the last part of the exit.
type JournalOptions = { recoverSaved?: boolean; recoverOwnBook?: boolean; owner?: IsolatedOwner };

export function openJournal(path: string, now: () => Date = () => new Date(), options: JournalOptions = {}) {
  const db = new DatabaseSync(path);
  cacheStatements(db);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  initializeLegacyStore(db, path, SCHEMA, options.owner);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
  // Gives pre-key open subjects their eToro key, so a new intent for the same instrument finds them.
  // Payloads stay as they were saved; intentInstrument reads both spellings.
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!(db.prepare('PRAGMA table_info(attributions)').all() as { name: string }[]).some(column => column.name === 'plan_id')) {
      db.exec('ALTER TABLE attributions ADD COLUMN plan_id TEXT');
    }
    db.prepare(`UPDATE intents SET subject = 'instrument:${LEGACY_VENUE}:' || substr(subject, 12) WHERE ${LEGACY_OPEN_SUBJECT}`).run();
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }

  return journalOn(db, now, options);
}

function journalOn(db: DatabaseSync, now: () => Date, options: JournalOptions) {
  const stamp = () => now().toISOString();
  const insertEvent = db.prepare('INSERT INTO intent_events (intent_id, at, state, detail) VALUES (?, ?, ?, ?)');
  const getRow = db.prepare('SELECT * FROM intents WHERE id = ?');

  // detail: undefined keeps the saved text, null clears it.
  function update(id: string, state: IntentState, fields: { orderId?: number; positionId?: number; detail?: string | null; lookup?: boolean } = {}) {
    const at = stamp();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`UPDATE intents SET state = ?, order_id = COALESCE(?, order_id), position_id = COALESCE(?, position_id),
        detail = CASE WHEN ? THEN ? ELSE detail END, lookups = lookups + ?, updated_at = ? WHERE id = ?`)
        .run(state, fields.orderId ?? null, fields.positionId ?? null, fields.detail === undefined ? 0 : 1, fields.detail ?? null, fields.lookup ? 1 : 0, at, id);
      insertEvent.run(id, at, state, fields.detail ?? null);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  // An intent left saved by an earlier run may have reached eToro before that run stopped.
  if (options.recoverSaved !== false) {
    for (const row of db.prepare("SELECT id FROM intents WHERE state = 'saved'").all() as { id: string }[]) {
      update(row.id, 'unknown', { detail: 'The app stopped before the send was answered' });
    }
  }

  // The state check and audit writes share one transaction so a person cannot release an
  // intent that settled between listing it and confirming the release.
  function operatorResolve(intentId: string, operator: string, reason: string): Intent {
    if (!operator.trim()) throw new Error('An operator name is required');
    if (!reason.trim()) throw new Error('A reason is required');
    const at = stamp();
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = getRow.get(intentId) as Record<string, any> | undefined;
      if (!row) throw new Error(`No intent ${intentId}`);
      const intent = toIntent(row);
      if (!stuckReason(intent, options.owner)) {
        const why = UNRESOLVED.includes(intent.state) ? 'a lookup can still settle it' : 'it is already settled';
        throw new Error(`Intent ${intentId} is ${intent.state}${intent.orderId ? ` with order ${intent.orderId}` : ''}; ${why}, so it is not resolved by hand`);
      }
      const detail = `Resolved by ${operator.trim()}: ${reason.trim()}`.slice(0, 500);
      db.prepare('UPDATE intents SET state = ?, detail = ?, updated_at = ? WHERE id = ?').run('operator-resolved', detail, at, intentId);
      insertEvent.run(intentId, at, 'operator-resolved', detail);
      db.prepare('INSERT INTO operator_actions (at, intent_id, action, operator, reason, from_state) VALUES (?, ?, ?, ?, ?, ?)')
        .run(at, intentId, 'resolve', operator.trim(), reason.trim(), intent.state);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return get(intentId)!;
  }

  function operatorActions(limit = 50): { seq: number; at: string; intentId: string; action: string; operator: string; reason: string; fromState: string }[] {
    return (db.prepare('SELECT * FROM operator_actions ORDER BY seq DESC LIMIT ?').all(limit) as Record<string, any>[]).map(row => ({
      seq: row.seq, at: row.at, intentId: row.intent_id, action: row.action, operator: row.operator, reason: row.reason, fromState: row.from_state }));
  }

  function events(intentId: string): { at: string; state: string; detail: string | null }[] {
    return db.prepare('SELECT at, state, detail FROM intent_events WHERE intent_id = ? ORDER BY seq').all(intentId) as { at: string; state: string; detail: string | null }[];
  }

  // In the order they were saved. SQLite gives each new row a rowid one more than the largest in the
  // table, whichever build inserts it. created_at is not that order: intents saved in one millisecond
  // tie on it, and a save made after the clock steps back sorts before earlier ones.
  function unresolved(): Intent[] {
    return (db.prepare(`SELECT * FROM intents WHERE state IN (${placeholders}) ORDER BY rowid`).all(...UNRESOLVED) as Record<string, any>[]).map(toIntent);
  }

  // A filled-closed answer can lack a conversion rate, leaving even the opening units unsaved.
  function closedOpensWithoutFill(): Intent[] {
    return (db.prepare(`SELECT * FROM intents i WHERE kind = 'open' AND state = 'filled-closed' AND order_id IS NOT NULL AND position_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM fills f WHERE f.intent_id = i.id) ORDER BY created_at, id`).all() as Record<string, any>[]).map(toIntent);
  }

  function filledOpens(): Intent[] {
    return (db.prepare("SELECT * FROM intents WHERE kind = 'open' AND state IN ('filled', 'partial-terminal') ORDER BY created_at, id")
      .all() as Record<string, any>[]).map(toIntent);
  }

  // Every open that may hold stock or cash the account does not show yet: unresolved, or filled
  // and not yet seen closed. One statement reads one snapshot, so an open that reconcile moves
  // from accepted to filled meanwhile is listed once, in one of its two states.
  function openExposure(): Intent[] {
    return (db.prepare(`SELECT * FROM intents WHERE kind = 'open' AND state IN (${placeholders}, 'filled', 'partial-terminal') ORDER BY created_at, id`)
      .all(...UNRESOLVED) as Record<string, any>[]).map(toIntent);
  }

  // A later null keeps what an earlier call recorded, so the attribution of a buy and the exit
  // reason of its close can each be written by the step that knows it.
  const upsertAttribution = db.prepare(`INSERT INTO attributions (intent_id, strategy_id, plan_seq, plan_id, entry_condition, conviction, exit_reason,
      git_head, risk_config_sha256, planner_config_sha256, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (intent_id) DO UPDATE SET strategy_id = COALESCE(excluded.strategy_id, strategy_id), plan_seq = COALESCE(excluded.plan_seq, plan_seq),
      plan_id = COALESCE(plan_id, excluded.plan_id),
      entry_condition = COALESCE(excluded.entry_condition, entry_condition), conviction = COALESCE(excluded.conviction, conviction),
      exit_reason = COALESCE(excluded.exit_reason, exit_reason), git_head = COALESCE(excluded.git_head, git_head),
      risk_config_sha256 = COALESCE(excluded.risk_config_sha256, risk_config_sha256),
      planner_config_sha256 = COALESCE(excluded.planner_config_sha256, planner_config_sha256)`);
  function recordAttribution(intentId: string, a: Attribution) {
    if (!getRow.get(intentId)) throw new Error(`No intent ${intentId}`);
    upsertAttribution.run(intentId, a.strategyId ?? null, a.planSeq ?? null, a.planId ?? null, a.entryCondition ?? null, a.conviction ?? null, a.exitReason ?? null,
      a.gitHead ?? null, a.riskConfigSha256 ?? null, a.plannerConfigSha256 ?? null, stamp());
  }

  function attributionOf(intentId: string): Attribution | null {
    const row = db.prepare('SELECT * FROM attributions WHERE intent_id = ?').get(intentId) as Record<string, any> | undefined;
    return row ? { strategyId: row.strategy_id, planSeq: row.plan_seq, ...(row.plan_id === null ? {} : { planId: row.plan_id }), entryCondition: row.entry_condition, conviction: row.conviction,
      exitReason: row.exit_reason, gitHead: row.git_head, riskConfigSha256: row.risk_config_sha256, plannerConfigSha256: row.planner_config_sha256 } : null;
  }

  // The first readable fill of an intent is kept; a later lookup of the same order adds nothing.
  const insertFill = db.prepare(`INSERT OR IGNORE INTO fills (intent_id, kind, order_id, position_id, instrument, price, units, conversion_rate,
    fees_usd, executed_at, slippage_bps, realized_pnl_cents, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const hasFill = db.prepare('SELECT 1 FROM fills WHERE intent_id = ?');
  const openFillOf = db.prepare("SELECT price, units, conversion_rate, fees_usd FROM fills WHERE kind = 'open' AND position_id = ? LIMIT 1");
  function recordFill(intent: Intent, positionId: number, fill: Fill) {
    const instrument = intentInstrument(intent.payload);
    if (!intent.orderId || instrument === null) return;
    const payload = intent.payload as Record<string, any>;
    let slippageBps: number | null = null;
    let realizedPnlCents: number | null = null;
    if (intent.kind === 'open' && typeof payload.limitRate === 'number' && payload.limitRate > 0) {
      // Positive: paid more than the limit asked; a limitIOC buy fills at or under it, so this is
      // zero or negative unless eToro broke the limit.
      slippageBps = Math.round(((fill.price - payload.limitRate) / payload.limitRate) * 1_000_000) / 100;
    }
    if (intent.kind === 'close') {
      const opened = openFillOf.get(positionId) as OpenedFill | undefined;
      if (opened) realizedPnlCents = closePnlCents(fill, opened);
    }
    insertFill.run(intent.id, intent.kind, intent.orderId, positionId, instrument, fill.price, fill.units, fill.conversionRate,
      fill.feesUsd, fill.at, slippageBps, realizedPnlCents, stamp());
  }
  // A close recorded before its opening fill (one whose first answer had no conversion rate) is kept
  // with an unknown result. Each Real round values every such close whose opening fill is now saved,
  // from the two saved rows, so a stop between recording the fill and valuing the close loses nothing.
  const unvaluedClosesWithOpenFill = db.prepare(`SELECT c.rowid AS id, c.position_id, c.price, c.units, c.conversion_rate, c.fees_usd FROM fills c
    WHERE c.kind = 'close' AND c.realized_pnl_cents IS NULL AND EXISTS (SELECT 1 FROM fills o WHERE o.kind = 'open' AND o.position_id = c.position_id)`);
  const setClosePnl = db.prepare('UPDATE fills SET realized_pnl_cents = ? WHERE rowid = ? AND realized_pnl_cents IS NULL');
  function valueClosesFromSavedFills() {
    for (const row of unvaluedClosesWithOpenFill.all() as { id: number; position_id: number; price: number; units: number; conversion_rate: number; fees_usd: number }[]) {
      const opened = openFillOf.get(row.position_id) as OpenedFill;
      setClosePnl.run(closePnlCents({ price: row.price, units: row.units, conversionRate: row.conversion_rate, feesUsd: row.fees_usd }, opened), row.id);
    }
  }
  // US dollars each side is worth at its own conversion rate; the open's fees are charged in
  // proportion to the units this close took.
  function closePnlCents(fill: Pick<Fill, 'price' | 'units' | 'conversionRate' | 'feesUsd'>, opened: OpenedFill) {
    const proceeds = fill.units * fill.price * fill.conversionRate;
    const cost = fill.units * opened.price * opened.conversion_rate;
    const fees = opened.fees_usd * Math.min(1, fill.units / opened.units) + fill.feesUsd;
    return Math.round((proceeds - cost - fees) * 100);
  }

  // A row past the limit on either side cannot make the merged list. Equal times must
  // break the same way in both sorts, including the text order of venue position numbers.
  const index = historyIndex(db, 'intents', 'fills', 'venue_closes');
  const fillQuery = (own: string, venue: string, ownIndex = '', venueIndex = '', on = db) => on.prepare(`
      WITH own AS (
        SELECT f.intent_id, f.kind, f.order_id, f.position_id, f.instrument, f.price, f.units, f.conversion_rate, f.fees_usd, f.executed_at,
          f.slippage_bps, f.realized_pnl_cents, a.strategy_id, a.plan_seq, a.entry_condition, a.conviction, a.exit_reason, a.git_head,
          a.risk_config_sha256, a.planner_config_sha256,
          COALESCE(json_extract(i.payload, '$.symbol'), (SELECT json_extract(oi.payload, '$.symbol') FROM intents oi
            WHERE oi.kind = 'open' AND oi.position_id = f.position_id LIMIT 1)) AS symbol
        FROM fills f ${ownIndex} JOIN intents i ON i.id = f.intent_id LEFT JOIN attributions a ON a.intent_id = f.intent_id
        ${own} ORDER BY f.executed_at DESC, f.intent_id DESC LIMIT :limit
      ), venue AS (
        SELECT NULL, 'close', NULL, v.position_id, v.instrument, v.close_rate, v.units, NULL, v.fees_usd, v.closed_at,
          NULL, v.realized_pnl_cents, a.strategy_id, a.plan_seq, NULL, NULL, 'venue-' || v.exit, a.git_head,
          a.risk_config_sha256, a.planner_config_sha256, json_extract(o.payload, '$.symbol')
        FROM venue_closes v ${venueIndex} JOIN intents o ON o.id = v.open_intent_id LEFT JOIN attributions a ON a.intent_id = v.open_intent_id
        ${venue} ORDER BY v.closed_at DESC, 'venue:' || v.position_id DESC LIMIT :limit
      )
      SELECT * FROM (SELECT * FROM own UNION ALL SELECT * FROM venue)
      ORDER BY executed_at DESC, COALESCE(intent_id, 'venue:' || position_id) DESC LIMIT :limit`);
  const listFills = fillQuery('', '');
  let oneFill: typeof listFills;
  function toFill(row: Record<string, any>): FillRow {
    return { intentId: row.intent_id ?? null, kind: row.kind, symbol: row.symbol ?? null, orderId: row.order_id ?? null, positionId: row.position_id,
      instrument: row.instrument, price: row.price, units: row.units, conversionRate: row.conversion_rate ?? null, feesUsd: row.fees_usd,
      executedAt: row.executed_at, slippageBps: row.slippage_bps ?? null, realizedPnlCents: row.realized_pnl_cents ?? null,
      strategyId: row.strategy_id ?? null, planSeq: row.plan_seq ?? null, entryCondition: row.entry_condition ?? null, conviction: row.conviction ?? null,
      exitReason: row.exit_reason ?? null, gitHead: row.git_head ?? null, riskConfigSha256: row.risk_config_sha256 ?? null,
      plannerConfigSha256: row.planner_config_sha256 ?? null };
  }

  // For frequent terms, walk the ordered index so the limit applies before joining thousands of fills.
  function ordered(match: string | undefined, table: string, sorted: string) {
    return match && index.reader().prepare(`SELECT rowid FROM ${table}_fts(?) LIMIT 1 OFFSET 99`).get(match) ? 'INDEXED BY ' + sorted : '';
  }

  function fills(limit = 50, from?: Pick<FillRow, 'executedAt' | 'intentId' | 'positionId'>, match?: string): FillRow[] {
    if (!from && !match) return listFills.all({ limit }).map(toFill);
    const where = (table: 'fills' | 'venue_closes', alias: string, tuple: string) => 'WHERE ' + [
      match && `${alias}.rowid IN (${candidates(index.reader(), table, ':match')})`,
      from && `(${tuple}) <= (:at, :key)`,
    ].filter(Boolean).join(' AND ');
    const query = fillQuery(where('fills', 'f', 'f.executed_at, f.intent_id'),
      where('venue_closes', 'v', "v.closed_at, 'venue:' || v.position_id"),
      ordered(match, 'fills', 'fills_executed'), ordered(match, 'venue_closes', 'venue_closes_closed'), match ? index.reader() : db);
    return query.all({ limit, ...(match && { match }), ...(from && { at: from.executedAt, key: from.intentId ?? `venue:${from.positionId}` }) }).map(toFill);
  }

  function fill(key: string) {
    oneFill ??= fillQuery('WHERE f.intent_id = :key', 'WHERE v.position_id = :position');
    const row = oneFill.get({ key, position: key.startsWith('venue:') ? key.slice(6) : null, limit: 1 });
    return row ? toFill(row) : null;
  }

  const demo = options.owner === undefined && !options.recoverOwnBook;
  const recoverRemainder = options.owner === undefined || options.recoverOwnBook;

  // A filled buy whose position the venue reports closed and that has no close record: no close
  // fill, no venue close, and no close the app is still sending (saved) or a lookup can still settle.
  // Such a position was closed by the venue itself, at its stop loss or take profit or in the venue's
  // own app (at IBKR, by a protective order), or by a close the app sent whose answer was lost or whose lookup carried no fill; it
  // waits for the venue's history to list it, and its exit reason is then read from the close rate.
  // A close mid-send blocks it so that its own fill, should it come, is the only record.
  // On both eToro accounts a position the bot closed in part, whose recorded close fills leave units of
  // its opening fill unvalued, waits for its remainder too: the venue closed the rest. Its history entry is
  // taken only when it names exactly those remaining units. At eToro it must also have closed after every one
  // of the bot's own close fills, so the row for a sale already recorded is never counted again; the IBKR
  // adapter lists only exits the app did not send, so it has no such row and its protective exit may come first.
  const AWAITING = `SELECT o.* FROM intents o WHERE o.kind = 'open' AND o.state = 'filled-closed' AND o.position_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM venue_closes v WHERE v.position_id = o.position_id)
    AND (NOT EXISTS (SELECT 1 FROM fills f WHERE f.kind = 'close' AND f.position_id = o.position_id)${recoverRemainder ? `
      OR (SELECT units FROM fills f WHERE f.kind = 'open' AND f.position_id = o.position_id LIMIT 1)
        > (SELECT SUM(units) FROM fills f WHERE f.kind = 'close' AND f.position_id = o.position_id) + ${UNITS_ROUNDOFF}` : ''})
    AND NOT EXISTS (SELECT 1 FROM intents c WHERE c.kind = 'close' AND c.subject = 'position:' || o.position_id
      AND (c.state = 'saved' OR (c.order_id IS NOT NULL AND c.state IN (${CLOSE_SETTLES_BY_LOOKUP.map(() => '?').join(',')}))))`;
  // The first answer reporting a sale bounds its execution even without a priced fill.
  // A later lookup can change partial to closed, and a release can replace terminal-partial.
  // Neither moves the cutoff for a new Demo match or a row saved by an earlier build.
  const afterUnpricedSales = (at: '?' | 'v.closed_at') => `NOT EXISTS (
    SELECT 1 FROM intents c WHERE c.kind = 'close' AND c.subject = 'position:' || o.position_id
      AND NOT EXISTS (SELECT 1 FROM fills f WHERE f.intent_id = c.id)
      AND (SELECT (julianday(${at}) > julianday(e.at)) IS NOT TRUE FROM intent_events e
        WHERE e.intent_id = c.id AND e.state IN ('partial', 'closed', 'terminal-partial') ORDER BY e.seq LIMIT 1))`;
  const awaitingAll = db.prepare(`${AWAITING} ORDER BY o.created_at, o.id`);
  const awaitingOne = db.prepare(`${AWAITING} AND o.position_id = ? ${demo ? `AND ${afterUnpricedSales('?')}` : ''} LIMIT 1`);
  function awaitingCloseRecord(): Intent[] {
    return (awaitingAll.all(...CLOSE_SETTLES_BY_LOOKUP) as Record<string, any>[]).map(toIntent);
  }

  // Two anonymous placeholders, each given the position: Node 22.18's node:sqlite refuses one positional
  // value for a repeated ?1 (column index out of range), and an unbound second ? would read as NULL.
  const unitsLeftAfterOwnCloses = db.prepare(`SELECT (SELECT units FROM fills WHERE kind = 'open' AND position_id = ? LIMIT 1) AS open,
    (SELECT SUM(units) FROM fills WHERE kind = 'close' AND position_id = ?) AS closed`);
  const ownCloseTimes = db.prepare("SELECT executed_at FROM fills WHERE kind = 'close' AND position_id = ?");
  // eToro's history row for the rest is a later execution than each of the bot's own close fills; one
  // at the same time or earlier, or a time that cannot be read, may be a sale already recorded.
  function closedAfterOwnCloses(positionId: number, closedAt: string): boolean {
    const at = Date.parse(closedAt);
    // The IBKR engine's history lists only exits the app did not send, so no sale of its own can be counted twice,
    // and its protection can fill before the app's sale; only a time that cannot be read is refused.
    if (isIbkrOwner(options.owner)) return Number.isFinite(at);
    const own = (ownCloseTimes.all(positionId) as { executed_at: string }[]).map(row => Date.parse(row.executed_at));
    return Number.isFinite(at) && own.every(time => Number.isFinite(time) && at > time);
  }

  // A closed position with no opening fill has neither a known cost nor a quantity against which
  // to check the sales. The requested quantity need not be the amount that actually filled.
  const uncovered = (forBrake: boolean) => `FROM intents o WHERE o.kind = 'open' AND o.state = 'filled-closed' AND o.position_id IS NOT NULL
    AND COALESCE((SELECT units FROM fills f WHERE f.kind = 'open' AND f.position_id = o.position_id LIMIT 1), 1e308)
      > (SELECT COALESCE(SUM(units), 0) FROM fills f WHERE f.kind = 'close' AND f.position_id = o.position_id)
        + (SELECT COALESCE(SUM(units), 0) FROM venue_closes v WHERE v.position_id = o.position_id
            ${forBrake ? `AND ${afterUnpricedSales('v.closed_at')}` : ''}) + ${UNITS_ROUNDOFF}`;

  // History polling waits for a pending app close to settle, but the Demo brake must already
  // hold that stock. Count all uncovered units, even when the earlier fill predates the lookback.
  const untimedDemo = db.prepare(`SELECT o.* ${uncovered(true)} ORDER BY o.created_at, o.id`);
  function untimedCloses(): Intent[] {
    return demo ? untimedDemo.all().map(toIntent) : awaitingCloseRecord();
  }

  function tradeHistory(since: string): TradeHistory {
    const closedUntimed = untimedCloses().map(intent => intentInstrument(intent.payload)).filter((key): key is InstrumentKey => key !== null);
    const closes: CloseRecord[] = [
      ...(db.prepare("SELECT instrument, executed_at FROM fills WHERE kind = 'close' AND executed_at >= ? ORDER BY executed_at").all(since) as Record<string, any>[])
        .map(row => ({ instrument: row.instrument as InstrumentKey, at: row.executed_at as string, exit: 'app' as const })),
      ...(db.prepare('SELECT instrument, closed_at, exit FROM venue_closes WHERE closed_at >= ? ORDER BY closed_at').all(since) as Record<string, any>[])
        .map(row => ({ instrument: row.instrument as InstrumentKey, at: row.closed_at as string, exit: row.exit as CloseRecord['exit'] })),
    ];
    return { closes, closedUntimed };
  }

  // Every buy attributed to a strategy for one stock, with what its position closed for.
  function strategyBuys(strategyId: string, symbol: string): (StrategyBuy & { id: string })[] {
    const rows = db.prepare(`SELECT i.id, i.state, i.position_id, i.created_at, i.updated_at,
        (SELECT units FROM fills f WHERE f.intent_id = i.id) AS units
      FROM intents i JOIN attributions a ON a.intent_id = i.id
      WHERE i.kind = 'open' AND a.strategy_id = ? AND json_extract(i.payload, '$.symbol') = ? ORDER BY i.created_at`)
      .all(strategyId, symbol) as { id: string; state: IntentState; position_id: number | null; created_at: string; updated_at: string; units: number | null }[];
    const closesOf = db.prepare(`SELECT executed_at AS at, units, realized_pnl_cents AS pnl FROM fills WHERE kind = 'close' AND position_id = ?
      UNION ALL SELECT closed_at, units, realized_pnl_cents FROM venue_closes WHERE position_id = ?`);
    return rows.map(row => {
      const closes = row.position_id === null ? [] : closesOf.all(row.position_id, row.position_id) as { at: string; units: number; pnl: number | null }[];
      const lastClose = closes.map(close => close.at).sort().at(-1) ?? null;
      // Closes that leave units of the buy unvalued do not tell its result: the rest may have lost more
      // than they made. The journal saw the position go at its latest change.
      const covered = row.units !== null && row.units - closes.reduce((sum, close) => sum + close.units, 0) <= UNITS_ROUNDOFF;
      return {
        id: row.id,
        orderedAt: row.created_at,
        mayHaveFilled: row.units !== null || !NEVER_FILLED.includes(row.state),
        positionId: row.position_id,
        closedAt: covered || lastClose === null ? lastClose : [lastClose, row.updated_at].sort().at(-1)!,
        pnlCents: !covered || closes.length === 0 || closes.some(close => close.pnl === null) ? null : closes.reduce((sum, close) => sum + close.pnl!, 0),
        updatedAt: row.updated_at,
      };
    });
  }

  // When the app's buy of a position filled; null for a position the app did not open. A buy with no
  // recorded fill, such as one whose currency rate could not be read, has no execution time, and the
  // time its order was saved comes before the fill, so it would end the hour before the open early.
  // It gives instead the first time the journal recorded eToro's answer that the buy had filled and
  // named this position: the fill came no later, so an hour after it is an hour after the fill. An
  // earlier part-filled answer names no position or execution, so it does not count.
  function openedAt(positionId: number): string | null {
    const fill = db.prepare("SELECT executed_at FROM fills WHERE kind = 'open' AND position_id = ? LIMIT 1").get(positionId) as { executed_at: string } | undefined;
    if (fill) return fill.executed_at;
    const intent = db.prepare("SELECT id, updated_at FROM intents WHERE kind = 'open' AND position_id = ? ORDER BY created_at LIMIT 1").get(positionId) as { id: string; updated_at: string } | undefined;
    if (!intent) return null;
    const answered = db.prepare(`SELECT MIN(at) AS at FROM intent_events WHERE intent_id = ? AND state IN ('filled', 'partial-terminal', 'filled-closed')`).get(intent.id) as { at: string | null };
    // An owned position always has such an answer; without one the latest change is the safe bound.
    return answered.at ?? intent.updated_at;
  }

  const insertVenueClose = db.prepare(`INSERT INTO venue_closes (position_id, open_intent_id, instrument, units, close_rate, closed_at, exit,
    stop_loss_rate, take_profit_rate, net_profit_usd, fees_usd, realized_pnl_cents, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  // The check that the position still waits and the write share one transaction, so a close the
  // app sends for it meanwhile, or another run recording it, leaves it unrecorded here.
  // The waiting buy a history entry is the close record of, or undefined. A position number whose buy
  // named another instrument is not this buy's position. After the bot's own partial close only a
  // later entry for exactly the units left is this record.
  function waitingBuyOf(closed: ClosedPosition): Record<string, any> | undefined {
    const row = awaitingOne.get(...CLOSE_SETTLES_BY_LOOKUP, closed.positionId, ...(demo ? [closed.closedAt] : [])) as Record<string, any> | undefined;
    if (!row || intentInstrument(toIntent(row).payload) !== closed.instrument) return undefined;
    const left = unitsLeftAfterOwnCloses.get(closed.positionId, closed.positionId) as { open: number | null; closed: number | null };
    // With neither fill, keep reporting venue exits (including stops), but Demo's brake still
    // waits for the opening units. Once known, a partial row cannot stand for the whole position.
    if (left.closed === null && (!demo || left.open === null)) return row;
    const matches = left.open !== null && Math.abs(left.open - (left.closed ?? 0) - closed.units) <= UNITS_ROUNDOFF;
    return matches && closedAfterOwnCloses(closed.positionId, closed.closedAt) ? row : undefined;
  }

  // Identical copies are one exit, but two different matches leave the time or result uncertain.
  function oneClosePerPosition(listed: ClosedPosition[]): ClosedPosition[] {
    const byPosition = new Map<number, Map<string, ClosedPosition>>();
    for (const closed of listed) {
      if (!waitingBuyOf(closed)) continue;
      const entries = byPosition.get(closed.positionId) ?? new Map<string, ClosedPosition>();
      entries.set(JSON.stringify(closed), closed);
      byPosition.set(closed.positionId, entries);
    }
    return [...byPosition.values()].filter(entries => entries.size === 1).map(entries => [...entries.values()][0]);
  }

  function recordVenueClose(closed: ClosedPosition) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = waitingBuyOf(closed);
      if (row) {
        insertVenueClose.run(closed.positionId, row.id, closed.instrument, closed.units, closed.closeRate, closed.closedAt, closed.exit,
          closed.stopLossRate, closed.takeProfitRate, closed.netProfitUsd, closed.feesUsd, Math.round(closed.netProfitUsd * 100), stamp());
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  // The history is read from the day before the earliest waiting buy was saved, so a time zone the
  // venue dates its history in cannot leave its close out, and never further back than it keeps.
  function historySince(awaiting: Intent[]): string {
    const earliest = Math.min(...awaiting.map(intent => Date.parse(intent.createdAt))) - DAY_MS;
    return new Date(Math.max(earliest, now().getTime() - HISTORY_DAYS * DAY_MS)).toISOString().slice(0, 10);
  }

  function get(id: string): Intent | null {
    const row = getRow.get(id) as Record<string, any> | undefined;
    return row ? toIntent(row) : null;
  }

  // Saves the intent, sends it once, and records the answer. The subject names what it acts on,
  // such as instrument:etoro:1001, position:3384520391 or order:13902598.
  // An attribution given here is saved in the same transaction as the intent, so a stop at any later
  // point leaves the intent with its strategy for the parity replay to read.
  async function submit<T>(kind: IntentKind, subject: string, payload: T, // link saves the order number a venue chose before it sends, so a crash after the send still leaves a number to look up.
  sendOnce: (requestId: string, saved: T, link: (orderId?: number) => void) => Promise<{ orderId?: number }>, attribution?: Attribution): Promise<Intent> {
    const text = JSON.stringify(payload);
    const saved = JSON.parse(text) as T;
    const id = randomUUID();
    const at = stamp();
    db.exec('BEGIN IMMEDIATE');
    try {
      const subjects = sameSubjects(subject);
      const busy = db.prepare(`SELECT id FROM intents WHERE subject IN (${subjects.map(() => '?').join(',')}) AND state IN (${placeholders}) LIMIT 1`).get(...subjects, ...UNRESOLVED);
      if (busy) throw new NotSentError(`An unresolved intent already covers ${subject}`);
      db.prepare('INSERT INTO intents (id, kind, subject, payload, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, kind, subject, text, 'saved', at, at);
      insertEvent.run(id, at, 'saved', null);
      if (attribution) recordAttribution(id, attribution);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }

    let result: { orderId?: number };
    try {
      result = await sendOnce(id, saved, orderId => {
        if (typeof orderId !== 'number') return;
        // link runs before the send, so a number that cannot be saved means nothing left.
        try { update(id, 'saved', { orderId }); } catch { throw new NotSentError('The order number could not be saved; the order was not sent'); }
      });
    } catch (error) {
      if (error instanceof NotSentError) update(id, 'refused', { detail: error.message });
      else if (error instanceof BrokerStatusError) {
        update(id, refusedBeforeExecution(error) ? 'refused' : 'unknown', { detail: error.diagnostic });
      } else update(id, 'unknown', { detail: error instanceof Error ? error.message : 'Unknown failure', orderId: error instanceof BrokerUnconfirmedError && error.orderId !== null ? error.orderId : undefined });
      return get(id)!;
    }
    // Kept apart from the send's error handling: a failure to record an accepted order must not be
    // mistaken for a failed send. The row then stays saved, which still blocks its subject.
    update(id, 'accepted', { orderId: result.orderId });
    return get(id)!;
  }

  // Each builds its payload from named fields only; the subject and the send both read that payload.
  // An open whose instrument is not a readable key is refused unsaved: its subject would name nothing.
  const submitOpen = (broker: Pick<BrokerAdapter, 'open'>, order: OpenOrder, attribution?: Attribution) => {
    const { symbol, instrument, units, limitRate, stopLossRate, takeProfitRate } = order;
    if (!isInstrumentKey(instrument)) return Promise.reject(new NotSentError('The order names no instrument key'));
    return submit('open', openSubject(instrument), { symbol, instrument, units, limitRate, stopLossRate, takeProfitRate },
      (requestId, saved, link) => broker.open(saved, requestId, link), attribution);
  };
  const submitClose = (broker: Pick<BrokerAdapter, 'close'>, positionId: number, instrument: InstrumentKey, symbol?: string) =>
    submit('close', `position:${positionId}`, { positionId, instrument, symbol }, (requestId, saved, link) => broker.close(saved.positionId, saved.instrument, requestId, link));
  const submitCancel = (broker: Pick<BrokerAdapter, 'cancel'>, target: { orderId: number; instrument: InstrumentKey; symbol?: string }) => {
    const { orderId, instrument, symbol } = target;
    return submit('cancel', `order:${orderId}`, { orderId, instrument, symbol },
      async (requestId, saved) => { await broker.cancel(saved.orderId, requestId); return {}; });
  };
  const submitEdit = (broker: Pick<BrokerAdapter, 'editStops'>, positionId: number, stops: { stopLossRate?: number; takeProfitRate?: number }, symbol?: string) =>
    submit('edit', `position-stops:${positionId}`, { positionId, symbol, stopLossRate: stops.stopLossRate, takeProfitRate: stops.takeProfitRate },
      async (requestId, saved) => { await broker.editStops(saved.positionId, { stopLossRate: saved.stopLossRate, takeProfitRate: saved.takeProfitRate }, requestId); return {}; });

  // Settles each unresolved intent by lookup. It never sends an order. For Saxo, an unknown open
  // without an order number is looked up via lookupOpenByRequestId by its ExternalReference; other
  // unknown opens/closes without an order number and terminal-partial closes stay unresolved and keep
  // their stock or position locked until a person checks them at the venue and releases them with
  // operatorResolve.
  // onFailure is told of every lookup that failed, which the returned list alone does not show.
  async function reconcile(broker: Lookups, guard?: () => void, onFailure?: () => void): Promise<Intent[]> {
    // A caller that pins the round to one connection passes its check here: it runs before every write below,
    // the failure path included, so a round that outlived its connection stops instead of recording a lookup.
    const checked = guard ?? (() => {});
    const write = (...args: Parameters<typeof update>) => { checked(); return update(...args); };
    const writeFill = (...args: Parameters<typeof recordFill>) => { checked(); return recordFill(...args); };
    const writeClose = (...args: Parameters<typeof recordVenueClose>) => { checked(); return recordVenueClose(...args); };
    let portfolio: Awaited<ReturnType<Lookups['portfolio']>> | null = null;
    const loadPortfolio = async () => portfolio ??= await broker.portfolio();
    for (const intent of unresolved()) {
      if (intent.state === 'saved' || intent.state === 'terminal-partial') continue;
      const payload = intent.payload as Record<string, any>;
      try {
        if (intent.kind === 'open' && intent.orderId) {
          const result = await lookupOwnOpen(broker, intent.orderId, payload);
          const positionId = 'positionId' in result ? result.positionId : undefined;
          write(intent.id, result.state === 'unknown' ? intent.state : result.state, { positionId, detail: null, lookup: true });
          if ('fill' in result && result.fill && positionId) writeFill(get(intent.id)!, positionId, result.fill);
        } else if (intent.kind === 'open' && !intent.orderId && broker.lookupOpenByRequestId) {
          const instrument = intentInstrument(payload);
          if (instrument === null) throw new Error('The saved order names no instrument');
          const result = await broker.lookupOpenByRequestId(intent.id, { instrument, symbol: payload.symbol });
          const orderId = 'orderId' in result ? result.orderId : undefined;
          const positionId = 'positionId' in result ? result.positionId : undefined;
          write(intent.id, result.state === 'unknown' ? intent.state : result.state, { orderId, positionId, detail: null, lookup: true });
          if ('fill' in result && result.fill && positionId) writeFill(get(intent.id)!, positionId, result.fill);
        } else if (intent.kind === 'close' && intent.orderId) {
          const result = await broker.lookupClose(intent.orderId);
          if (result.state === 'filled' && result.positionId !== payload.positionId) {
            write(intent.id, intent.state, { detail: `Close order ${intent.orderId} reports position ${result.positionId}`, lookup: true });
          } else if (result.state === 'filled') {
            // The IBKR adapter's close is settled by this one lookup, so its fill goes in first: a stop between the two
            // writes leaves the close unresolved and the next round saves the same fill again, which is ignored.
            const savedFirst = isIbkrOwner(options.owner) && !!result.fill;
            if (savedFirst) writeFill(intent, result.positionId, result.fill!);
            write(intent.id, result.remainingUnits === 0 ? 'closed' : 'partial', { positionId: result.positionId, detail: null, lookup: true });
            if (result.fill && !savedFirst) writeFill(get(intent.id)!, result.positionId, result.fill);
          } else {
            // A close that ended part-filled is never looked up again, so what it did fill is saved first, once, and
            // only then is the state that stops the lookups committed.
            if (result.state === 'terminal-partial' && result.fill && typeof payload.positionId === 'number') writeFill(intent, payload.positionId, result.fill);
            write(intent.id, result.state === 'unknown' ? intent.state : result.state, { detail: null, lookup: true });
          }
        } else if (intent.kind === 'cancel') {
          // A cancel is settled by its order's own lookup: once that order ends, the cancel is done.
          const result = await lookupOwnOpen(broker, payload.orderId, payload);
          const settled = !['pending', 'partial', 'unknown'].includes(result.state);
          write(intent.id, settled ? 'done' : intent.state, { detail: settled ? `Order ${result.state}` : null, lookup: true });
        } else if (intent.kind === 'edit') {
          const position = (await loadPortfolio()).positions.find(item => item.positionId === payload.positionId);
          if (!position) write(intent.id, 'done', { detail: 'Position no longer open', lookup: true });
          else if ((payload.stopLossRate === undefined || position.stopLossRate === payload.stopLossRate) &&
                   (payload.takeProfitRate === undefined || position.takeProfitRate === payload.takeProfitRate)) write(intent.id, 'done', { detail: 'Stops applied', lookup: true });
          else write(intent.id, intent.state, { detail: null, lookup: true });
        }
      } catch (error) {
        checked(); onFailure?.();
        write(intent.id, intent.state, { detail: `Lookup failed: ${error instanceof Error ? error.message : 'unknown'}`, lookup: true });
      }
    }
    // A filled open whose position the portfolio does not show may be one eToro has not listed yet
    // or one already closed; only the order's own lookup answering closed ends it. With
    // recoverOwnBook, a listed one is looked up again only while its opening fill is unrecorded.
    for (const intent of filledOpens()) {
      if (!intent.orderId) continue;
      const payload = intent.payload as Record<string, any>;
      try {
        const listed = (await loadPortfolio()).positions.some(position => position.positionId === intent.positionId);
        if (listed && (!options.recoverOwnBook || hasFill.get(intent.id))) continue;
        const result = await lookupOwnOpen(broker, intent.orderId, payload);
        if (listed) {
          if ((result.state === 'filled' || result.state === 'partial-terminal') && result.fill && result.positionId === intent.positionId) {
            writeFill(intent, result.positionId, result.fill);
          }
        } else if (result.state === 'filled-closed') {
          write(intent.id, 'filled-closed', { positionId: result.positionId, detail: null, lookup: true });
          if (result.fill) writeFill(get(intent.id)!, result.positionId, result.fill);
        }
      } catch { checked(); onFailure?.(); /* it stays filled, and stays counted, until a later round */ }
    }
    // A closed position with no opening fill may still have units unaccounted for. Only the
    // own-book loss checks also need to revalue app sales recorded before that fill arrived.
    if (recoverRemainder) {
      for (const intent of closedOpensWithoutFill()) {
        try {
          const result = await lookupOwnOpen(broker, intent.orderId!, intent.payload as Record<string, any>);
          if (result.state === 'filled-closed' && result.fill && result.positionId === intent.positionId) writeFill(intent, result.positionId, result.fill);
        } catch { checked(); onFailure?.(); /* it keeps its unknown cost until a later round */ }
      }
      if (options.recoverOwnBook) { checked(); valueClosesFromSavedFills(); }
    }
    // A position the history does not list yet waits for a later round.
    const awaiting = awaitingCloseRecord();
    if (awaiting.length > 0) {
      try {
        const waiting = new Set(awaiting.map(intent => intent.positionId));
        const listed = (await broker.closedPositions(historySince(awaiting))).filter(closed => waiting.has(closed.positionId));
        for (const closed of recoverRemainder ? oneClosePerPosition(listed) : listed) writeClose(closed);
      } catch { checked(); onFailure?.(); /* the positions keep waiting, and orders list names them, until a later round reads the history */ }
    }
    return unresolved();
  }

  // An order whose saved payload names no instrument cannot be checked against the venue's answer,
  // so its lookup counts as failed and the intent keeps its state.
  function lookupOwnOpen(broker: Pick<Lookups, 'lookupOpen'>, orderId: number, payload: Record<string, any>) {
    const instrument = intentInstrument(payload);
    if (instrument === null) throw new Error('The saved order names no instrument');
    return broker.lookupOpen({ orderId, instrument, symbol: payload.symbol });
  }

  function recent(limit = 50, from?: Pick<Intent, 'updatedAt' | 'createdAt' | 'id'>, match?: string): Intent[] {
    const filters = [match && `rowid IN (${candidates(index.reader(), 'intents', '?')})`, from && '(updated_at, created_at, id) <= (?, ?, ?)'].filter(Boolean);
    return (match ? index.reader() : db).prepare(`SELECT * FROM intents ${ordered(match, 'intents', 'intents_recent')} ${filters.length ? 'WHERE ' + filters.join(' AND ') : ''}
      ORDER BY updated_at DESC, created_at DESC, id DESC LIMIT ?`)
      .all(...(match ? [match] : []), ...(from ? [from.updatedAt, from.createdAt, from.id] : []), limit).map(toIntent);
  }

  // Position-only edits can outlive the opening fill on screen. The position and subject indexes
  // also cover orders whose original lookup supplied no execution price.
  const knownSymbol = "typeof(symbol) = 'text' AND symbol NOT IN ('', 'UNKNOWN') AND symbol NOT GLOB 'ID:*'";
  const symbolByFill = db.prepare(`SELECT json_extract(i.payload, '$.symbol') AS symbol
    FROM fills f JOIN intents i ON i.id = f.intent_id WHERE f.position_id = ? AND f.kind = 'open' AND ${knownSymbol} LIMIT 1`);
  let symbolByOpen: typeof symbolByFill;
  const symbolBySubject = db.prepare(`SELECT json_extract(payload, '$.symbol') AS symbol FROM intents
    WHERE subject = ? AND ${knownSymbol} LIMIT 1`);
  function savedSymbol(positionId: number | null, instrument: InstrumentKey | null) {
    symbolByOpen ??= db.prepare(`SELECT json_extract(payload, '$.symbol') AS symbol FROM intents
      WHERE kind = 'open' AND position_id = ? AND ${knownSymbol} LIMIT 1`);
    const saved = positionId === null ? null : symbolByFill.get(positionId)
      ?? symbolByOpen.get(positionId)
      ?? symbolBySubject.get(`position:${positionId}`) ?? symbolBySubject.get(`position-stops:${positionId}`);
    return saved?.symbol ?? (instrument && symbolBySubject.get(openSubject(instrument))?.symbol);
  }

  // The positions this journal's own opens filled into, each with the instrument its order named.
  // These, and nothing else in the account, are the positions an engine opened itself.
  function ownedPositions(): { intentId: string; positionId: number; instrument: InstrumentKey }[] {
    const rows = db.prepare("SELECT * FROM intents WHERE kind = 'open' AND position_id IS NOT NULL ORDER BY created_at, id").all() as Record<string, any>[];
    return rows.map(toIntent).flatMap(intent => {
      const instrument = intentInstrument(intent.payload);
      return instrument === null || intent.positionId === null ? [] : [{ intentId: intent.id, positionId: intent.positionId, instrument }];
    });
  }

  // Opens created at or after since, newest first.
  function opensSince(since: string, limit = 100): Intent[] {
    return ordersSince(['open'], since, limit);
  }

  // Intents of the given kinds created at or after since, newest first.
  function ordersSince(kinds: readonly IntentKind[], since: string, limit = 100): Intent[] {
    return (db.prepare(`SELECT * FROM intents WHERE kind IN (${kinds.map(() => '?').join(', ')}) AND created_at >= ? ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(...kinds, since, limit) as Record<string, any>[]).map(toIntent);
  }

  // Intents of the given kinds whose outcome the venue gave and the journal recorded after the event
  // numbered after, newest outcome first by event number, which orders two outcomes recorded in the
  // same millisecond as they were written. An order sent before the cursor but answered after it is
  // listed; one still unresolved is not. An intent refused with no 4xx answer from the venue was
  // refused before sending, and one a person released by hand was settled by no answer, so neither is
  // listed, and the limit counts only the venue's outcomes.
  function venueOutcomesAfter(kinds: readonly IntentKind[], after: number, limit = 100): Intent[] {
    return (db.prepare(`SELECT * FROM (SELECT i.*, (SELECT MIN(e.seq) FROM intent_events e WHERE e.intent_id = i.id AND e.state NOT IN (${placeholders})) AS settled_seq
        FROM intents i WHERE i.kind IN (${kinds.map(() => '?').join(', ')})
          AND i.state <> 'operator-resolved' AND NOT (i.state = 'refused' AND COALESCE(i.detail, '') NOT GLOB 'HTTP 4[0-9][0-9]*'))
      WHERE settled_seq > ? ORDER BY settled_seq DESC LIMIT ?`)
      .all(...UNRESOLVED, ...kinds, after, limit) as Record<string, any>[]).map(toIntent);
  }

  // The number of the latest event the journal recorded, 0 when it has none.
  function lastEventSeq(): number {
    return (db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM intent_events').get() as { n: number }).n;
  }

  // The units each own position still holds by the journal's record: its open fill's units less every
  // close fill and venue close recorded against it. A position whose open fill is not recorded holds
  // units the journal cannot count, listed as null.
  const heldUnitsRows = db.prepare(`SELECT o.position_id AS position_id, f.units
      - (SELECT COALESCE(SUM(c.units), 0) FROM fills c WHERE c.kind = 'close' AND c.position_id = o.position_id)
      - (SELECT COALESCE(SUM(v.units), 0) FROM venue_closes v WHERE v.position_id = o.position_id) AS units
    FROM intents o LEFT JOIN fills f ON f.intent_id = o.id AND f.kind = 'open' WHERE o.kind = 'open' AND o.position_id IS NOT NULL`);
  function heldUnits(): Map<number, number | null> {
    return new Map((heldUnitsRows.all() as { position_id: number; units: number | null }[]).map(row => [row.position_id, row.units]));
  }

  // What the units of a position still held cost when its own open filled, in US cents rounded up:
  // eToro's fill price at its own conversion rate, with the open's fees charged in proportion to the
  // units still held. Null when the open's fill was never recorded.
  function heldCostCents(positionId: number, heldUnits: number): number | null {
    const opened = openFillOf.get(positionId) as { price: number; units: number; conversion_rate: number; fees_usd: number } | undefined;
    if (!opened || !(heldUnits > 0) || !(opened.units > 0)) return null;
    const dollars = heldUnits * opened.price * opened.conversion_rate + opened.fees_usd * Math.min(1, heldUnits / opened.units);
    return Math.ceil(dollars * 100 - 1e-6);
  }

  // Closes that took units but left no readable fill, such as eToro's filled answer with no
  // conversion rate, and whose position the venue's history has not since recorded: their result is
  // not known. A venue close is recorded only for a position with no close fill or for exactly
  // the units its close fills left, so it never covers the same units.
  const closesWithoutFill = db.prepare(`SELECT COUNT(*) AS n FROM intents c WHERE c.kind = 'close' AND c.state IN ('closed', 'partial', 'terminal-partial')
    AND NOT EXISTS (SELECT 1 FROM fills f WHERE f.intent_id = c.id)
    AND NOT EXISTS (SELECT 1 FROM venue_closes v WHERE c.subject = 'position:' || v.position_id)`);

  const closedNotValued = db.prepare(`SELECT COUNT(*) AS n ${uncovered(false)}`);

  // The realized result in US cents of every close the journal recorded, its own fills and the
  // venue's closes alike. Null when any close's result could not be worked out - a fill with no
  // result, a close with no fill, or an own position shown closed whose units are not all valued -
  // so nothing is marked on a result that is not known.
  function realizedPnlCents(): number | null {
    const own = db.prepare("SELECT COALESCE(SUM(realized_pnl_cents), 0) AS n, COUNT(*) - COUNT(realized_pnl_cents) AS unknown FROM fills WHERE kind = 'close'").get() as { n: number; unknown: number };
    if (own.unknown > 0) return null;
    if ((closesWithoutFill.get() as { n: number }).n > 0) return null;
    if ((closedNotValued.get() as { n: number }).n > 0) return null;
    const venue = (db.prepare('SELECT COALESCE(SUM(realized_pnl_cents), 0) AS n FROM venue_closes').get() as { n: number }).n;
    return own.n + venue;
  }

  return { submitOpen, submitClose, submitCancel, submitEdit, reconcile, unresolved, openExposure, recent, savedSymbol, get, recordAttribution, attributionOf, fills,
    index, fill,
    strategyBuys,
    awaitingCloseRecord, untimedCloses, tradeHistory, openedAt, operatorResolve, operatorActions, events, ownedPositions, opensSince, ordersSince, venueOutcomesAfter, lastEventSeq, heldUnits, heldCostCents, realizedPnlCents, close: () => db.close() };
}

export type Journal = ReturnType<typeof openJournal>;

export const RECONCILE_INTERVAL_MS = 60_000;

// Runs reconcile every minute; a round still running when the next is due is not overlapped.
export function startReconciler(journal: Journal, broker: Lookups, intervalMs = RECONCILE_INTERVAL_MS, onRound: (open: Intent[]) => void = () => {}) {
  let running = false;
  const round = async () => {
    if (running) return;
    running = true;
    try { onRound(await journal.reconcile(broker)); } finally { running = false; }
  };
  const timer = setInterval(() => { round().catch(() => undefined); }, intervalMs);
  timer.unref();
  return { round, stop: () => clearInterval(timer) };
}
