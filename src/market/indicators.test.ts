// Intent: the approved market data part - code works out prior-day high and low, the 20- and 50-day
// averages, day move, volume against its 20-day average and ATR from eToro candles. The fixture is
// the generated daily and 5-minute bars for AAPL and VOD.L in eToro's candle shape, cut to the bars
// that had started by each case's moment. Expected figures were worked out from those bars with fixed
// December session windows in UTC (New York 14:30-21:00, London 08:00-16:30), not by this code; the
// ATR is Wilder's over every finished bar, as TA-Lib's ATR, which pins the lab's formula on the live path.
// The generated AAPL daily bars include one dated Thanksgiving, 26 Nov 2026, as eToro Demo's daily bars
// read on 5 Dec 2026 did, though NYSE did not open that day: the AAPL daily figures leave it out.
// Each 5-minute bar is taken as asked for and read the moment it ended, or at the case's moment while it was still
// forming, as the poller reads them every 5 minutes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { computeIndicators } from './indicators.ts';
import type { Candle } from '../broker/adapter.ts';
import type { StoredCandle } from './store.ts';

const readBy = (bars: readonly Candle[], moment: string): StoredCandle[] => bars.map(bar => {
  const read = new Date(Math.min(Date.parse(bar.fromDate) + 300_000, Date.parse(moment))).toISOString();
  return { ...bar, fetchedAt: read, askedAt: read };
});
const raw = JSON.parse(readFileSync(new URL('../fixtures/generated-candles.json', import.meta.url), 'utf8')) as
  { cases: Record<'AAPL' | 'VOD.L', { now: string; daily: Candle[]; fiveMinute: Candle[] }> };
const fixture = { cases: Object.fromEntries(Object.entries(raw.cases).map(([symbol, item]) => [symbol, { ...item, fiveMinute: readBy(item.fiveMinute, item.now) }])) as
  Record<'AAPL' | 'VOD.L', { now: string; daily: Candle[]; fiveMinute: StoredCandle[] }> };
const close = (actual: number | null, expected: number, places = 4) =>
  assert.ok(actual !== null && Math.abs(actual - expected) < 10 ** -places, `${actual} is not ${expected}`);

test('Spec indicators: AAPL at noon New York on Friday - prior day, averages, ATR, day move and gap', () => {
  const { now, daily, fiveMinute } = fixture.cases.AAPL;
  const aapl = computeIndicators({ market: 'US', daily, fiveMinute, quote: null, now: new Date(now) });
  assert.deepEqual([aapl.priorHigh, aapl.priorLow, aapl.priorClose], [237.8, 231.93, 236.4]);
  // The 59 finished sessions from 11 Sep to 3 Dec, without the bar dated Thanksgiving.
  close(aapl.average20, 242.0355);
  close(aapl.average50, 238.6658);
  close(aapl.atr14, 6.05043);
  assert.equal(aapl.completedDays, 59);
  // The price falls back to the newest regular-session bar's close, 239.40.
  assert.equal(aapl.price, 239.4);
  close(aapl.dayMovePct, 1.269036);
  close(aapl.dayMoveAtr, 0.495833);
  // The regular session opened at 237.13, 0.12 ATR above Thursday's close.
  assert.equal(aapl.sessionOpen, 237.13);
  close(aapl.gapAtr, 0.120653);
  assert.deepEqual([aapl.sessionLow, aapl.sessionHigh, aapl.minutesSinceOpen], [236.62, 239.66, 150]);
});

test('Spec indicators: AAPL volume counts the regular session only and compares it with earlier sessions at the same time of day', () => {
  const { now, daily, fiveMinute } = fixture.cases.AAPL;
  const aapl = computeIndicators({ market: 'US', daily, fiveMinute, quote: null, now: new Date(now) });
  // The AAPL bars run from the evening before, as eToro's do; only the 30 bars from 09:30 count.
  assert.equal(aapl.volumeToday, 16440826);
  assert.equal(aapl.volumeDays, 3);
  close(aapl.averageVolume20, 54006023.666667, 3);
  // 16,440,826 against an average of 22,007,528 by 11:55 on 1 to 3 Dec.
  close(aapl.volumeRatio, 0.747055);
});

