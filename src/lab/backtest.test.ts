// Intent: the brief's fill rules - trades fill at the next bar's open; a stop and target scaled by
// the ATR of the signal bar; a bar touching both exits at the stop (stop-first); an open through the
// stop or target fills at that open (gap-through); a delisted stock's position closes at its last
// close - and its venue-aware cost stress: 2x multiplies spread, conversion and commission while the
// UK statutory buy tax is charged once as written, and an unmeasured figure is never guessed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { backtest, costLegs, nightsBetween, simulate, UnknownCostError } from './backtest.ts';
import type { CostLegs } from './backtest.ts';
import { roundTripCostBps } from '../broker/adapter.ts';
import { ETORO_COSTS } from '../broker/adapters/etoro/venue.ts';
import type { DailyBar } from './data.ts';
import type { Candle } from '../broker/adapter.ts';

const FREE: CostLegs = { buyBps: 0, sellBps: 0, financingBpsPerDay: 0, weekendMultiplier: 1 };

test('Spec lab costs: at 2x eToro UK pays double the assumed spread and conversion but its 50 bps stamp duty once', () => {
  const legs = costLegs(ETORO_COSTS, 'uk', 500_000, 2, { spreadBps: 12, fxSpreadBps: 25 });
  // 2 x (12 + 2 x 25 + 0 commission) + 50 = 174 round trip: 50 + 62 on the buy, 62 on the sell.
  assert.deepEqual([legs.buyBps, legs.sellBps], [112, 62]);
  const measured = { markets: { uk: { ...ETORO_COSTS.markets.uk, spreadBps: 12, fxSpreadBps: 25 } } };
  assert.equal(legs.buyBps + legs.sellBps, roundTripCostBps(measured, 'uk', { notionalCents: 500_000, stress: 2 }));
});

test('Spec lab costs: an unmeasured spread stops the run instead of costing nothing', () => {
  assert.throws(() => costLegs(ETORO_COSTS, 'us', 500_000, 2), UnknownCostError);
  assert.throws(() => costLegs(ETORO_COSTS, 'uk', 500_000, 2, { spreadBps: 12 }), UnknownCostError);
  assert.throws(() => costLegs(ETORO_COSTS, 'xetra', 500_000, 2, { spreadBps: 12 }), UnknownCostError);
});

test('Spec lab costs: a figure the venue measured cannot be replaced by an assumption', () => {
  // eToro's US conversion fee is measured at 0.
  assert.throws(() => costLegs(ETORO_COSTS, 'us', 500_000, 2, { spreadBps: 3, fxSpreadBps: 0 }), /measured/);
});

test('Spec lab costs: a Friday to Monday hold is three nights, two of them at the weekend', () => {
  assert.deepEqual(nightsBetween('2026-12-04', '2026-12-07'), { nights: 3, weekendNights: 2 });
  assert.deepEqual(nightsBetween('2026-12-01', '2026-12-02'), { nights: 1, weekendNights: 0 });
});

// A long entry signalled on 30 Nov with an ATR of 1 fills at the 1 Dec open of 100: stop 98 (2 ATR
// under), target 103 (3 ATR over). The 2 Dec bar is quiet; the 3 Dec bar takes each shape under
// test; the 4 Dec bar ends the range.
const STOP = 98, TARGET = 103;
const bar = (date: string, open: number, high: number, low: number, close: number): DailyBar => ({ date, open, high, low, close, volume: 1_000_000 });
const run = (shaped: DailyBar, entryBar = bar('2026-12-01', 100, 101, 99, 100), legs = FREE, delisted = false) => {
  const bars = [bar('2026-11-30', 99, 100, 98.5, 99.5), entryBar, bar('2026-12-02', 100, 101, 99, 100), shaped, bar('2026-12-04', 100, 101, 99, 100.5)];
  const sig = { entry: [true, false, false, false, false], exit: [false, false, false, false, false], atr: [1, 1, 1, 1, 1] };
  return simulate('TEST', bars, sig, { from: '2026-11-30', to: '2026-12-04', legs, delisted, cooldownLosses: 0, cooldownBars: 0, stopAtr: 2, targetAtr: 3, maxHoldBars: 100 });
};

// The rule as the brief states it, written apart from the backtester: an open through a level fills
// at the open; otherwise the stop is taken before the target whenever the bar reached it.
function expectedExit(open: number, high: number, low: number): { price: number; reason: string } | null {
  if (open <= STOP) return { price: open, reason: 'stop-gap' };
  if (open >= TARGET) return { price: open, reason: 'target-gap' };
  if (low <= STOP) return { price: STOP, reason: 'stop' };
  if (high >= TARGET) return { price: TARGET, reason: 'target' };
  return null;
}

