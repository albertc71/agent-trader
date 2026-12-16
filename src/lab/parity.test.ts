// Intent: the brief's backtest-versus-live parity replay. An approved strategy is replayed over the
// bars the market saw and set beside the order journal's fills attributed to it: each live trade is
// paired with the backtest's trade in the same stock on the same entry date, with the price
// differences in basis points; a trade only one side took is named; a strategy with no live fills
// reports none rather than a match. Bars are the generated finished AAPL days, 11 Sep to 3 Dec 2026.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { backtest } from './backtest.ts';
import type { CostLegs } from './backtest.ts';
import { liveTrades, parityReplay } from './parity.ts';
import type { ApprovedEntry } from './registry.ts';
import type { DailyBar } from './data.ts';
import type { Candle } from '../broker/adapter.ts';
import type { FillRow } from '../orders/journal.ts';

const raw = JSON.parse(readFileSync(new URL('../fixtures/generated-candles.json', import.meta.url), 'utf8')) as { cases: Record<'AAPL', { now: string; daily: Candle[] }> };
const bars: DailyBar[] = raw.cases.AAPL.daily.filter(candle => candle.fromDate.slice(0, 10) < raw.cases.AAPL.now.slice(0, 10))
  .sort((a, b) => a.fromDate.localeCompare(b.fromDate))
  .map(candle => ({ date: candle.fromDate.slice(0, 10), open: candle.open, high: candle.high, low: candle.low, close: candle.close, volume: candle.volume ?? 0 }));
const securities = [{ symbol: 'AAPL', market: 'us', firstDate: bars[0].date, lastDate: bars.at(-1)!.date, delisted: false, bars }];
const FREE: CostLegs = { buyBps: 0, sellBps: 0, financingBpsPerDay: 0, weekendMultiplier: 1 };
const chosen = { atrPeriod: 14, stopAtr: 1, targetAtr: 1.5, maxHoldBars: 3, cooldownLosses: 0, cooldownBars: 0, lookback: 5, trendPeriod: 0 };
const entry: ApprovedEntry = { strategyId: 'aapl-breakout@1', approvedAt: '2026-10-01T09:00:00.000Z', operator: 'Operator One', journal: { seq: 1, sha256: 'b'.repeat(64) },
  template: { id: 'aapl-breakout', kind: 'breakout' }, chosen, dataDigest: 'a'.repeat(64), costs: {} };
// Fills carry the strategy's id and its trial's digest; the same id under another trial is another strategy.
const NAMED = `aapl-breakout@1#${'b'.repeat(64)}`;
const replayed = backtest(securities, { kind: 'breakout', params: chosen, from: bars[0].date, to: bars.at(-1)!.date, legsFor: () => FREE }).trades;

const fill = (kind: 'open' | 'close', positionId: number, date: string, price: number, strategyId: string | null, exitReason: string | null = null): FillRow => ({
  intentId: `intent-${kind}-${positionId}`, kind, symbol: 'AAPL', orderId: positionId * 10 + (kind === 'open' ? 1 : 2), positionId, instrument: 'etoro:1001',
  price, units: 0.14, conversionRate: 1, feesUsd: 0, executedAt: `${date}T14:30:05.000Z`, slippageBps: null, realizedPnlCents: null, strategyId,
  planSeq: 1, entryCondition: null, conviction: null, exitReason, gitHead: null, riskConfigSha256: null, plannerConfigSha256: null,
});

test('Spec lab parity: the fixture\'s replay takes at least two trades to compare against', () => {
  assert.ok(replayed.length >= 2, `${replayed.length} trades`);
});