test('Spec indicators: VOD.L at noon London - figures in London hours, volume from eight whole earlier sessions', () => {
  const { now, daily, fiveMinute } = fixture.cases['VOD.L'];
  const vod = computeIndicators({ market: 'UK', daily, fiveMinute, quote: null, now: new Date(now) });
  assert.deepEqual([vod.priorHigh, vod.priorLow, vod.priorClose, vod.price], [70.1, 68.65, 68.95, 67.75]);
  close(vod.average20, 70.6325);
  close(vod.average50, 71.139);
  close(vod.atr14, 1.489632);
  close(vod.dayMovePct, -1.740392);
  close(vod.gapAtr, -0.100696);
  assert.deepEqual([vod.sessionOpen, vod.sessionLow, vod.sessionHigh, vod.minutesSinceOpen, vod.volumeToday, vod.volumeDays], [68.8, 67.55, 68.85, 240, 10652773, 8]);
  // The oldest read session, 23 Nov, starts at 09:40, so it is left out of the usual volume.
  close(vod.volumeRatio, 1.131139);
});

test('Spec indicators: fewer than three earlier sessions of 5-minute bars leave volume unknown rather than a guess', () => {
  const { now, daily, fiveMinute } = fixture.cases.AAPL;
  const thin = computeIndicators({ market: 'US', daily, fiveMinute: fiveMinute.filter(bar => bar.fromDate >= '2026-12-02T12:00:00Z'), quote: null, now: new Date(now) });
  assert.equal(thin.volumeDays, 2);
  assert.deepEqual([thin.volumeRatio, thin.averageVolume20], [null, null]);
  assert.equal(thin.volumeToday, 16440826);
});

test('Spec indicators: five days of daily history give no 20- or 50-day average or ATR', () => {
  const { now, daily, fiveMinute } = fixture.cases.AAPL;
  const thin = computeIndicators({ market: 'US', daily: daily.slice(-5), fiveMinute, quote: null, now: new Date(now) });
  assert.deepEqual([thin.average20, thin.average50, thin.atr14, thin.dayMoveAtr, thin.gapAtr], [null, null, null, null, null]);
  assert.equal(thin.priorClose, 236.4);
});

// A daily AAPL bar for Friday 4 Dec as eToro gives one when read on Saturday, made up to follow the
// fixture's bars: its open is an extended-hours trade, not the regular session's 237.13.
const friday: Candle = { fromDate: '2026-12-04T00:00:00Z', open: 236.52, high: 240.15, low: 236.16, close: 239.02, volume: 52310000 };

test('Spec indicators: a daily bar dated today is the session in progress, so Thursday stays the prior day', () => {
  const during = computeIndicators({ market: 'US', daily: [...fixture.cases.AAPL.daily, friday], fiveMinute: [], quote: { price: 239.035, at: '2026-12-04T19:59:54Z', traded: true }, now: new Date('2026-12-04T20:00:00Z') });
  assert.deepEqual([during.priorHigh, during.priorLow, during.priorClose, during.sessionToday, during.completedDays], [237.8, 231.93, 236.4, true, 59]);
});

// The daily bar's open (236.52) can be an extended-hours trade, so with no regular-session 5-minute bars
// the open and the gap are unknown.
test('Spec indicators: with only the daily bar for today the session open and the gap are unknown', () => {
  const during = computeIndicators({ market: 'US', daily: [...fixture.cases.AAPL.daily, friday], fiveMinute: [], quote: { price: 239.035, at: '2026-12-04T19:59:54Z', traded: true }, now: new Date('2026-12-04T20:00:00Z') });
  assert.deepEqual([during.sessionOpen, during.gapAtr], [null, null]);
});

test('Spec indicators: on Saturday no session is in progress and Friday is the prior day', () => {
  const saturday = computeIndicators({ market: 'US', daily: [...fixture.cases.AAPL.daily, friday], fiveMinute: [], quote: { price: 239.035, at: '2026-12-04T20:59:54Z', traded: true }, now: new Date('2026-12-05T15:00:00Z') });
  assert.equal(saturday.sessionToday, false);
  assert.deepEqual([saturday.priorHigh, saturday.priorLow, saturday.priorClose, saturday.sessionOpen, saturday.minutesSinceOpen], [240.15, 236.16, 239.02, null, null]);
});

