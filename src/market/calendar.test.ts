// Intent: on exchange holidays and early-close days a stock reads closed outside that day's actual
// trading hours, in New York and in London, and the market indicators measure the regular session by
// those hours, so session figures and volume history leave out the extended-hours bars after an early
// close.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import type { Candle } from '../broker/adapter.ts';
import { computeIndicators } from './indicators.ts';
import { inRegularHours } from './sessions.ts';
import type { StoredCandle } from './store.ts';
import { LSE_HALF_DAYS, LSE_HOLIDAYS } from './test-lse-days.ts';
import { NYSE_EARLY_CLOSES, NYSE_HOLIDAYS } from './test-nyse-days.ts';
import type { Market } from '../watchlist.ts';

// Each city's clock changes, in UTC: New York 02:00 EST to EDT in March and 02:00 EDT back to EST in
// November; London at 01:00 UTC, GMT to BST and back, on the last Sundays of March and October.
const NEW_YORK_SUMMER = [
  ['2026-03-08T07:00:00Z', '2026-11-01T06:00:00Z'],
  ['2027-03-14T07:00:00Z', '2027-11-07T06:00:00Z'],
  ['2028-03-12T07:00:00Z', '2028-11-05T06:00:00Z'],
];
const LONDON_SUMMER = [
  ['2026-03-29T01:00:00Z', '2026-10-25T01:00:00Z'],
  ['2027-03-28T01:00:00Z', '2027-10-31T01:00:00Z'],
  ['2028-03-26T01:00:00Z', '2028-10-29T01:00:00Z'],
];

const hhmm = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

// Walks every minute from local midnight on 1 Jan 2026 to local midnight on 1 Jan 2029, working out the
// exchange's local date and minute from its typed UTC offsets and clock changes, and lists each minute
// inRegularHours answers differently from the typed hours, holidays and early closes.
function everyMinute(market: Market, exchange: {
  city: string; winterOffsetHours: number; summer: string[][]; holidays: string[]; earlyCloses: string[]; open: number; close: number; earlyClose: number;
}) {
  const holidays = new Set(exchange.holidays);
  const earlyCloses = new Set(exchange.earlyCloses);
  const summer = exchange.summer.map(([from, to]) => [Date.parse(from), Date.parse(to)]);
  const from = Date.parse('2026-01-01T00:00:00Z') - exchange.winterOffsetHours * 3_600_000;
  const to = Date.parse('2029-01-01T00:00:00Z') - exchange.winterOffsetHours * 3_600_000;
  const wrong: string[] = [];
  let minutes = 0;
  let open = 0;
  for (let at = from; at < to; at += 60_000) {
    const offset = exchange.winterOffsetHours + (summer.some(([start, end]) => at >= start && at < end) ? 1 : 0);
    const local = new Date(at + offset * 3_600_000);
    const date = local.toISOString().slice(0, 10);
    const minute = local.getUTCHours() * 60 + local.getUTCMinutes();
    const weekday = local.getUTCDay();
    const close = earlyCloses.has(date) ? exchange.earlyClose : exchange.close;
    const expected = weekday >= 1 && weekday <= 5 && !holidays.has(date) && minute >= exchange.open && minute < close;
    const iso = new Date(at).toISOString();
    if (inRegularHours(market, iso) !== expected) wrong.push(`${iso} (${date} ${hhmm(minute)} ${exchange.city}) expected ${expected ? 'open' : 'closed'}`);
    minutes++;
    if (expected) open++;
  }
  return { holidays: holidays.size, earlyCloses: earlyCloses.size, wrong, minutes, open };
}

// Rule: a US stock can read open only at a moment inside NYSE's hours for that New York day: never at a
// weekend or on an NYSE holiday, 09:30 to 13:00 on an NYSE early close, and 09:30 to 16:00 on every
// other weekday.
test('Formal trading hours: every minute of 2026 to 2028 in New York agrees with NYSE\'s published holidays and early closes', () => {
  const checked = everyMinute('US', { city: 'New York', winterOffsetHours: -5, summer: NEW_YORK_SUMMER, holidays: NYSE_HOLIDAYS, earlyCloses: NYSE_EARLY_CLOSES,
    open: 9 * 60 + 30, close: 16 * 60, earlyClose: 13 * 60 });
  assert.deepEqual([checked.holidays, checked.earlyCloses], [29, 5]);
  assert.deepEqual(checked.wrong.slice(0, 20), []);
  // 1,096 days of 1,440 minutes; 782 weekdays less 29 holidays leave 753 trading days of 390 minutes,
  // of which 5 end 180 minutes early.
  assert.deepEqual([checked.minutes, checked.open], [1096 * 1440, 753 * 390 - 5 * 180]);
});