test('Formal lab exits: every bar shape over the levels around the stop and target exits as the rule says (bounded check)', () => {
  const levels = [95, 97, 98, 99, 100, 102, 103, 104, 106];
  let shapes = 0;
  for (const open of levels) for (const close of levels) for (const high of levels) for (const low of levels) {
    if (low > Math.min(open, close) || high < Math.max(open, close)) continue;
    shapes++;
    const { trades } = run(bar('2026-12-03', open, high, low, close));
    assert.equal(trades.length, 1);
    const want = expectedExit(open, high, low) ?? { price: 100.5, reason: 'end' };
    const got = trades[0];
    assert.deepEqual([got.entryPrice, got.stop, got.target], [100, STOP, TARGET]);
    assert.deepEqual({ price: got.exitPrice, reason: got.reason }, want, `open ${open} high ${high} low ${low} close ${close}`);
    assert.equal(got.exitDate, want.reason === 'end' ? '2026-12-04' : '2026-12-03');
  }
  assert.equal(shapes, 825);
});

test('Formal lab exits: on the entry bar the open is the fill, so only the intrabar stop-first rule applies (bounded check)', () => {
  const levels = [95, 97, 98, 99, 100, 102, 103, 104, 106];
  for (const close of levels) for (const high of levels) for (const low of levels) {
    if (low > Math.min(100, close) || high < Math.max(100, close)) continue;
    const { trades } = run(bar('2026-12-03', 100, 101, 99, 100), bar('2026-12-01', 100, high, low, close));
    const want = low <= STOP ? { price: STOP, reason: 'stop', date: '2026-12-01' } : high >= TARGET ? { price: TARGET, reason: 'target', date: '2026-12-01' } : { price: 100.5, reason: 'end', date: '2026-12-04' };
    assert.deepEqual({ price: trades[0].exitPrice, reason: trades[0].reason, date: trades[0].exitDate }, want, `high ${high} low ${low} close ${close}`);
  }
});

test('Spec lab exits: a delisted stock\'s position closes at its last close', () => {
  const { trades } = run(bar('2026-12-03', 100, 101, 99, 100), undefined, FREE, true);
  assert.deepEqual([trades[0].exitDate, trades[0].exitPrice, trades[0].reason], ['2026-12-04', 100.5, 'delisted']);
});

test('Spec lab exits: costs come off the trade and its daily returns, and add up the same both ways', () => {
  const legs: CostLegs = { buyBps: 112, sellBps: 62, financingBpsPerDay: 1, weekendMultiplier: 3 };
  const { trades, returns } = run(bar('2026-12-03', 100, 101, 97, 99), undefined, legs);
  // Held 1 to 3 Dec: two weeknights of financing at 1 bps.
  assert.equal(trades[0].costBps, 112 + 62 + 2);
  assert.ok(Math.abs(trades[0].netReturn - (98 / 100 - 1 - 176 / 10_000)) < 1e-12);
  const daily = ['2026-12-01', '2026-12-02', '2026-12-03'].map(date => returns.get(date)!);
  // Day by day: 100 -> 100 less the buy, 100 -> 100, 100 -> 98 less the sell and financing.
  assert.ok(Math.abs(daily[0] - -0.0112) < 1e-12 && daily[1] === 0 && Math.abs(daily[2] - (98 / 100 - 1 - 0.0064)) < 1e-12);
});

// Generated bars: the fixture's finished AAPL days, 11 Sep to 3 Dec 2026.
const raw = JSON.parse(readFileSync(new URL('../fixtures/generated-candles.json', import.meta.url), 'utf8')) as { cases: Record<'AAPL', { now: string; daily: Candle[] }> };
const aapl: DailyBar[] = raw.cases.AAPL.daily.filter(candle => candle.fromDate.slice(0, 10) < raw.cases.AAPL.now.slice(0, 10))
  .sort((a, b) => a.fromDate.localeCompare(b.fromDate))
  .map(candle => ({ date: candle.fromDate.slice(0, 10), open: candle.open, high: candle.high, low: candle.low, close: candle.close, volume: candle.volume ?? 0 }));

test('Spec lab backtest: on the generated AAPL bars every breakout entry fills at the open of the bar after its signal', () => {
  const security = { symbol: 'AAPL', market: 'us', firstDate: aapl[0].date, lastDate: aapl[aapl.length - 1].date, delisted: false, bars: aapl };
  const params = { atrPeriod: 14, stopAtr: 2, targetAtr: 3, maxHoldBars: 10, cooldownLosses: 0, cooldownBars: 0, lookback: 10, trendPeriod: 0 };
  const result = backtest([security], { kind: 'breakout', params, from: aapl[15].date, to: aapl[aapl.length - 1].date, legsFor: () => FREE });
  assert.ok(result.trades.length > 0);
  for (const trade of result.trades) {
    const i = aapl.findIndex(day => day.date === trade.entryDate);
    // The signal bar closed above the highest high of the 10 bars before it.
    assert.ok(aapl[i - 1].close > Math.max(...aapl.slice(i - 11, i - 1).map(day => day.high)), trade.entryDate);
    assert.equal(trade.entryPrice, aapl[i].open);
  }
  assert.equal(result.dates.length, aapl.length - 15);
});