// Intent: if eToro serves a US daily bar dated an NYSE holiday or a weekend, the indicators treat no
// session as in progress that day and leave that bar out of the prior day, the daily averages and the ATR.
// The fixture's AAPL bar dated Thanksgiving, 26 Nov 2026, is such a bar; Wednesday 25 Nov's bar is 233.50
// high, 229.92 low and 233.24 close. Averages and the ATR for the Friday after were worked out from the 54
// bars of 11 Sep to 25 Nov, by Wilder's smoothing as TA-Lib seeds it, not by this code.
const untilDay = (date: string) => fixture.cases.AAPL.daily.filter(bar => bar.fromDate.slice(0, 10) <= date);

test('Spec indicators: on Thanksgiving a daily bar dated that day is no session in progress, and Wednesday stays the prior day', () => {
  // Noon New York on Thursday 26 Nov 2026, with no quote and no 5-minute bars.
  const thanksgiving = computeIndicators({ market: 'US', daily: untilDay('2026-11-26'), fiveMinute: [], quote: null, now: new Date('2026-11-26T17:00:00Z') });
  assert.deepEqual([thanksgiving.sessionToday, thanksgiving.price, thanksgiving.sessionHigh, thanksgiving.sessionLow, thanksgiving.dayMovePct],
    [false, null, null, null, null]);
  assert.deepEqual([thanksgiving.priorHigh, thanksgiving.priorLow, thanksgiving.priorClose, thanksgiving.completedDays], [233.5, 229.92, 233.24, 54]);
});

test('Spec indicators: the day after Thanksgiving the bar dated the holiday is not the prior day and is left out of the averages and the ATR', () => {
  // Noon New York on Friday 27 Nov 2026, whose daily bar is the session in progress.
  const dayAfter = computeIndicators({ market: 'US', daily: untilDay('2026-11-27'), fiveMinute: [], quote: null, now: new Date('2026-11-27T17:00:00Z') });
  assert.deepEqual([dayAfter.sessionToday, dayAfter.price, dayAfter.priorHigh, dayAfter.priorLow, dayAfter.priorClose, dayAfter.completedDays],
    [true, 240.23, 233.5, 229.92, 233.24, 54]);
  close(dayAfter.average20, 247.9115);
  close(dayAfter.average50, 236.3816);
  close(dayAfter.atr14, 5.931061);
});

// A made-up AAPL daily bar dated Saturday 5 Dec 2026, after the Friday bar above, as eToro could serve one.
const saturdayBar: Candle = { fromDate: '2026-12-05T00:00:00Z', open: 239.1, high: 239.4, low: 238.8, close: 239.05, volume: 1250000 };

test('Spec indicators: a daily bar dated a Saturday is no session in progress, and Friday stays the prior day into Monday', () => {
  const daily = [...fixture.cases.AAPL.daily, friday, saturdayBar];
  const saturday = computeIndicators({ market: 'US', daily, fiveMinute: [], quote: null, now: new Date('2026-12-05T15:00:00Z') });
  // 59 sessions from 11 Sep to 3 Dec, without Thanksgiving, and Friday 4 Dec.
  assert.deepEqual([saturday.sessionToday, saturday.price, saturday.priorHigh, saturday.priorLow, saturday.priorClose, saturday.completedDays],
    [false, null, 240.15, 236.16, 239.02, 60]);
  // 10:00 New York on Monday 7 Dec, before Monday's daily bar is read.
  const monday = computeIndicators({ market: 'US', daily, fiveMinute: [], quote: null, now: new Date('2026-12-07T15:00:00Z') });
  assert.deepEqual([monday.priorHigh, monday.priorLow, monday.priorClose, monday.completedDays], [240.15, 236.16, 239.02, 60]);
});

test('Spec indicators: bars given newest first, as eToro returns them, give the same figures', () => {
  for (const [symbol, market] of [['AAPL', 'US'], ['VOD.L', 'UK']] as const) {
    const { now, daily, fiveMinute } = fixture.cases[symbol];
    const oldestFirst = computeIndicators({ market, daily, fiveMinute, quote: null, now: new Date(now) });
    const newestFirst = computeIndicators({ market, daily: [...daily].reverse(), fiveMinute: [...fiveMinute].reverse(), quote: null, now: new Date(now) });
    assert.deepEqual(newestFirst, oldestFirst, symbol);
  }
});