// Rule: a London stock can read open only at a moment inside LSE's hours for that London day: never at a
// weekend or on an LSE holiday, 08:00 to 12:30 on an LSE half day, and 08:00 to 16:30 on every other
// weekday.
test('Formal trading hours: every minute of 2026 to 2028 in London agrees with LSE\'s published holidays and half days', () => {
  const checked = everyMinute('UK', { city: 'London', winterOffsetHours: 0, summer: LONDON_SUMMER, holidays: LSE_HOLIDAYS, earlyCloses: LSE_HALF_DAYS,
    open: 8 * 60, close: 16 * 60 + 30, earlyClose: 12 * 60 + 30 });
  assert.deepEqual([checked.holidays, checked.earlyCloses], [24, 6]);
  assert.deepEqual(checked.wrong.slice(0, 20), []);
  // 1,096 days of 1,440 minutes; 782 weekdays less 24 holidays leave 758 trading days of 510 minutes,
  // of which 6 end 240 minutes early.
  assert.deepEqual([checked.minutes, checked.open], [1096 * 1440, 758 * 510 - 6 * 240]);
});

// Builds a 5-minute bar every 5 minutes round the clock for every local day of 2026 to 2028, as eToro's
// US bars run, and lists each day whose session figures differ from those of the bars inside the typed
// hours, holidays and early closes: today's on every day, and the volume history, with the day before as
// an earlier session, on each day historyOn picks. A day without the history check reads only its own bars.
function sessionFigures(market: Market, exchange: {
  winterOffsetHours: number; summer: string[][]; holidays: string[]; earlyCloses: string[]; open: number; close: number; earlyClose: number;
  historyOn?: (date: string, before: string | null) => boolean;
}) {
  const holidays = new Set(exchange.holidays);
  const earlyCloses = new Set(exchange.earlyCloses);
  const hoursOf = (date: string) => {
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    return weekday === 0 || weekday === 6 || holidays.has(date) ? null : { open: exchange.open, close: earlyCloses.has(date) ? exchange.earlyClose : exchange.close };
  };
  // Each bar is read after it ended. Its volume is its slot of the local day plus one and its prices rise
  // through the day, so a bar let in or left out changes the volume, and one after the close raises the high.
  const bar = (at: number, minute: number): StoredCandle => {
    const read = new Date(at + 300_000).toISOString();
    return { fromDate: new Date(at).toISOString(), open: 1000 + minute, high: 1001 + minute, low: 999 + minute, close: 1000 + minute, volume: minute / 5 + 1, fetchedAt: read, askedAt: read };
  };
  const days = new Map<string, StoredCandle[]>();
  const summerTime = exchange.summer.map(([from, to]) => [Date.parse(from), Date.parse(to)]);
  const winter = exchange.winterOffsetHours * 3_600_000;
  for (let at = Date.parse('2026-01-01T00:00:00Z') - winter; at < Date.parse('2029-01-01T00:00:00Z') - winter; at += 300_000) {
    const summer = summerTime.some(([start, end]) => at >= start && at < end);
    const local = new Date(at + winter + (summer ? 3_600_000 : 0));
    const date = local.toISOString().slice(0, 10);
    if (!days.has(date)) days.set(date, []);
    days.get(date)!.push(bar(at, local.getUTCHours() * 60 + local.getUTCMinutes()));
  }
  // Three ordinary sessions before the range, Monday 1 to Wednesday 3 Dec 2025 (on winter time), so every
  // day has the three earlier sessions a volume average needs.
  const reference = { open: exchange.open, close: exchange.close };
  const references = [1, 2, 3].flatMap(day => Array.from({ length: (reference.close - reference.open) / 5 }, (_, slot) =>
    bar(Date.UTC(2025, 11, day) + reference.open * 60_000 - winter + slot * 300_000, reference.open + 5 * slot)));
  const volumeIn = ({ open }: { open: number }, close: number) => {
    let total = 0;
    for (let minute = open; minute < close; minute += 5) total += minute / 5 + 1;
    return total;
  };
  const near = (actual: number | null, expected: number) => actual !== null && Math.abs(actual - expected) < 1e-9 * expected;
  const dates = [...days.keys()];
  const wrong: string[] = [];
  let trading = 0;
  let history = 0;
  for (const [i, date] of dates.entries()) {
    const bars = days.get(date)!;
    const before = i > 0 ? dates[i - 1] : null;
    const withHistory = exchange.historyOn?.(date, before) ?? true;
    // 23:59:59 local time, after the day's last bar began.
    const now = new Date(Date.parse(bars[bars.length - 1].fromDate) + 299_000);
    const fiveMinute = withHistory ? [...references, ...(before ? days.get(before)! : []), ...bars] : bars;
    const figures = computeIndicators({ market, daily: [], fiveMinute, quote: null, now });
    const hours = hoursOf(date);
    const today = [figures.sessionToday, figures.sessionOpen, figures.sessionHigh, figures.sessionLow, figures.volumeToday, figures.minutesSinceOpen];
    const expected = hours ? [true, 1000 + hours.open, 1001 + hours.close - 5, 999 + hours.open, volumeIn(hours, hours.close), hours.close - hours.open] : [false, null, null, null, null, null];
    if (JSON.stringify(today) !== JSON.stringify(expected)) wrong.push(`${date} today ${JSON.stringify(today)} expected ${JSON.stringify(expected)}`);
    if (hours && !figures.sessionComplete) wrong.push(`${date} today not complete`);
    if (hours) trading++;
    if (!withHistory) continue;
    history++;
    // The day before as an earlier session, beside the three references: its whole session in the
    // average, and what it had traded by the end of today's last slot in the ratio.
    const earlier = before ? hoursOf(before) : null;
    const sessions = [reference, reference, reference, ...(earlier ? [earlier] : [])];
    const average = sessions.reduce((total, day) => total + volumeIn(day, day.close), 0) / sessions.length;
    if (figures.volumeDays !== sessions.length || !near(figures.averageVolume20, average)) {
      wrong.push(`${date} after ${before}: ${figures.volumeDays} earlier sessions averaging ${figures.averageVolume20}, expected ${sessions.length} averaging ${average}`);
    }
    if (hours) {
      const usual = sessions.reduce((total, day) => total + volumeIn(day, Math.min(day.close, hours.close)), 0) / sessions.length;
      if (!near(figures.volumeRatio, volumeIn(hours, hours.close) / usual)) wrong.push(`${date} ratio ${figures.volumeRatio}, expected ${volumeIn(hours, hours.close) / usual}`);
    }
  }
  return { days: dates.length, trading, history, wrong };
}

