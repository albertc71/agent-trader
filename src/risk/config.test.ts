// Intent: the approved risk engine spec - its defaults sit in one config file the dashboard shows,
// and a missing or invalid file never runs the engine without limits.
import test from 'node:test';
import assert from 'node:assert/strict';
import { describeRiskConfig, loadRiskConfig, parseRiskConfig } from './config.ts';

test('Spec defaults: config/risk.json holds the approved limits', () => {
  assert.deepEqual(loadRiskConfig(), {
    quoteMaxAgeSeconds: 60, buyRatings: ['Buy', 'Overweight'], entryMatchMin: 0.8, invalidatedMax: 0.3,
    newsBlockScore: 0.7, newsBlockMinutes: 30, escalateScore: 0.7, maxEscalationsPerDay: 4,
    perStockPct: 5, grossPct: 50, maxPositions: 8, dayLossPausePct: 2, drawdownHalvePct: 5, drawdownHaltPct: 10,
    leverage: 1, limitBandPct: 10, stopLossPct: 2, takeProfitPct: 4, maxOrdersPerDay: 20, aiDailySpendCapUsd: 3,
  });
});

test('Spec dashboard view: every setting in the file is listed once with its gate', () => {
  const config = loadRiskConfig();
  const rows = describeRiskConfig(config);
  assert.deepEqual(rows.map(row => row.name).sort(), Object.keys(config).sort());
  assert.deepEqual(rows.find(row => row.name === 'perStockPct'), { name: 'perStockPct', label: 'Largest buy per stock', value: '5', unit: '% of equity', gate: '6 size caps' });
  assert.deepEqual(rows.find(row => row.name === 'buyRatings'), { name: 'buyRatings', label: 'Plan ratings that allow a buy', value: 'Buy, Overweight', unit: '', gate: '4 plan permits' });
});

test('Spec refusal: a config that is incomplete, out of range or allows a short-side rating is refused', () => {
  const valid = { ...loadRiskConfig() } as Record<string, unknown>;
  const { grossPct: _gross, ...missing } = valid;
  assert.throws(() => parseRiskConfig(missing), /grossPct/);
  assert.throws(() => parseRiskConfig({ ...valid, leverage: 2 }), /leverage/);
  assert.throws(() => parseRiskConfig({ ...valid, limitBandPct: 11 }), /limitBandPct/);
  assert.throws(() => parseRiskConfig({ ...valid, perStockPct: '5' }), /perStockPct/);
  assert.throws(() => parseRiskConfig({ ...valid, buyRatings: ['Buy', 'Sell'] }), /buyRatings/);
  assert.throws(() => parseRiskConfig({ ...valid, drawdownHalvePct: 10 }), /drawdownHalvePct/);
  assert.throws(() => parseRiskConfig({ ...valid, maxPostions: 9 }), /Unknown risk setting maxPostions/);
  assert.throws(() => parseRiskConfig(null), /object/);
});
