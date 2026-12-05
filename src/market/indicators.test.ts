// Intent: the approved market data part - code works out prior-day high and low, the 20- and 50-day
// averages, day move, volume against its 20-day average and ATR from eToro candles. The fixture is
// eToro Demo's daily and 5-minute bars for AAPL and VOD.L read on 5 Dec 2026, cut to the bars that
// had started by each case's moment. Expected figures were worked out from those bars with fixed
// December session windows in UTC (New York 14:30-21:00, London 08:00-16:30), not by this code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { computeIndicators } from './indicators.ts';
import type { Candle } from '../broker/etoro.ts';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/etoro-candles.json', import.meta.url), 'utf8')) as
  { cases: Record<'AAPL' | 'VOD.L', { now: string; daily: Candle[]; fiveMinute: Candle[] }> };
const close = (actual: number | null, expected: number, places = 4) =>
  assert.ok(actual !== null && Math.abs(actual - expected) < 10 ** -places, `${actual} is not ${expected}`);

test('Spec indicators: AAPL at noon New York on Friday - prior day, averages, ATR, day move and gap', () => {
  const { now, daily, fiveMinute } = fixture.cases.AAPL;
  const aapl = computeIndicators({ market: 'US', daily, fiveMinute, price: null, now: new Date(now) });
  assert.deepEqual([aapl.priorHigh, aapl.priorLow, aapl.priorClose], [237.80, 231.93, 236.40]);
  close(aapl.average20, 241.0285);
  close(aapl.average50, 239.0948);
  close(aapl.atr14, 7.473571);
  assert.equal(aapl.completedDays, 60);
  // The price falls back to the newest regular-session bar's close, 239.40.
  assert.equal(aapl.price, 239.40);
  close(aapl.dayMovePct, 0.464566);
  close(aapl.dayMoveAtr, 0.215428);
  // The regular session opened at 237.13, 0.41 ATR above Thursday's close.
  assert.equal(aapl.sessionOpen, 237.13);
  close(aapl.gapAtr, 0.412120);
  assert.deepEqual([aapl.sessionLow, aapl.sessionHigh, aapl.minutesSinceOpen], [236.62, 239.66, 150]);
});

test('Spec indicators: AAPL volume counts the regular session only and compares it with earlier sessions at the same time of day', () => {
  const { now, daily, fiveMinute } = fixture.cases.AAPL;
  const aapl = computeIndicators({ market: 'US', daily, fiveMinute, price: null, now: new Date(now) });
  // eToro's AAPL bars run from the evening before; only the 30 bars from 09:30 count.
  assert.equal(aapl.volumeToday, 16440826);
  assert.equal(aapl.volumeDays, 3);
  close(aapl.averageVolume20, 54006023.666667, 3);
  // 6,658,020 against an average of 7,336,894 by 11:55 on 1 to 3 Dec.
  close(aapl.volumeRatio, 0.907471);
});

test('Spec indicators: VOD.L at noon London - figures in London hours, volume from eight whole earlier sessions', () => {
  const { now, daily, fiveMinute } = fixture.cases['VOD.L'];
  const vod = computeIndicators({ market: 'UK', daily, fiveMinute, price: null, now: new Date(now) });
  assert.deepEqual([vod.priorHigh, vod.priorLow, vod.priorClose, vod.price], [70.1, 68.65, 68.95, 67.75]);
  close(vod.average20, 70.6325);
  close(vod.average50, 71.139);
  close(vod.atr14, 2.760714);
  close(vod.dayMovePct, 0.427757);
  close(vod.gapAtr, 0.452781);
  assert.deepEqual([vod.sessionOpen, vod.sessionLow, vod.sessionHigh, vod.minutesSinceOpen, vod.volumeToday, vod.volumeDays], [68.80, 67.55, 68.85, 240, 10652773, 8]);
  // The oldest read session, 23 Nov, starts at 09:40, so it is left out of the usual volume.
  close(vod.volumeRatio, 0.668441);
});

test('Spec indicators: fewer than three earlier sessions of 5-minute bars leave volume unknown rather than a guess', () => {
  const { now, daily, fiveMinute } = fixture.cases.AAPL;
  const thin = computeIndicators({ market: 'US', daily, fiveMinute: fiveMinute.filter(bar => bar.fromDate >= '2026-12-02T12:00:00Z'), price: null, now: new Date(now) });
  assert.equal(thin.volumeDays, 2);
  assert.deepEqual([thin.volumeRatio, thin.averageVolume20], [null, null]);
  assert.equal(thin.volumeToday, 16440826);
});

test('Spec indicators: five days of daily history give no 20- or 50-day average or ATR', () => {
  const { now, daily, fiveMinute } = fixture.cases.AAPL;
  const thin = computeIndicators({ market: 'US', daily: daily.slice(-5), fiveMinute, price: null, now: new Date(now) });
  assert.deepEqual([thin.average20, thin.average50, thin.atr14, thin.dayMoveAtr, thin.gapAtr], [null, null, null, null, null]);
  assert.equal(thin.priorClose, 236.40);
});

// eToro's daily AAPL bar for Friday 4 Dec as read on Saturday.
const friday: Candle = { fromDate: '2026-12-04T00:00:00Z', open: 236.52, high: 239.66, low: 236.16, close: 239.02, volume: 4797239 };

test('Spec indicators: a daily bar dated today is the session in progress, so Thursday stays the prior day', () => {
  const during = computeIndicators({ market: 'US', daily: [...fixture.cases.AAPL.daily, friday], fiveMinute: [], price: 239.035, now: new Date('2026-12-04T20:00:00Z') });
  assert.deepEqual([during.priorHigh, during.priorLow, during.priorClose, during.sessionToday, during.sessionOpen, during.completedDays], [237.80, 231.93, 236.40, true, 236.52, 60]);
});

test('Spec indicators: on Saturday no session is in progress and Friday is the prior day', () => {
  const saturday = computeIndicators({ market: 'US', daily: [...fixture.cases.AAPL.daily, friday], fiveMinute: [], price: 239.035, now: new Date('2026-12-05T15:00:00Z') });
  assert.equal(saturday.sessionToday, false);
  assert.deepEqual([saturday.priorHigh, saturday.priorLow, saturday.priorClose, saturday.sessionOpen, saturday.minutesSinceOpen], [239.66, 236.16, 239.02, null, null]);
});

test('Spec indicators: bars given newest first, as eToro returns them, give the same figures', () => {
  for (const [symbol, market] of [['AAPL', 'US'], ['VOD.L', 'UK']] as const) {
    const { now, daily, fiveMinute } = fixture.cases[symbol];
    const oldestFirst = computeIndicators({ market, daily, fiveMinute, price: null, now: new Date(now) });
    const newestFirst = computeIndicators({ market, daily: [...daily].reverse(), fiveMinute: [...fiveMinute].reverse(), price: null, now: new Date(now) });
    assert.deepEqual(newestFirst, oldestFirst, symbol);
  }
});