// Rule: a 5-minute bar counts in a US stock's session figures and volume history only when it starts
// inside NYSE's hours for its New York day: never at a weekend or on an NYSE holiday, 09:30 to 13:00 on
// an NYSE early close, and 09:30 to 16:00 on every other weekday.
test('Formal session figures: on every New York day of 2026 to 2028 only the bars inside NYSE\'s published hours count, today and as an earlier session', () => {
  const checked = sessionFigures('US', { winterOffsetHours: -5, summer: NEW_YORK_SUMMER, holidays: NYSE_HOLIDAYS, earlyCloses: NYSE_EARLY_CLOSES,
    open: 9 * 60 + 30, close: 16 * 60, earlyClose: 13 * 60 });
  assert.deepEqual(checked.wrong.slice(0, 20), []);
  assert.deepEqual([checked.days, checked.trading, checked.history], [1096, 753, 1096]);
});

// Rule: a 5-minute bar counts in a London stock's session figures and volume history only when it starts
// inside LSE's hours for its London day: never at a weekend or on an LSE holiday, 08:00 to 12:30 on an
// LSE half day, and 08:00 to 16:30 on every other weekday.
// Today's figures are checked on every day. The volume history is checked where an LSE holiday or half day
// can change it - on the closure itself and on the day after, which reads it as its earlier session - and
// on 23 Dec 2026, an ordinary day after an ordinary day, as the control; the New York check covers the
// history after weekends and ordinary days with the same code.
test('Formal session figures: on every London day of 2026 to 2028 only the bars inside LSE\'s published hours count, today and as an earlier session', () => {
  const closures = new Set([...LSE_HOLIDAYS, ...LSE_HALF_DAYS]);
  const checked = sessionFigures('UK', { winterOffsetHours: 0, summer: LONDON_SUMMER, holidays: LSE_HOLIDAYS, earlyCloses: LSE_HALF_DAYS,
    open: 8 * 60, close: 16 * 60 + 30, earlyClose: 12 * 60 + 30,
    historyOn: (date, before) => closures.has(date) || (before !== null && closures.has(before)) || date === '2026-12-23' });
  assert.deepEqual(checked.wrong.slice(0, 20), []);
  // 30 closures, 26 days after one that are not closures themselves, and the control.
  assert.deepEqual([checked.days, checked.trading, checked.history], [1096, 758, 57]);
});

