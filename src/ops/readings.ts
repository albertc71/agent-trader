// One Ops reading from the trading loop's SQLite files, each opened read-only so the monitor cannot
// change what it watches. A file that does not exist yet is no failure: the loop may never have run.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertLegacyStore, assertOwnedStore, ForeignStoreOwnerError } from '../environment.ts';
import type { StoreOwner } from '../environment.ts';
import { stuckReason, UNRESOLVED } from '../orders/journal.ts';
import type { IntentKind, IntentState } from '../orders/journal.ts';
import type { CheckId, OpsConfig } from './monitor.ts';

export interface Failing {
  check: CheckId;
  detail: string;
}

function readOnly<T>(path: string, read: (db: DatabaseSync) => T, owner?: StoreOwner): T | null {
  if (!existsSync(path)) return null;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN');
    try {
      if (owner !== undefined) assertOwnedStore(db, path, owner);
      else assertLegacyStore(db, path);
      const result = read(db);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
}

export function readOps(dataDir: string, config: OpsConfig, at: Date, options: { owner?: StoreOwner } = {}): Failing[] {
  const since = new Date(at.getTime() - config.windowMinutes * 60_000).toISOString();
  const failing: Failing[] = [];
  const attempt = (name: string, read: () => void) => {
    try { read(); } catch (error) {
      if (error instanceof ForeignStoreOwnerError) throw error;
      failing.push({ check: 'unreadable', detail: `${name}: ${(error as Error).message}` });
    }
  };

  attempt('market.sqlite', () => {
    const rows = readOnly(join(dataDir, 'market.sqlite'), db => db.prepare("SELECT ok FROM fetch_log WHERE source NOT IN ('finnhub', 'sec', 'store', 'poller') AND at >= ? ORDER BY at DESC").all(since) as { ok: number }[], options.owner);
    if (rows && rows.length > 0 && rows.every(r => r.ok === 0)) failing.push({ check: 'market-data', detail: `all ${rows.length} broker market data reads in the last ${config.windowMinutes} minutes failed` });
  });
  attempt('loop.sqlite', () => {
    const count = readOnly(join(dataDir, 'loop.sqlite'), db => (db.prepare("SELECT COUNT(*) AS n FROM loop_events WHERE kind = 'error' AND at >= ?").get(since) as { n: number }).n, options.owner);
    if (count !== null && count >= config.maxLoopErrors) failing.push({ check: 'loop-errors', detail: `${count} loop errors in the last ${config.windowMinutes} minutes` });
  });
  attempt('orders.sqlite', () => {
    const rows = readOnly(join(dataDir, 'orders.sqlite'), db => db.prepare(`SELECT id, kind, state, order_id FROM intents WHERE state IN (${UNRESOLVED.map(() => '?').join(', ')}) ORDER BY rowid`).all(...UNRESOLVED) as { id: string; kind: IntentKind; state: IntentState; order_id: number | null }[], options.owner);
    const stuck = (rows ?? []).filter(r => stuckReason({ kind: r.kind, state: r.state, orderId: r.order_id }));
    if (stuck.length > 0) failing.push({ check: 'stuck-orders', detail: `${stuck.length} order intents no lookup can settle: ${stuck.map(r => r.id).join(', ')}` });
  });
  return failing;
}