test('Spec lab parity: a live trade on the backtest\'s entry date is paired with its price gaps; one-sided trades are named', () => {
  const twin = replayed[0];
  const fills = [
    // Bought 5 bps over the backtest's open and sold 10 bps under its exit.
    fill('open', 1, twin.entryDate, twin.entryPrice * 1.0005, NAMED),
    fill('close', 1, twin.exitDate, twin.exitPrice * 0.999, null, 'planner'),
    // A buy on a day the backtest did not enter, still open.
    fill('open', 2, '2026-09-15', 231.2, NAMED),
    // Another strategy's buy, or the same id under another trial, is not this strategy's.
    fill('open', 4, replayed[0].entryDate, replayed[0].entryPrice, `${entry.strategyId}#${'c'.repeat(64)}`),
    fill('open', 5, replayed[1].entryDate, replayed[1].entryPrice, entry.strategyId),
    fill('open', 3, replayed[1].entryDate, replayed[1].entryPrice, 'other@4'),
  ];
  const report = parityReplay(entry, securities, fills, () => FREE);
  assert.equal(report.status, 'compared');
  const paired = report.rows.find(row => row.live && row.backtest)!;
  assert.deepEqual([paired.entryDate, paired.entryDiffBps, paired.exitDiffBps, paired.sameExitDate], [twin.entryDate, 5, -10, true]);
  assert.equal(report.matched, 1);
  assert.equal(report.liveOnly, 1);
  assert.equal(report.rows.find(row => row.live && !row.backtest)!.entryDate, '2026-09-15');
  // Every replayed trade entered from the first live entry on, other than the paired one.
  assert.equal(report.backtestOnly, replayed.filter(trade => trade.entryDate >= '2026-09-15').length - 1);
  assert.equal(report.meanAbsEntryDiffBps, 5);
});

// Intent: parity must distinguish the journal's 0.12-unit partial sale from a completed 0.25-unit
// exit. Vary the price and day of the venue's sale so neither fill alone can stand for both.
const buy = { ...fill('open', 1, '2026-10-07', 203.43, NAMED), units: 0.25 };
const partial = { ...fill('close', 1, '2026-10-07', 204, null, 'planner'), units: 0.12, executedAt: '2026-10-07T16:30:05.000Z' };
const rest = { ...fill('close', 1, '2026-10-08', 226, NAMED, 'venue-other'), units: 0.13, intentId: null, orderId: null, conversionRate: null };

test('Lab parity: an incomplete sale keeps the matched entry but gives no exit comparison', () => {
  const unrelated = { ...rest, positionId: 2 };
  for (const units of [0.12, 0.2499995]) {
    const report = parityReplay(entry, securities, [unrelated, { ...partial, units }, buy], () => FREE);
    const row = report.rows.find(row => row.live)!;
    assert.deepEqual([report.matched, row.entryDiffBps], [1, 0]);
    assert.deepEqual([row.live!.exitPrice, row.live!.exitDate, row.live!.exitReason, row.exitDiffBps, row.sameExitDate],
      [null, null, null, null, null]);
  }
});

test('Lab parity: a split exit compares the unit-weighted price and the final sale day', () => {
  const report = parityReplay(entry, securities, [rest, partial, buy], () => FREE);
  const row = report.rows.find(row => row.live)!;
  // The sales bring in 24.48 + 29.38 for a quarter share, versus the 7 October target of 212.0172575.
  assert.deepEqual([row.live!.exitPrice, row.live!.exitDate, row.live!.exitReason, row.exitDiffBps, row.sameExitDate],
    [215.44, '2026-10-08', 'venue-other', 161.44, false]);
});

// Bounded check of the split-exit rule: every subset and order of three sales of the same buy.
// In some orders 0.12 + 0.11 + 0.02 falls just short of 0.25 in floating point.
test('Lab parity: only a complete set of closes prices the exit, in any order', () => {
  const second = { ...partial, units: 0.11, price: 220, executedAt: '2026-10-07T18:30:05.000Z', intentId: 'close-2', orderId: 13 };
  function check(sales: FillRow[], remaining: FillRow[]) {
    const [trade] = liveTrades([...sales, buy], NAMED);
    if (remaining.length === 0) {
      // 24.48 + 24.20 + 4.52 = 53.20 for a quarter share.
      assert.ok(trade.exitPrice !== null && Math.abs(trade.exitPrice - 212.8) < 1e-10);
      assert.deepEqual([trade.exitDate, trade.exitReason], ['2026-10-08', 'venue-other']);
    } else {
      assert.deepEqual([trade.exitPrice, trade.exitDate, trade.exitReason], [null, null, null]);
    }
    for (const next of remaining) check([...sales, next], remaining.filter(sale => sale !== next));
  }
  check([], [partial, second, { ...rest, units: 0.02 }]);
});

test('Spec lab parity: a strategy with no live fills reports none, not a match', () => {
  const report = parityReplay(entry, securities, [fill('open', 3, replayed[0].entryDate, replayed[0].entryPrice, 'other@4')], () => FREE);
  assert.deepEqual([report.status, report.matched, report.rows.length], ['no-live-trades', 0, 0]);
});