// Intent: if eToro serves a daily bar dated a day the exchange does not open, a weekend or one of its
// holidays, the indicators treat no session as in progress that day and leave that bar out of the prior
// day, the daily averages and the ATR. eToro Demo's daily bars read on 5 Dec 2026 held an AAPL bar dated
// Thanksgiving, 26 Nov 2026.
//
// Serves a daily bar for every calendar day of 2026 to 2028, weekends and holidays included, and lists each
// day whose daily figures at noon UTC (a time inside that local day in New York and in London) differ from
// those worked out here from the typed holidays and weekdays. Each bar has its own close and range, so a
// bar let in or left out moves the prior day, the averages and the ATR. The ATR, whose formula the lab's
// checks own, is checked as the rule puts it: every figure equals that of the same history with the closed
// days' bars never served.
function dailyFigures(market: Market, holidays: string[], noonUtc: string) {
  const closed = new Set(holidays);
  const opens = (date: string) => {
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    return weekday !== 0 && weekday !== 6 && !closed.has(date);
  };
  const dateOf = (bar: Candle) => bar.fromDate.slice(0, 10);
  const bars: Candle[] = [];
  for (let at = Date.parse('2026-01-01T00:00:00Z'), k = 0; at <= Date.parse('2028-12-31T00:00:00Z'); at += 86_400_000, k++) {
    const close = 100 + (k % 37) * 0.5 + (k % 11) * 0.25;
    bars.push({ fromDate: new Date(at).toISOString(), open: close - 0.2, high: close + 1 + (k % 5), low: close - 1 - (k % 3), close, volume: 1000 + k });
  }
  const mean = (values: number[]) => values.reduce((total, value) => total + value, 0) / values.length;
  // The mean of the last count closes, or null with fewer, as early in 2026 when less history was served.
  const last = (values: number[], count: number) => values.length < count ? null : mean(values.slice(-count));
  const near = (actual: number | null, expected: number | null) => expected === null ? actual === null : actual !== null && Math.abs(actual - expected) < 1e-9;
  const wrong: string[] = [];
  let days = 0;
  let sessions = 0;
  for (let i = 0; i < bars.length; i++) {
    const date = dateOf(bars[i]);
    // The 300 bars up to this day's, as a snapshot reads the newest 300 daily bars.
    const daily = bars.slice(Math.max(0, i - 299), i + 1);
    const now = new Date(`${date}T${noonUtc}`);
    const figures = computeIndicators({ market, daily, fiveMinute: [], quote: null, now });
    const finished = daily.slice(0, -1).filter(bar => opens(dateOf(bar)));
    const prior = finished.length > 0 ? finished[finished.length - 1] : null;
    const closes = finished.map(bar => bar.close);
    const today = [figures.sessionToday, figures.price, figures.priorHigh, figures.priorLow, figures.priorClose, figures.completedDays];
    const expected = [opens(date), opens(date) ? bars[i].close : null, prior?.high ?? null, prior?.low ?? null, prior?.close ?? null, finished.length];
    if (JSON.stringify(today) !== JSON.stringify(expected)) wrong.push(`${date} ${JSON.stringify(today)} expected ${JSON.stringify(expected)}`);
    if (!near(figures.average20, last(closes, 20)) || !near(figures.average50, last(closes, 50))) {
      wrong.push(`${date} averages ${figures.average20} and ${figures.average50}, expected ${last(closes, 20)} and ${last(closes, 50)}`);
    }
    const neverServed = computeIndicators({ market, daily: daily.filter(bar => opens(dateOf(bar))), fiveMinute: [], quote: null, now });
    if (!isDeepStrictEqual(figures, neverServed)) wrong.push(`${date} ATR ${figures.atr14} with closed days' bars served, ${neverServed.atr14} without them`);
    days++;
    if (opens(date)) sessions++;
  }
  return { days, sessions, wrong };
}

// Rule: a US daily bar dated a weekend or an NYSE holiday is never today's session in progress, the prior
// day, or a day of the 20- and 50-day averages or the ATR; a bar dated any other weekday is.
test('Formal daily bars: on every New York day of 2026 to 2028 a daily bar dated a weekend or an NYSE holiday is no session', () => {
  const checked = dailyFigures('US', NYSE_HOLIDAYS, '17:00:00Z');
  assert.deepEqual(checked.wrong.slice(0, 20), []);
  assert.deepEqual([checked.days, checked.sessions], [1096, 753]);
});

// Rule: a London daily bar dated a weekend or an LSE holiday is never today's session in progress, the
// prior day, or a day of the 20- and 50-day averages or the ATR; a bar dated any other weekday is.
test('Formal daily bars: on every London day of 2026 to 2028 a daily bar dated a weekend or an LSE holiday is no session', () => {
  const checked = dailyFigures('UK', LSE_HOLIDAYS, '12:00:00Z');
  assert.deepEqual(checked.wrong.slice(0, 20), []);
  assert.deepEqual([checked.days, checked.sessions], [1096, 758]);
});
