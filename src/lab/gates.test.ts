// Intent: the brief's 7-gate and bar-permutation validation. Walk-forward re-chooses the setting on
// the trailing window only and trades the step after it; a bar permutation keeps the bars before
// the test window, the start and end prices and every move, and changes only their order, the same
// way for the same seed; a validation reports every gate with its value, fails a strategy on any one
// gate, and counts its own combinations into the deflated Sharpe's N. Bars are the generated finished
// AAPL and VOD.L days, 11 Sep to 3 Dec 2026.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DEFAULT_OPTIONS, validate, walkForward } from './gates.ts';
import { generator, permuteBars } from './permute.ts';
import { parseTemplate } from './templates.ts';
import { ETORO_COSTS } from '../broker/adapters/etoro/venue.ts';
import { UnknownCostError } from './backtest.ts';
import type { Candle } from '../broker/adapter.ts';
import type { DailyBar } from './data.ts';

const raw = JSON.parse(readFileSync(new URL('../fixtures/generated-candles.json', import.meta.url), 'utf8')) as
  { cases: Record<'AAPL' | 'VOD.L', { now: string; daily: Candle[] }> };
const barsOf = (symbol: 'AAPL' | 'VOD.L'): DailyBar[] => raw.cases[symbol].daily.filter(bar => bar.fromDate.slice(0, 10) < raw.cases[symbol].now.slice(0, 10))
  .sort((a, b) => a.fromDate.localeCompare(b.fromDate))
  .map(bar => ({ date: bar.fromDate.slice(0, 10), open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: bar.volume ?? 0 }));
const securities = (['AAPL', 'VOD.L'] as const).map(symbol => {
  const bars = barsOf(symbol);
  return { symbol, market: symbol === 'AAPL' ? 'us' : 'uk', firstDate: bars[0].date, lastDate: bars.at(-1)!.date, delisted: false, bars };
});

test('Spec lab walk-forward: each step trades the setting with the best Sharpe over the window before it', () => {
  const dates = ['d1', 'd2', 'd3', 'd4', 'd5', 'd6'];
  const a = [0.01, 0.01, 0.02, 0.01, 0.03, 0.01];
  const b = [-0.01, 0.005, 0.01, 0.03, -0.01, 0.0];
  // Step at d3: a's flat window has no Sharpe, b's has one, so b trades d3-d4. Step at d5: a's
  // d3-d4 Sharpe (mean 0.015, sd 0.0071) beats b's (0.02, 0.0141), so a trades d5-d6.
  assert.deepEqual(walkForward(dates, [a, b], 2, 2), [0.01, 0.03, 0.03, 0.01]);
});

test('Spec lab permutation: bars up to the kept one stay, prices start and end the same, and only the order of moves changes', () => {
  const bars = barsOf('AAPL');
  const permuted = permuteBars(bars, 20, bars.length - 1, generator('agent-trader-lab:is:0:AAPL'));
  assert.deepEqual(permuted.slice(0, 21), bars.slice(0, 21));
  assert.deepEqual(permuted.map(bar => bar.date), bars.map(bar => bar.date));
  assert.ok(Math.abs(permuted.at(-1)!.close - bars.at(-1)!.close) < 1e-9);
  const moves = (list: DailyBar[]) => list.slice(21).map((bar, i) => Math.log(bar.open / list[20 + i].close)).sort((x, y) => x - y);
  const shapes = (list: DailyBar[]) => list.slice(21).map(bar => Math.log(bar.close / bar.open)).sort((x, y) => x - y);
  moves(permuted).forEach((gap, i) => assert.ok(Math.abs(gap - moves(bars)[i]) < 1e-12));
  shapes(permuted).forEach((body, i) => assert.ok(Math.abs(body - shapes(bars)[i]) < 1e-12));
  assert.notDeepEqual(permuted.slice(21).map(bar => bar.close), bars.slice(21).map(bar => bar.close));
  assert.deepEqual(permuteBars(bars, 20, bars.length - 1, generator('agent-trader-lab:is:0:AAPL')), permuted);
  for (const bar of permuted) assert.ok(bar.low <= Math.min(bar.open, bar.close) && bar.high >= Math.max(bar.open, bar.close));
});

const template = parseTemplate({ id: 'fixture-breakout', kind: 'breakout', description: 'Closes above the recent high keep going',
  params: { atrPeriod: 14, stopAtr: 1, targetAtr: 1.5, maxHoldBars: 3, cooldownLosses: 0, cooldownBars: 0, lookback: 5, trendPeriod: 0 }, grid: { lookback: [5, 10], stopAtr: [1, 2] } });
const options = { ...DEFAULT_OPTIONS, assumedCosts: { us: { spreadBps: 3 }, uk: { spreadBps: 12, fxSpreadBps: 25 } }, seed: 'fixture', inSamplePermutations: 4, walkForwardPermutations: 3, trainBars: 20, stepBars: 5 };

test('Spec lab validation: a 60-day fixture reports all ten checks with values and is rejected', () => {
  const result = validate(securities, template, ETORO_COSTS, options, { count: 12, dailySharpes: [0.05, -0.02, 0.01] });
  assert.deepEqual(result.gates.map(gate => gate.id), ['no-look-ahead', 'sample-size', 'costs', 'unseen-data', 'walk-forward', 'significance', 'selection-bias', 'plateau', 'in-sample-permutation', 'walk-forward-permutation']);
  assert.equal(result.combinations, 4);
  assert.equal(result.pass, false);
  // A few trades in 60 days is far under 100; and a permutation count under the minimum fails its gate.
  assert.ok(result.failed.includes('sample-size') && result.failed.includes('in-sample-permutation') && result.failed.includes('walk-forward-permutation'));
  assert.equal(result.gates.find(gate => gate.id === 'no-look-ahead')!.pass, true);
  assert.match(result.gates.find(gate => gate.id === 'selection-bias')!.rule, /over 16 trials/);
  assert.equal(result.returns.length, result.dates.length);
  assert.deepEqual(validate(securities, template, ETORO_COSTS, options, { count: 12, dailySharpes: [0.05, -0.02, 0.01] }).gates, result.gates);
});

test('Spec lab validation: a run below 2x costs fails the costs gate even when it made money', () => {
  // The shipped gap-hold template grows on these bars at 1x the assumed costs, so only the stress rule fails it.
  const gapHold = parseTemplate(JSON.parse(readFileSync(new URL('../../templates/gap-hold.json', import.meta.url), 'utf8')));
  const costs = (stress: number) => validate(securities, gapHold, ETORO_COSTS, { ...options, stress }, { count: 0, dailySharpes: [] }).gates.find(gate => gate.id === 'costs')!;
  const once = costs(1);
  assert.ok((once.value as number) > 0, `grew ${once.value}`);
  assert.equal(once.pass, false);
  assert.match(once.detail!, /run at x1; the gate needs at least x2/);
  assert.equal(costs(2).detail, undefined);
});

test('Spec lab validation: an unmeasured eToro spread stops the run instead of costing nothing', () => {
  assert.throws(() => validate(securities, template, ETORO_COSTS, { ...options, assumedCosts: {} }, { count: 0, dailySharpes: [] }), UnknownCostError);
});