// The expected figures below were worked out from the fixture by the same fixed December UTC windows,
// with every 5-minute slot of an earlier session required, not by this code.
test('Spec indicators: volume compares like with like - an earlier session missing a bar is left out, and a gap today leaves volume unknown', () => {
  const { now, daily, fiveMinute } = fixture.cases['VOD.L'];
  const gapEarlier = computeIndicators({ market: 'UK', daily, fiveMinute: fiveMinute.filter(bar => bar.fromDate !== '2026-12-01T12:00:00.000Z'), quote: null, now: new Date(now) });
  assert.equal(gapEarlier.volumeDays, 7);
  close(gapEarlier.volumeRatio, 1.170591);
  const gapToday = computeIndicators({ market: 'UK', daily, fiveMinute: fiveMinute.filter(bar => bar.fromDate !== '2026-12-04T10:00:00.000Z'), quote: null, now: new Date(now) });
  assert.equal(gapToday.volumeRatio, null);
});

test('Spec indicators: a 5-minute bar still forming is left out of today\'s side of the volume comparison', () => {
  // At 11:58 New York the 11:55 bar is still forming, so 29 finished bars meet earlier sessions cut at 11:50.
  const { daily } = fixture.cases.AAPL;
  const fiveMinute = readBy(raw.cases.AAPL.fiveMinute, '2026-12-04T16:58:00Z');
  const aapl = computeIndicators({ market: 'US', daily, fiveMinute, quote: null, now: new Date('2026-12-04T16:58:00Z') });
  assert.equal(aapl.volumeDays, 3);
  close(aapl.volumeRatio, 0.745405);
});

test('Spec indicators: a quote counts as the price only when no older than the newest bar\'s close, and any in-session quote widens the session range', () => {
  const { now, daily, fiveMinute } = fixture.cases.AAPL;
  const at = (quote: { price: number; at: string }, moment = now) => computeIndicators({ market: 'US', daily, fiveMinute, quote: { ...quote, traded: true }, now: new Date(moment) });
  const older = at({ price: 250, at: '2026-12-04T14:00:00Z' });
  assert.deepEqual([older.price, older.sessionHigh], [239.4, 239.66]);
  // 11:57 New York falls inside the 11:55 bar, whose close was read at 12:00: the bar is the newer
  // price, but the quote was still a trade in the session.
  const midBar = at({ price: 241, at: '2026-12-04T16:57:00Z' });
  assert.deepEqual([midBar.price, midBar.sessionHigh], [239.4, 241]);
  const newer = at({ price: 241, at: '2026-12-04T17:00:20Z' }, '2026-12-04T17:00:30Z');
  assert.deepEqual([newer.price, newer.sessionHigh], [241, 241]);
  // A quote stamped after now is no price.
  const future = at({ price: 241, at: '2026-12-04T17:05:00Z' });
  assert.deepEqual([future.price, future.sessionHigh], [239.4, 239.66]);
  // 17:00 New York is after the close: the quote is the price but not a regular-session trade.
  const late = at({ price: 242, at: '2026-12-04T22:00:00Z' }, '2026-12-04T22:30:00Z');
  assert.deepEqual([late.price, late.sessionHigh], [242, 239.66]);
});

// AAPL opened at 237.13 on 4 Dec, above the prior close of 236.40, and no bar read traded back
// through it: the lowest, 236.62, is the 09:30 New York opening bar's. Without the 10:50 bar, a quote
// of 236.30 at 10:52 is the only evidence the gap filled, and a newer quote is the price.
test('Spec indicators: a quote in a slot whose bar is missing still counts in the session low, so a trade back through the prior close is seen', () => {
  const { now, daily, fiveMinute } = fixture.cases.AAPL;
  const without = fiveMinute.filter(bar => bar.fromDate !== '2026-12-04T15:50:00.000Z');
  const quote = { price: 239.3, at: '2026-12-04T17:00:00.000Z', traded: true };
  const filled = computeIndicators({ market: 'US', daily, fiveMinute: without, quote, observations: [{ price: 236.3, at: '2026-12-04T15:52:00.000Z', traded: true }, quote], now: new Date(now) });
  assert.deepEqual([filled.price, filled.sessionOpen, filled.priorClose, filled.sessionLow, filled.sessionComplete], [239.3, 237.13, 236.4, 236.3, false]);
  // Without that quote the lowest trade seen is the opening bar's 236.62, above the prior close.
  const unseen = computeIndicators({ market: 'US', daily, fiveMinute: without, quote, observations: [quote], now: new Date(now) });
  assert.equal(unseen.sessionLow, 236.62);
});

