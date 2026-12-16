// Intent: paper is judged on Demo fills, pilot and scale on Real ones, each from a journal that is that
// account's own. Fixture rationale: journals written by the order journal's own submit and reconcile,
// stamped as each engine stamps them, over the generated finished AAPL days, 11 Sep to 3 Dec 2026.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { BrokerAdapter, Candle } from '../broker/adapter.ts';
import { ETORO_VENUE } from '../broker/adapters/etoro/venue.ts';
import { claimStore } from '../environment.ts';
import type { StoreOwner } from '../environment.ts';
import { openJournal } from '../orders/journal.ts';
import { backtest } from './backtest.ts';
import type { CostLegs } from './backtest.ts';
import type { DailyBar } from './data.ts';
import { parityReplay } from './parity.ts';
import { attributedStrategy } from './registry.ts';
import { accountFills, stageDays } from './stage-evidence.ts';
import type { AccountFolders } from './stage-evidence.ts';
import { entryOf } from './test-registry.ts';

const raw = JSON.parse(readFileSync(new URL('../fixtures/generated-candles.json', import.meta.url), 'utf8')) as { cases: Record<'AAPL', { now: string; daily: Candle[] }> };
const bars: DailyBar[] = raw.cases.AAPL.daily.filter(candle => candle.fromDate.slice(0, 10) < raw.cases.AAPL.now.slice(0, 10))
  .sort((a, b) => a.fromDate.localeCompare(b.fromDate))
  .map(candle => ({ date: candle.fromDate.slice(0, 10), open: candle.open, high: candle.high, low: candle.low, close: candle.close, volume: candle.volume ?? 0 }));
const securities = [{ symbol: 'AAPL', market: 'us', firstDate: bars[0].date, lastDate: bars.at(-1)!.date, delisted: false, bars }];
const FREE: CostLegs = { buyBps: 0, sellBps: 0, financingBpsPerDay: 0, weekendMultiplier: 1 };
const chosen = { atrPeriod: 14, stopAtr: 1, targetAtr: 1.5, maxHoldBars: 3, cooldownLosses: 0, cooldownBars: 0, lookback: 5, trendPeriod: 0 };
const entry = entryOf('breakout-20@1', 'a', chosen);
const first = backtest(securities, { kind: 'breakout', params: chosen, from: bars[0].date, to: bars.at(-1)!.date, legsFor: () => FREE }).trades[0];

function folders(t: { after(fn: () => void): void }): AccountFolders {
  const dir = mkdtempSync(join(tmpdir(), 'stage-evidence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { demo: join(dir, 'data'), real: join(dir, 'data-real') };
}

// One filled buy of the strategy at `price` in the folder's journal, stamped for `owner`.
async function boughtIn(folder: string, owner: StoreOwner, price: number) {
  mkdirSync(folder, { recursive: true });
  const path = join(folder, 'orders.sqlite');
  claimStore(path, owner);
  const journal = openJournal(path, () => new Date(`${first.entryDate}T14:30:00.000Z`), owner === 'ibkr-recorded' ? { owner } : {});
  const broker = {
    async open() { return { orderId: 77001 }; },
    async lookupOpen() { return { state: 'filled', orderId: 77001, positionId: 88001, fill: { price, units: 0.2, at: `${first.entryDate}T14:30:05.000Z`, conversionRate: 1, feesUsd: 0 } }; },
    async portfolio() { return { cashCents: 0, heldOrders: [], positions: [{ positionId: 88001 }] }; },
    async closedPositions() { return []; },
  } as unknown as BrokerAdapter;
  await journal.submitOpen(broker, { symbol: 'AAPL', instrument: ETORO_VENUE.key(1001), units: 0.2, limitRate: price, stopLossRate: price - 5, takeProfitRate: price + 5 }, { strategyId: attributedStrategy(entry) });
  await journal.reconcile(broker);
  journal.close();
}

test('Stage evidence: paper is judged on the Demo journal, pilot and scale on the Real one', async t => {
  const at = folders(t);
  // Demo bought at the backtest's own open; Real paid 2 percent more.
  await boughtIn(at.demo, 'demo', first.entryPrice);
  await boughtIn(at.real, 'real', first.entryPrice * 1.02);
  const verdict = (stage: 'paper' | 'pilot' | 'scale') => stageDays(stage, at, fills => parityReplay(entry, securities, fills, () => FREE), bars.map(bar => bar.date))[0];
  assert.deepEqual(verdict('paper'), { day: first.entryDate, ok: true, why: null });
  const off = { day: first.entryDate, ok: false, why: "AAPL: live entry 200 bps from the backtest's" };
  assert.deepEqual(verdict('pilot'), off);
  assert.deepEqual(verdict('scale'), off);
});

test('Stage evidence: a journal counts for an account only when that account\'s engine owns it', async t => {
  const owners: StoreOwner[] = ['demo', 'real', 'real-recorded', 'ibkr-recorded'];
  for (const account of ['demo', 'real'] as const) {
    for (const owner of owners) {
      const at = folders(t);
      await boughtIn(at[account], owner, first.entryPrice);
      if (owner === account) assert.equal(accountFills(at, account).length, 1, `${owner} as ${account}`);
      else assert.throws(() => accountFills(at, account), /is not the (Demo|Real) account's order journal/, `${owner} as ${account}`);
    }
  }
});

test('Stage evidence: a missing journal is refused and not created', t => {
  const at = folders(t);
  mkdirSync(at.real, { recursive: true });
  assert.throws(() => accountFills(at, 'real'), /there is no Real order journal/);
  assert.equal(existsSync(join(at.real, 'orders.sqlite')), false);
});
