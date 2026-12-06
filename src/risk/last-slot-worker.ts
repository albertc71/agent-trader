// One of two writers sharing a risk store and a journal, run on its own thread by the daily-count
// test. Each reads the day's count and then waits, up to a short time, for the other to have read it
// too: admission that holds the store from count to approval makes the second writer wait for the
// first to finish, so the wait times out and the second then finds no slot; admission that does not
// lets both read the same count and both send.
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { openJournal } from '../orders/journal.ts';
import { openRiskStore } from './store.ts';
import { createRiskEngine } from './engine.ts';
import { loadRiskConfig } from './config.ts';
import { AAPL_BUY, MSFT_BUY, NOW, OPEN_MARKET, account, heldPosition, inputs, msftInputs } from './test-inputs.ts';

const { dir, kind, who, shared, meetMs } = workerData as { dir: string; kind: 'buy' | 'close'; who: 0 | 1; shared: SharedArrayBuffer; meetMs: number };
const flags = new Int32Array(shared); // [0] writers that have read the count, [1] start signal
const store = openRiskStore(join(dir, 'risk.sqlite'));
const journal = openJournal(join(dir, 'journal.sqlite'));
const meet = () => {
  Atomics.add(flags, 0, 1); Atomics.notify(flags, 0);
  const until = Date.now() + meetMs;
  for (let seen = Atomics.load(flags, 0); seen < 2 && Date.now() < until; seen = Atomics.load(flags, 0)) Atomics.wait(flags, 0, seen, until - Date.now());
};
const engine = createRiskEngine({ config: loadRiskConfig(), store: { ...store, ordersApprovedOn: day => { const count = store.ordersApprovedOn(day); meet(); return count; } },
  haltFile: join(dir, 'HALT'), now: () => NOW });
const sent: string[] = [];
const broker = { open: async (order: { symbol: string }) => { sent.push(`open ${order.symbol}`); return { orderId: 1 }; }, close: async (positionId: number) => { sent.push(`close ${positionId}`); return { orderId: 2 }; } };

parentPort!.postMessage('ready');
if (Atomics.wait(flags, 1, 0, 10_000) === 'timed-out') throw new Error('The start signal never came');
let state: string;
if (kind === 'buy') {
  const result = await engine.placeBuy(journal, broker, who === 0 ? AAPL_BUY : MSFT_BUY, who === 0 ? inputs() : msftInputs(account()));
  state = result.intent?.state ?? `blocked ${result.verdict.approved ? '' : `${result.verdict.gate}: ${result.verdict.reason}`}`;
} else {
  const result = await engine.placeClose(journal, broker, heldPosition(who), OPEN_MARKET(2001 + who));
  state = result.intent?.state ?? `blocked ${result.approved ? '' : `${result.gate}: ${result.reason}`}`;
}
store.close(); journal.close();
parentPort!.postMessage({ state, sent });
