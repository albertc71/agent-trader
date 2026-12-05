import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { BrokerStatusError, NotSentError } from '../broker/transport.ts';
import type { EtoroBroker, OpenOrder } from '../broker/etoro.ts';

// Every order intent is written to SQLite before it is sent, and an intent is sent exactly once:
// the journal has no way to send a saved intent again. Its outcome is settled only by looking the
// order up by its number. While an intent is unresolved, the journal refuses a new intent for the
// same instrument, position or order, so a caller cannot resend it under a new id either.

export type IntentKind = 'open' | 'close' | 'cancel' | 'edit';

// saved: written, send not answered yet. refused: eToro answered with an error or nothing was sent,
// so no order exists. accepted: eToro took it and gave an order number where it has one.
// unknown: no usable answer, so the order may or may not exist.
export type IntentState =
  | 'saved' | 'refused' | 'accepted' | 'unknown' | 'pending' | 'partial'
  | 'filled' | 'partial-terminal' | 'filled-closed' | 'rejected' | 'cancelled' | 'closed' | 'terminal-partial' | 'done';

export const UNRESOLVED: readonly IntentState[] = ['saved', 'accepted', 'unknown', 'pending', 'partial'];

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

export type Lookups = Pick<EtoroBroker, 'lookupOpen' | 'lookupClose' | 'portfolio'>;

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
`;

const placeholders = UNRESOLVED.map(() => '?').join(',');

function toIntent(row: Record<string, any>): Intent {
  return { id: row.id, kind: row.kind, subject: row.subject, payload: JSON.parse(row.payload), state: row.state,
    orderId: row.order_id ?? null, positionId: row.position_id ?? null, detail: row.detail ?? null, lookups: row.lookups,
    createdAt: row.created_at, updatedAt: row.updated_at };
}

export function openJournal(path: string, now: () => Date = () => new Date()) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);

  const stamp = () => now().toISOString();
  const insertEvent = db.prepare('INSERT INTO intent_events (intent_id, at, state, detail) VALUES (?, ?, ?, ?)');
  const getRow = db.prepare('SELECT * FROM intents WHERE id = ?');

  function update(id: string, state: IntentState, fields: { orderId?: number; positionId?: number; detail?: string; lookup?: boolean } = {}) {
    const at = stamp();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`UPDATE intents SET state = ?, order_id = COALESCE(?, order_id), position_id = COALESCE(?, position_id),
        detail = COALESCE(?, detail), lookups = lookups + ?, updated_at = ? WHERE id = ?`)
        .run(state, fields.orderId ?? null, fields.positionId ?? null, fields.detail ?? null, fields.lookup ? 1 : 0, at, id);
      insertEvent.run(id, at, state, fields.detail ?? null);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  // An intent left saved by an earlier run may have reached eToro before that run stopped.
  for (const row of db.prepare("SELECT id FROM intents WHERE state = 'saved'").all() as { id: string }[]) {
    update(row.id, 'unknown', { detail: 'The app stopped before the send was answered' });
  }

  function unresolved(): Intent[] {
    return (db.prepare(`SELECT * FROM intents WHERE state IN (${placeholders}) ORDER BY created_at, id`).all(...UNRESOLVED) as Record<string, any>[]).map(toIntent);
  }

  function get(id: string): Intent | null {
    const row = getRow.get(id) as Record<string, any> | undefined;
    return row ? toIntent(row) : null;
  }

  // Saves the intent, sends it once, and records the answer. The subject names what it acts on,
  // such as instrument:1001, position:3384520391 or order:13902598.
  async function submit(kind: IntentKind, subject: string, payload: unknown, sendOnce: (requestId: string) => Promise<{ orderId?: number }>): Promise<Intent> {
    const id = randomUUID();
    const at = stamp();
    db.exec('BEGIN IMMEDIATE');
    try {
      const busy = db.prepare(`SELECT id FROM intents WHERE subject = ? AND state IN (${placeholders}) LIMIT 1`).get(subject, ...UNRESOLVED);
      if (busy) throw new NotSentError(`An unresolved intent already covers ${subject}`);
      db.prepare('INSERT INTO intents (id, kind, subject, payload, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, kind, subject, JSON.stringify(payload), 'saved', at, at);
      insertEvent.run(id, at, 'saved', null);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }

    try {
      const result = await sendOnce(id);
      update(id, 'accepted', { orderId: result.orderId });
    } catch (error) {
      if (error instanceof NotSentError) update(id, 'refused', { detail: error.message });
      else if (error instanceof BrokerStatusError) update(id, 'refused', { detail: `HTTP ${error.status} ${error.detail}`.slice(0, 500) });
      else update(id, 'unknown', { detail: error instanceof Error ? error.message : 'Unknown failure' });
    }
    return get(id)!;
  }

  const submitOpen = (broker: Pick<EtoroBroker, 'open'>, order: OpenOrder) =>
    submit('open', `instrument:${order.instrumentId}`, order, requestId => broker.open(order, requestId));
  const submitClose = (broker: Pick<EtoroBroker, 'close'>, positionId: number, instrumentId: number) =>
    submit('close', `position:${positionId}`, { positionId, instrumentId }, requestId => broker.close(positionId, instrumentId, requestId));
  const submitCancel = (broker: Pick<EtoroBroker, 'cancel'>, target: { orderId: number; instrumentId: number; symbol?: string }) =>
    submit('cancel', `order:${target.orderId}`, target, async requestId => { await broker.cancel(target.orderId, requestId); return {}; });
  const submitEdit = (broker: Pick<EtoroBroker, 'editStops'>, positionId: number, stops: { stopLossRate?: number; takeProfitRate?: number }) =>
    submit('edit', `position-stops:${positionId}`, { positionId, ...stops }, async requestId => { await broker.editStops(positionId, stops, requestId); return {}; });

  // Settles each unresolved intent by lookup. It never sends an order. An unknown open or close
  // without an order number cannot be looked up and stays unknown for a person to reconcile.
  async function reconcile(broker: Lookups): Promise<Intent[]> {
    let portfolio: Awaited<ReturnType<Lookups['portfolio']>> | null = null;
    const loadPortfolio = async () => portfolio ??= await broker.portfolio();
    for (const intent of unresolved()) {
      if (intent.state === 'saved') continue;
      const payload = intent.payload as Record<string, any>;
      try {
        if (intent.kind === 'open' && intent.orderId) {
          const result = await broker.lookupOpen({ orderId: intent.orderId, instrumentId: payload.instrumentId, symbol: payload.symbol });
          const positionId = 'positionId' in result ? result.positionId : undefined;
          update(intent.id, result.state === 'unknown' ? intent.state : result.state, { positionId, lookup: true });
        } else if (intent.kind === 'close' && intent.orderId) {
          const result = await broker.lookupClose(intent.orderId);
          if (result.state === 'filled') update(intent.id, result.remainingUnits === 0 ? 'closed' : 'partial', { positionId: result.positionId, lookup: true });
          else update(intent.id, result.state === 'unknown' ? intent.state : result.state, { lookup: true });
        } else if (intent.kind === 'cancel') {
          // A cancel is settled by its order's own lookup: once that order ends, the cancel is done.
          const result = await broker.lookupOpen({ orderId: payload.orderId, instrumentId: payload.instrumentId, symbol: payload.symbol });
          const settled = !['pending', 'partial', 'unknown'].includes(result.state);
          update(intent.id, settled ? 'done' : intent.state, { detail: settled ? `Order ${result.state}` : undefined, lookup: true });
        } else if (intent.kind === 'edit') {
          const position = (await loadPortfolio()).positions.find(item => item.positionId === payload.positionId);
          if (!position) update(intent.id, 'done', { detail: 'Position no longer open', lookup: true });
          else if ((payload.stopLossRate === undefined || position.stopLossRate === payload.stopLossRate) &&
                   (payload.takeProfitRate === undefined || position.takeProfitRate === payload.takeProfitRate)) update(intent.id, 'done', { detail: 'Stops applied', lookup: true });
          else update(intent.id, intent.state, { lookup: true });
        }
      } catch (error) {
        update(intent.id, intent.state, { detail: `Lookup failed: ${error instanceof Error ? error.message : 'unknown'}`, lookup: true });
      }
    }
    return unresolved();
  }

  return { submit, submitOpen, submitClose, submitCancel, submitEdit, reconcile, unresolved, get, close: () => db.close() };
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