test('Spec indicators: every 5-minute slot that has ended is needed for today\'s volume, read after it ended', () => {
  const { now, daily } = fixture.cases['VOD.L'];
  const bars = raw.cases['VOD.L'].fiveMinute;
  // At noon London the 11:55 bar has just ended; without it the bars through 11:50 are not enough.
  const lastMissing = computeIndicators({ market: 'UK', daily, fiveMinute: readBy(bars.filter(bar => bar.fromDate !== '2026-12-04T11:55:00.000Z'), now), quote: null, now: new Date(now) });
  assert.deepEqual([lastMissing.volumeRatio, lastMissing.sessionComplete], [null, false]);
  // The 11:55 bar as read at 11:57, while still forming, is not its finished volume.
  const early = readBy(bars, now).map(bar => bar.fromDate === '2026-12-04T11:55:00.000Z' ? { ...bar, fetchedAt: '2026-12-04T11:57:00.000Z', askedAt: '2026-12-04T11:57:00.000Z' } : bar);
  const unfinished = computeIndicators({ market: 'UK', daily, fiveMinute: early, quote: null, now: new Date(now) });
  assert.deepEqual([unfinished.volumeRatio, unfinished.sessionComplete], [null, false]);
  assert.equal(computeIndicators({ market: 'UK', daily, fiveMinute: readBy(bars, now), quote: null, now: new Date(now) }).sessionComplete, true);
});

test('Spec indicators: without the opening bar the session open is unknown', () => {
  const { now, daily } = fixture.cases.AAPL;
  const fiveMinute = readBy(raw.cases.AAPL.fiveMinute.filter(bar => bar.fromDate !== '2026-12-04T14:30:00.000Z'), now);
  const aapl = computeIndicators({ market: 'US', daily, fiveMinute, quote: null, now: new Date(now) });
  assert.deepEqual([aapl.sessionOpen, aapl.gapAtr, aapl.sessionComplete], [null, null, false]);
});

// Intent: on an NYSE early-close day the indicators measure the regular session as 09:30 to 13:00 New
// York, so session high, low, completeness and volume leave out the extended-hours bars after the close;
// whether eToro serves bars on an NYSE holiday such as 25 Dec, which could be counted as a session, is
// unobserved. NYSE closes at 13:00 on Thursday 24 Dec 2026 and all day on Friday 25 Dec. Each of those
// days, and Monday 28 Dec, is the fixture's 3 Dec bars from 00:00 to 23:55 UTC copied onto that date, so
// 24 Dec has bars after the close as eToro's round-the-clock US bars would. Expected figures were worked
// out from the bars with fixed UTC windows, 14:30-18:00 for 24 Dec and 14:30-21:00 for 1 to 3 Dec, not by
// this code.
const copyOf3Dec = (date: string) => raw.cases.AAPL.fiveMinute.filter(bar => bar.fromDate.startsWith('2026-12-03'))
  .map(bar => ({ ...bar, fromDate: `${date}${bar.fromDate.slice(10)}` }));
const startedBy = (bars: readonly Candle[], moment: string) => bars.filter(bar => Date.parse(bar.fromDate) <= Date.parse(moment));
const untilDec4 = raw.cases.AAPL.fiveMinute.filter(bar => Date.parse(bar.fromDate) < Date.parse('2026-12-04T00:00:00Z'));

