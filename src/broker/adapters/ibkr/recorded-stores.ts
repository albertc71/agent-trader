import { DatabaseSync } from 'node:sqlite';
import { cacheStatements } from '../../../sqlite.ts';
import { claimOpenStore, type IbkrOwner } from '../../../environment.ts';
import { executionIdentity, projectRecordedLots, sameEconomics } from './execution-reconciliation.ts';
import type { RecordedExecution, RecordedOrderBinding } from './execution-reconciliation.ts';
import type { LotLedger } from './own-orders.ts';

// One own order this engine sent, written before the write: the role it plays, the lot it belongs to and
// the instrument and size it was sent for. Gateway's later answers must match it to count.
export interface OwnIntent {
  clientId: number;
  orderId: number;
  role: 'open' | 'stop' | 'target' | 'sale';
  lotId: string;
  account: string;
  contractId: number;
  side: 'BOT' | 'SLD';
  units: number;
  // The whole-cent price a working buy is held at, for the cash it ties up.
  limitCents?: number;
}

export type ProtectiveLeg = 'stop' | 'target';

// A lot of this engine with units left that has no working stop or target at IBKR, or whose close cancelled them and
// sent no sale. missing names each leg that is not working, stop first. since is from when the lot was first recorded,
// and reason from the record that last named a further missing leg; positionId is the opening order's number.
export interface UnprotectedLot {
  lotId: string;
  positionId: number;
  contractId: number;
  missing: ProtectiveLeg[];
  since: string;
  reason: string;
}

