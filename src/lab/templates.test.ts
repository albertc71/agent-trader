// Intent: the brief's declarative strategy templates and the no-look-ahead gate. A template is JSON
// naming a kind, its settings and a grid; a bad one is refused with every problem named. Every kind's
// signal at a bar is the same whether or not later bars exist. The fixture is eToro Demo's finished
// AAPL and VOD.L daily bars, 11 Sep to 3 Dec 2026.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { combinations, neighbours, parseTemplate, signals, TEMPLATE_KINDS } from './templates.ts';
import type { Params, TemplateKind } from './templates.ts';
import { lookAheadFailures } from './gates.ts';
import type { Candle } from '../broker/adapter.ts';
import type { DailyBar } from './data.ts';

const raw = JSON.parse(readFileSync(new URL('../fixtures/etoro-candles.json', import.meta.url), 'utf8')) as
  { cases: Record<'AAPL' | 'VOD.L', { now: string; daily: Candle[] }> };
const barsOf = (symbol: 'AAPL' | 'VOD.L'): DailyBar[] => raw.cases[symbol].daily.filter(bar => bar.fromDate.slice(0, 10) < raw.cases[symbol].now.slice(0, 10))
  .sort((a, b) => a.fromDate.localeCompare(b.fromDate))
  .map(bar => ({ date: bar.fromDate.slice(0, 10), open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: bar.volume ?? 0 }));

const COMMON = { atrPeriod: 14, stopAtr: 2, targetAtr: 3, maxHoldBars: 10, cooldownLosses: 2, cooldownBars: 5 };
// Short periods so every kind signals within the fixture's 60 bars.
const SETTINGS: Record<TemplateKind, Params> = {
  breakout: { ...COMMON, lookback: 5, trendPeriod: 10 },
  pullback: { ...COMMON, trendPeriod: 10, rsiPeriod: 3, rsiBelow: 45, exitRsiAbove: 60 },
  'gap-hold': { ...COMMON, gapAtr: 0.1 },
  regime: { ...COMMON, trendPeriod: 10, adxPeriod: 5, adxEnter: 25, adxExit: 20, lookback: 5, rsiPeriod: 5, rsiBelow: 45 },
};

test('Spec lab templates: a template with a grid gives every combination, last setting fastest', () => {
  const template = parseTemplate({ id: 'aapl-breakout', kind: 'breakout', description: 'New highs keep going', params: SETTINGS.breakout, grid: { lookback: [5, 10, 20], stopAtr: [1.5, 2] } });
  assert.deepEqual(combinations(template).map(c => [c.lookback, c.stopAtr]), [[5, 1.5], [5, 2], [10, 1.5], [10, 2], [20, 1.5], [20, 2]]);
  assert.deepEqual(neighbours(template, { ...SETTINGS.breakout, lookback: 10, stopAtr: 1.5 }).map(c => [c.lookback, c.stopAtr]), [[5, 1.5], [20, 1.5], [10, 2]]);
});

test('Spec lab templates: a bad template is refused with every problem named', () => {
  const { lookback: _, ...missing } = SETTINGS.breakout;
  assert.throws(() => parseTemplate({ id: 'X', kind: 'breakout', description: '', params: { ...missing, stopAtr: 0, extra: 1 }, grid: { lookback: [20, 10] }, code: 'x' }), (error: Error) => {
    for (const part of ['unknown field code', 'id must be', 'description must', 'params stopAtr must be a number from 0.25 to 10', 'params names extra', 'params is missing lookback', 'grid lookback must list distinct values in rising order']) {
      assert.ok(error.message.includes(part), `${part} not in ${error.message}`);
    }
    return true;
  });
});

test('Spec lab templates: a regime without hysteresis and a grid over 64 combinations are refused', () => {
  assert.throws(() => parseTemplate({ id: 'regime-a', kind: 'regime', description: 'Trend or dip', params: SETTINGS.regime, grid: { adxExit: [20, 25] } }), /adxExit must be below adxEnter/);
  assert.throws(() => parseTemplate({ id: 'big', kind: 'breakout', description: 'Too wide', params: SETTINGS.breakout, grid: { lookback: [2, 3, 4, 5, 6], stopAtr: [1, 2, 3, 4], targetAtr: [1, 2, 3, 4] } }), /80 combinations, more than 64/);
});

test('Formal lab look-ahead: every kind\'s signals at every bar of the real fixture are unchanged when the later bars are removed (bounded check)', () => {
  for (const kind of TEMPLATE_KINDS) {
    let entries = 0;
    for (const symbol of ['AAPL', 'VOD.L'] as const) {
      const bars = barsOf(symbol);
      const full = signals(kind, SETTINGS[kind], bars);
      entries += full.entry.filter(Boolean).length;
      for (let cut = 0; cut < bars.length; cut++) {
        const part = signals(kind, SETTINGS[kind], bars.slice(0, cut + 1));
        assert.deepEqual([part.entry[cut], part.exit[cut], part.atr[cut]], [full.entry[cut], full.exit[cut], full.atr[cut]], `${kind} ${symbol} ${bars[cut].date}`);
      }
    }
    assert.ok(entries > 0, `${kind} never signals on the fixture, so the check would prove nothing`);
  }
});

test('Spec lab look-ahead gate: the gate finds no change on the real fixture', () => {
  const securities = (['AAPL', 'VOD.L'] as const).map(symbol => {
    const bars = barsOf(symbol);
    return { symbol, market: symbol === 'AAPL' ? 'us' : 'uk', firstDate: bars[0].date, lastDate: bars.at(-1)!.date, delisted: false, bars };
  });
  for (const kind of TEMPLATE_KINDS) {
    const template = { id: kind, kind, description: kind, params: SETTINGS[kind], grid: {} };
    assert.deepEqual(lookAheadFailures(securities, template, SETTINGS[kind]), []);
  }
});
