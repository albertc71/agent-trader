// Intent: on exchange holidays and early-close days a stock reads closed outside that day's actual
// trading hours, in New York and in London, and the market indicators measure the regular session by
// those hours, so session figures and volume history leave out the extended-hours bars after an early
// close.
// New York's days are NYSE's own, as published (test-nyse-days.ts).
// London's days are LSE's own: its Business days page
// (https://www.londonstockexchange.com/equities-trading/business-days), read on 8 Dec 2026, lists these
// holidays and these half days, whose closing process starts at 12:30, from 24 Dec 2026 to the end of 2028.
// LSE closes on England and Wales' bank holidays, and GOV.UK's list (https://www.gov.uk/bank-holidays),
// read the same day, gives those of 2026 before 24 Dec.
import test from 'node:test';
import assert from 'node:assert/strict';
import { computeIndicators } from './indicators.ts';
import { inRegularHours } from './sessions.ts';
import type { StoredCandle } from './store.ts';
import { NYSE_EARLY_CLOSES, NYSE_HOLIDAYS } from './test-nyse-days.ts';
import type { Market } from '../watchlist.ts';

const LSE_HOLIDAYS = [
  '2026-01-01', '2026-04-03', '2026-04-06', '2026-05-04', '2026-05-25', '2026-08-31', '2026-12-25', '2026-12-28',
  '2027-01-01', '2027-03-26', '2027-03-29', '2027-05-03', '2027-05-31', '2027-08-30', '2027-12-27', '2027-12-28',
  '2028-01-03', '2028-04-14', '2028-04-17', '2028-05-01', '2028-05-29', '2028-08-28', '2028-12-25', '2028-12-26',
];
const LSE_HALF_DAYS = ['2026-12-24', '2026-12-31', '2027-12-24', '2027-12-31', '2028-12-22', '2028-12-29'];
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