const parse = <T>(row: { json: string }) => JSON.parse(row.json) as T;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// The journal's lot ledger for the offline IBKR engines: order bindings, own order intents, the one sale
// reserved per lot and the executions already trusted. Opening claims or accepts only its own engine's
// stamp, in the same write that creates the tables.
export function openRecordedJournal(path: string, owner: IbkrOwner = 'ibkr-recorded') {
  const db = new DatabaseSync(path);
  cacheStatements(db);
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    try {
      claimOpenStore(db, path, owner);
      db.exec(`CREATE TABLE IF NOT EXISTS recorded_lot_bindings (client_id INTEGER NOT NULL, order_id INTEGER NOT NULL, perm_id INTEGER NOT NULL UNIQUE, binding TEXT NOT NULL, PRIMARY KEY (client_id, order_id));
        CREATE TABLE IF NOT EXISTS recorded_trusted_executions (exec_id TEXT PRIMARY KEY, execution TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS recorded_order_intents (client_id INTEGER NOT NULL, order_id INTEGER NOT NULL, intent TEXT NOT NULL, PRIMARY KEY (client_id, order_id));
        CREATE TABLE IF NOT EXISTS recorded_sales (lot_id TEXT PRIMARY KEY, client_id INTEGER, order_id INTEGER);
        CREATE TABLE IF NOT EXISTS recorded_flow_hold (account TEXT NOT NULL, client_id INTEGER NOT NULL, until INTEGER NOT NULL, PRIMARY KEY (account, client_id));
        CREATE TABLE IF NOT EXISTS recorded_unprotected (lot_id TEXT PRIMARY KEY, lot TEXT NOT NULL)`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } catch (error) {
    db.close();
    throw error;
  }
  const inTransaction = <T>(work: () => T): T => {
    db.exec('BEGIN IMMEDIATE');
    try { const result = work(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  const allBindings = () => (db.prepare('SELECT binding AS json FROM recorded_lot_bindings ORDER BY rowid').all() as { json: string }[]).map(row => parse<RecordedOrderBinding>(row));
  const allTrusted = () => (db.prepare('SELECT execution AS json FROM recorded_trusted_executions ORDER BY rowid').all() as { json: string }[]).map(row => parse<RecordedExecution>(row));
  return Object.freeze({
    // Orders this engine sent, bound to the lot each one opens or sells. The pair and the permanent id are
    // each unique, so one order identity never joins two lots.
    addBinding: (binding: RecordedOrderBinding) => {
      db.prepare('INSERT INTO recorded_lot_bindings (client_id, order_id, perm_id, binding) VALUES (?, ?, ?, ?)')
        .run(binding.clientId, binding.orderId, binding.permId, JSON.stringify(binding));
    },
    bindings: allBindings,
    addIntents: (intents: readonly OwnIntent[]) => inTransaction(() => {
      const insert = db.prepare('INSERT INTO recorded_order_intents (client_id, order_id, intent) VALUES (?, ?, ?)');
      for (const intent of intents) insert.run(intent.clientId, intent.orderId, JSON.stringify(intent));
    }),
    intents: () => (db.prepare('SELECT intent AS json FROM recorded_order_intents ORDER BY rowid').all() as { json: string }[]).map(row => parse<OwnIntent>(row)),
    // One sale per lot, kept across restarts: the first reservation owns the lot until it is released, so a
    // second close is refused whether or not the first has an order yet.
    reserveSale: (lotId: string) => inTransaction(() => {
      const row = db.prepare('SELECT order_id FROM recorded_sales WHERE lot_id = ?').get(lotId) as { order_id: number | null } | undefined;
      if (row) throw new Error('A sale of this lot is already open');
      db.prepare('INSERT INTO recorded_sales (lot_id) VALUES (?)').run(lotId);
    }),
    markSale: (lotId: string, intent: OwnIntent) => inTransaction(() => {
      const claimed = db.prepare('UPDATE recorded_sales SET client_id = ?, order_id = ? WHERE lot_id = ? AND order_id IS NULL').run(intent.clientId, intent.orderId, lotId);
      if (Number(claimed.changes) !== 1) throw new Error('The sale reservation is not held for this lot');
      db.prepare('INSERT INTO recorded_order_intents (client_id, order_id, intent) VALUES (?, ?, ?)').run(intent.clientId, intent.orderId, JSON.stringify(intent));
    }),
    // Intents of an order refused before it left are removed; a bound one is never dropped.
    dropIntents: (intents: readonly OwnIntent[]) => inTransaction(() => {
      const bound = db.prepare('SELECT 1 FROM recorded_lot_bindings WHERE client_id = ? AND order_id = ?');
      const drop = db.prepare('DELETE FROM recorded_order_intents WHERE client_id = ? AND order_id = ?');
      for (const intent of intents) if (!bound.get(intent.clientId, intent.orderId)) drop.run(intent.clientId, intent.orderId);
    }),
    // A sale refused before it left stays unsent: its reservation and intent go so the lot can be sold again.
    releaseSale: (lotId: string) => inTransaction(() => {
      const row = db.prepare('SELECT client_id, order_id FROM recorded_sales WHERE lot_id = ?').get(lotId) as { client_id: number | null; order_id: number | null } | undefined;
      if (row?.order_id != null) db.prepare('DELETE FROM recorded_order_intents WHERE client_id = ? AND order_id = ?').run(row.client_id, row.order_id);
      db.prepare('DELETE FROM recorded_sales WHERE lot_id = ?').run(lotId);
    }),
    // A sale IBKR ended frees its lot; the paper broker's close lookup decides which endings do. Only the reservation
    // that names this very sale goes, so a lookup of an older sale can never free the reservation a later close holds.
    // The sale's intent stays: IBKR knows the order, and its rows must still be explained as this engine's own.
    releaseEndedSale: (lotId: string, sale: Pick<OwnIntent, 'clientId' | 'orderId'>) => {
      db.prepare('DELETE FROM recorded_sales WHERE lot_id = ? AND client_id = ? AND order_id = ?').run(lotId, sale.clientId, sale.orderId);
    },
    // Trusts executions Gateway reported once they are consistent with every earlier trusted one. Reading,
    // checking and writing share one write lock, so two engines cannot each trust a half of a correction.
    // seen is everything Gateway reported, the whole set the projection must replay; own is the part that
    // belongs to this engine's orders and is stored.
    appendTrustedExecutions: (account: string, seen: readonly RecordedExecution[], own: readonly RecordedExecution[]) => inTransaction(() => {
      const stored = allTrusted();
      const known = new Map(stored.map(item => [item.execId, item]));
      // Every raw row is checked before an exact duplicate collapses: a later row with the same id as an
      // earlier one, trusted or not, must be identical to it.
      const firstSeen = new Map<string, RecordedExecution>();
      for (const item of seen) {
        const trustedBefore = known.get(item.execId);
        // A stored execution read again with its commission not reported yet is a pending fee, not a correction.
        if (trustedBefore && !(executionIdentity(trustedBefore) === executionIdentity(item) && sameEconomics(trustedBefore, item))) throw new Error('IBKR execution id was reported with different content');
        const earlier = trustedBefore ?? firstSeen.get(item.execId);
        if (!trustedBefore && earlier && !same(earlier, item)) throw new Error('IBKR execution id was reported with different content');
        firstSeen.set(item.execId, earlier ?? item);
      }
      const fresh: RecordedExecution[] = [];
      for (const item of own) {
        const earlier = known.get(item.execId) ?? firstSeen.get(item.execId);
        if (earlier && !same(earlier, item)) throw new Error('Trusted execution changed');
        if (!known.has(item.execId) && !fresh.some(other => other.execId === item.execId)) fresh.push(item);
      }
      const all = [...stored, ...fresh];
      const everything = [...seen.filter(item => !all.some(other => other.execId === item.execId)), ...all];
      projectRecordedLots(account, allBindings(), everything, all);
      const insert = db.prepare('INSERT INTO recorded_trusted_executions (exec_id, execution) VALUES (?, ?)');
      for (const item of fresh) insert.run(item.execId, JSON.stringify(item));
      return fresh.length;
    }),
    trustedExecutions: allTrusted,
    // The lots kept as unprotected, oldest first.
    unprotected: () => (db.prepare('SELECT lot AS json FROM recorded_unprotected ORDER BY rowid').all() as { json: string }[]).map(row => parse<UnprotectedLot>(row)),
    // A lot already kept keeps its first time. Its record changes only when the new one names a leg it did not: a
    // reading that finds the same legs missing keeps the reason a failed close gave, while a stop lost after the target
    // widens the record to both legs with the reason that lost it.
    markUnprotected: (lot: UnprotectedLot) => {
      const row = db.prepare('SELECT lot AS json FROM recorded_unprotected WHERE lot_id = ?').get(lot.lotId) as { json: string } | undefined;
      if (!row) { db.prepare('INSERT INTO recorded_unprotected (lot_id, lot) VALUES (?, ?)').run(lot.lotId, JSON.stringify(lot)); return; }
      const kept = parse<UnprotectedLot>(row);
      if (lot.missing.every(leg => kept.missing.includes(leg))) return;
      const missing = (['stop', 'target'] as const).filter(leg => kept.missing.includes(leg) || lot.missing.includes(leg));
      db.prepare('UPDATE recorded_unprotected SET lot = ? WHERE lot_id = ?').run(JSON.stringify({ ...lot, missing, since: kept.since }), lot.lotId);
    },
    clearUnprotected: (lotId: string) => { db.prepare('DELETE FROM recorded_unprotected WHERE lot_id = ?').run(lotId); },
    // The order-to-fill hold for when its own file cannot be written.
    flowHold: (account: string, clientId: number) => ({
      read: (): number => (db.prepare('SELECT until FROM recorded_flow_hold WHERE account = ? AND client_id = ?').get(account, clientId) as { until: number } | undefined)?.until ?? 0,
      write: (until: number) => { db.prepare('INSERT INTO recorded_flow_hold (account, client_id, until) VALUES (?, ?, ?) ON CONFLICT(account, client_id) DO UPDATE SET until = excluded.until').run(account, clientId, until); },
    }),
    close: () => db.close(),
  });
}

export type RecordedJournal = ReturnType<typeof openRecordedJournal>;

export const asLotLedger = (lots: RecordedJournal): LotLedger => ({
  bindings: lots.bindings, trustedExecutions: lots.trustedExecutions, bind: lots.addBinding, intents: lots.intents, addIntents: lots.addIntents,
  reserveSale: lots.reserveSale, markSale: lots.markSale, releaseSale: lots.releaseSale, releaseEndedSale: lots.releaseEndedSale, dropIntents: lots.dropIntents, appendTrusted: lots.appendTrustedExecutions,
  unprotected: lots.unprotected, markUnprotected: lots.markUnprotected, clearUnprotected: lots.clearUnprotected,
});
