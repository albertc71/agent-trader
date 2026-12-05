// Intent: the approved market data part - code works out prior-day high and low, the 20- and 50-day
// averages, day move, volume against its 20-day average and ATR from eToro candles. Bars and the quote
// are eToro Demo's answers for AAPL (1001) read on 5 Dec 2026: daily bars for 30 Nov to 4 Dec.
import test from 'node:test';
import assert from 'node:assert/strict';
import { computeIndicators } from './indicators.ts';
import type { Candle } from '../broker/etoro.ts';

const AAPL_DAILY: Candle[] = [
  { fromDate: '2026-12-04T00:00:00Z', open: 236.52, high: 239.66, low: 236.16, close: 239.02, volume: 4797239 },
  { fromDate: '2026-12-03T00:00:00Z', open: 239.22, high: 237.80, low: 231.93, close: 236.40, volume: 4797239 },
  { fromDate: '2026-12-02T00:00:00Z', open: 239.78, high: 241.81, low: 238.52, close: 239.47, volume: 56799019 },
  { fromDate: '2026-12-01T00:00:00Z', open: 241.38, high: 242.16, low: 237.82, close: 239.78, volume: 56799019 },
  { fromDate: '2026-11-30T00:00:00Z', open: 244.89, high: 245.63, low: 240.39, close: 241.38, volume: 56799019 },
];

test('Spec indicators: during Friday\'s session, the prior day is Thursday and the day move runs from its close', () => {
  const friday = computeIndicators({ daily: AAPL_DAILY, fiveMinute: [], price: 239.035, now: new Date('2026-12-04T20:00:00Z') });
  assert.equal(friday.priorHigh, 237.80);
  assert.equal(friday.priorLow, 231.93);
  assert.equal(friday.priorClose, 236.40);
  // (239.035 - 236.40) / 236.40 = -0.2092 %
  assert.ok(Math.abs(friday.dayMovePct! - -0.2092) < 1e-4, String(friday.dayMovePct));
  assert.equal(friday.sessionToday, true);
  assert.equal(friday.sessionOpen, 236.52);
  assert.equal(friday.sessionLow, 236.16);
  assert.equal(friday.sessionHigh, 239.66);
  assert.equal(friday.volumeToday, 4797239);
  assert.equal(friday.completedDays, 4);
});

test('Spec indicators: on Saturday no session is in progress and Friday is the prior day', () => {
  const saturday = computeIndicators({ daily: AAPL_DAILY, fiveMinute: [], price: 239.035, now: new Date('2026-12-05T10:00:00Z') });
  assert.equal(saturday.sessionToday, false);
  assert.equal(saturday.priorHigh, 239.66);
  assert.equal(saturday.priorLow, 236.16);
  assert.equal(saturday.priorClose, 239.02);
  assert.equal(saturday.sessionOpen, null);
  assert.equal(saturday.completedDays, 5);
});

test('Spec indicators: five days of history give no 20- or 50-day average, ATR or volume ratio rather than a guess', () => {
  const thin = computeIndicators({ daily: AAPL_DAILY, fiveMinute: [], price: 239.035, now: new Date('2026-12-04T20:00:00Z') });
  assert.deepEqual([thin.average20, thin.average50, thin.atr14, thin.averageVolume20, thin.volumeRatio, thin.dayMoveAtr, thin.gapAtr], [null, null, null, null, null, null, null]);
});