test('Spec indicators: on the early close of 24 Dec 2026 the session ends at 13:00 New York, and no bar or trade after it counts', () => {
  // 15:30 New York.
  const now = '2026-12-24T20:30:00Z';
  const bars = startedBy([...untilDec4, ...copyOf3Dec('2026-12-24')], now);
  // A trade quoted at 13:30 New York, above every bar of the session.
  const late = { price: 238.5, at: '2026-12-24T18:30:00Z', traded: true };
  const at = (fiveMinute: readonly Candle[]) => computeIndicators({ market: 'US', daily: fixture.cases.AAPL.daily, fiveMinute: readBy(fiveMinute, now), quote: null, observations: [late], now: new Date(now) });
  // The 42 bars from 09:30 to 12:55; the 31 from 13:00 to 15:30, the last still forming, reach 237.80 and add
  // 21,214,804.
  const aapl = at(bars);
  assert.deepEqual([aapl.sessionOpen, aapl.sessionHigh, aapl.sessionLow, aapl.volumeToday, aapl.minutesSinceOpen, aapl.sessionComplete], [233.24, 235.88, 231.93, 34369956, 210, true]);
  // 34,369,956 against an average of 29,335,644 by 12:55 on 1 to 3 Dec.
  close(aapl.volumeRatio, 1.171611);
  // With no bar after 13:00 stored, every slot of the session has still ended and been read.
  const untilClose = at(bars.filter(bar => Date.parse(bar.fromDate) < Date.parse('2026-12-24T18:00:00Z')));
  assert.deepEqual([untilClose.sessionComplete, untilClose.volumeToday, untilClose.minutesSinceOpen], [true, 34369956, 210]);
  close(untilClose.volumeRatio, 1.171611);
});

test('Spec indicators: an early close counts in the volume history as a whole session of 09:30 to 13:00, and 5-minute bars on an NYSE holiday make no session', () => {
  const { daily } = fixture.cases.AAPL;
  // Monday 28 Dec at 14:00 New York, with bars on Christmas Day as if eToro served them.
  const now = '2026-12-28T19:00:00Z';
  const bars = startedBy([...untilDec4, ...copyOf3Dec('2026-12-24'), ...copyOf3Dec('2026-12-25'), ...copyOf3Dec('2026-12-28')], now);
  const monday = computeIndicators({ market: 'US', daily, fiveMinute: readBy(bars, now), quote: null, now: new Date(now) });
  // 1, 2 and 3 Dec and 24 Dec: (45,448,037 + 55,519,843 + 61,050,191 + 34,369,956) / 4.
  assert.equal(monday.volumeDays, 4);
  close(monday.averageVolume20, 49097006.75, 2);
  // Today's 41,467,792 through the 13:55 bar against 1 to 3 Dec by 13:55 and all of 24 Dec's session,
  // 35,710,092.5 on average.
  close(monday.volumeRatio, 1.161235);
  // 11:00 New York on Christmas Day.
  const christmasNow = '2026-12-25T16:00:00Z';
  const christmas = computeIndicators({ market: 'US', daily, fiveMinute: readBy(startedBy(bars, christmasNow), christmasNow), quote: null, now: new Date(christmasNow) });
  assert.deepEqual([christmas.sessionToday, christmas.sessionOpen, christmas.sessionHigh, christmas.sessionLow, christmas.volumeToday, christmas.minutesSinceOpen],
    [false, null, null, null, null, null]);
});

// Intent (Phase 0: daily-bar recency): a daily history that stopped updating must not pass off an
// old day as the prior day. The AAPL fixture's newest finished bar is Thursday 3 Dec 2026.
test('Spec indicators: a daily history last updated more than 6 days ago gives no prior day, averages or ATR', () => {
  const { daily } = fixture.cases.AAPL;
  // Wednesday 9 Dec is 6 days on: Thursday still counts.
  const sixDays = computeIndicators({ market: 'US', daily, fiveMinute: [], quote: null, now: new Date('2026-12-09T15:00:00Z') });
  assert.deepEqual([sixDays.priorHigh, sixDays.priorLow, sixDays.priorClose], [237.8, 231.93, 236.4]);
  // Thursday 10 Dec is 7 days on: the history has stopped.
  const sevenDays = computeIndicators({ market: 'US', daily, fiveMinute: [], quote: null, now: new Date('2026-12-10T15:00:00Z') });
  assert.deepEqual([sevenDays.priorHigh, sevenDays.priorLow, sevenDays.priorClose, sevenDays.average20, sevenDays.atr14], [null, null, null, null, null]);
});
