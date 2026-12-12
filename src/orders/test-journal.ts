import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openJournal, type Journal, type Lookups } from './journal.ts';
import { parseCloseLookup, parseOpenLookup, parseTradeHistory } from '../broker/adapters/etoro/broker.ts';
import { documentedHistoryTrade } from '../broker/adapters/etoro/documented-history.ts';
import { RECORDED_OPEN_ORDER, RECORDED_POSITION_ID, recordedCloseLookup, recordedOpenLookup } from '../broker/adapters/etoro/recorded-lookups.ts';
import type { OpenOrder } from '../broker/adapter.ts';

export const AAPL: OpenOrder = { symbol: 'AAPL', instrument: 'etoro:1001', units: 0.25, limitRate: 238.5, stopLossRate: 233.73, takeProfitRate: 248.04 };
export const keys = { read: async () => ({ app: 'example-public-key', user: 'example-demo-read-key' }), write: async () => ({ app: 'example-public-key', user: 'example-demo-write-key' }) };

export function tempDir(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-journal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Cases run serially. Only the starting journal is reusable: a restart must run
// recovery on a new connection while the earlier connections are still open.
export function journalCases(t: { after(fn: () => void): void }, { now, recoverOwnBook }: { now?: () => Date; recoverOwnBook?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-journal-'));
  const path = join(dir, 'orders.sqlite');
  const open = () => openJournal(path, now, { recoverOwnBook });
  const first = open();
  const reset = new DatabaseSync(path);
  const restarts: Journal[] = [];
  const tables = ['intents', 'intent_events', 'operator_actions', 'fills', 'venue_closes', 'attributions'];
  const clear = tables.toReversed().map(table => `DELETE FROM ${table};`).join(' ');
  let seed = '';
  function closeRestarts() {
    for (const journal of restarts) journal.close();
    restarts.length = 0;
  }
  t.after(() => {
    closeRestarts();
    first.close();
    reset.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    async seedBuy() {
      await placeBuy(first);
      await first.reconcile(venue().lookups);
      for (const table of tables) {
        reset.exec(`CREATE TEMP TABLE seed_${table} AS SELECT * FROM ${table}`);
        seed += `INSERT INTO ${table} SELECT * FROM seed_${table};`;
      }
    },
    start() {
      closeRestarts();
      reset.exec(`BEGIN; ${clear} DELETE FROM sqlite_sequence; ${seed} COMMIT;`);
      return first;
    },
    restart() {
      const journal = open();
      restarts.push(journal);
      return journal;
    },
  };
}

const VENUE_BUY: OpenOrder = { symbol: 'AAPL', instrument: 'etoro:1001', units: 0.25, limitRate: RECORDED_OPEN_ORDER.limitRate, stopLossRate: 231.73, takeProfitRate: 245.53 };
export const HELD = { positionId: RECORDED_POSITION_ID, instrument: 'etoro:1001' as const, units: 0.25, openRate: 236.44, stopLossRate: 231.73, takeProfitRate: 245.53 };
export const historyRow = (closeRate: number, closeTimestamp: string) =>
  documentedHistoryTrade({ positionId: RECORDED_POSITION_ID, closeRate, closeTimestamp, stopLossRate: 231.73, takeProfitRate: 245.53 });
export const placeBuy = (journal: Journal) => journal.submitOpen({ open: async () => ({ orderId: RECORDED_OPEN_ORDER.orderId }) }, VENUE_BUY);
export const closesOf = (journal: Journal) => journal.fills().filter(fill => fill.kind === 'close');

// eToro as the journal reads it for the recorded buy: held until closed, then gone from the
// portfolio with the buy's own lookup answering closed, and in the history once history is set.
export function venue() {
  const state = { closed: false, history: [] as unknown[], historyReads: [] as string[], historyFails: false };
  const openLookup = () => {
    const answer = structuredClone(recordedOpenLookup);
    answer.positionExecutions[0].state = state.closed ? 'closed' : 'open';
    return answer;
  };
  const lookups: Lookups = {
    lookupOpen: async expected => parseOpenLookup(openLookup(), { ...expected, instrumentId: RECORDED_OPEN_ORDER.instrumentId }),
    lookupClose: async orderId => parseCloseLookup(recordedCloseLookup, orderId),
    portfolio: async () => ({ cashCents: 10_001_762, heldOrders: [], positions: state.closed ? [] : [HELD] }),
    closedPositions: async since => {
      state.historyReads.push(since);
      if (state.historyFails) throw new Error('ECONNRESET');
      return parseTradeHistory(state.history).trades;
    },
  };
  return { state, lookups };
}
