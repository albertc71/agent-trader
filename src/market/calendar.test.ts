// Intent: on New York exchange holidays and early-close days a US stock reads closed outside that day's
// actual trading hours, as NYSE publishes them (test-nyse-days.ts), and the market indicators measure the
// regular session by those hours, so session figures and volume history leave out the extended-hours bars
// after an early close.
import test from 'node:test';
import assert from 'node:assert/strict';
import { computeIndicators } from './indicators.ts';
import { inRegularHours } from './sessions.ts';
import type { StoredCandle } from './store.ts';
import { NYSE_EARLY_CLOSES, NYSE_HOLIDAYS } from './test-nyse-days.ts';

// New York's clock changes, in UTC: 02:00 EST to EDT in March, 02:00 EDT back to EST in November.
const SUMMER_TIME = [
  ['2026-03-08T07:00:00Z', '2026-11-01T06:00:00Z'],
  ['2027-03-14T07:00:00Z', '2027-11-07T06:00:00Z'],
  ['2028-03-12T07:00:00Z', '2028-11-05T06:00:00Z'],
].map(([from, to]) => [Date.parse(from), Date.parse(to)]);

// Rule: a US stock can read open only at a moment inside NYSE's hours for that New York day: never at a
// weekend or on an NYSE holiday, 09:30 to 13:00 on an NYSE early close, and 09:30 to 16:00 on every
// other weekday.
test('Formal trading hours: every minute of 2026 to 2028 in New York agrees with NYSE\'s published holidays and early closes', () => {
  const holidays = new Set(NYSE_HOLIDAYS);
  const earlyCloses = new Set(NYSE_EARLY_CLOSES);
  assert.deepEqual([holidays.size, earlyCloses.size], [29, 5]);
  const from = Date.parse('2026-01-01T05:00:00Z'); // midnight, 1 Jan 2026, New York
  const to = Date.parse('2029-01-01T05:00:00Z');
  const wrong: string[] = [];
  let minutes = 0;
  let open = 0;
  for (let at = from; at < to; at += 60_000) {
    const summer = SUMMER_TIME.some(([start, end]) => at >= start && at < end);
    const local = new Date(at - (summer ? 4 : 5) * 3_600_000);
    const date = local.toISOString().slice(0, 10);
    const minute = local.getUTCHours() * 60 + local.getUTCMinutes();
    const weekday = local.getUTCDay();
    const close = earlyCloses.has(date) ? 13 * 60 : 16 * 60;
    const expected = weekday >= 1 && weekday <= 5 && !holidays.has(date) && minute >= 9 * 60 + 30 && minute < close;
    const iso = new Date(at).toISOString();
    if (inRegularHours('US', iso) !== expected) wrong.push(`${iso} (${date} ${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')} New York) expected ${expected ? 'open' : 'closed'}`);
    minutes++;
    if (expected) open++;
  }
  assert.deepEqual(wrong.slice(0, 20), []);
  // 1,096 days of 1,440 minutes; 782 weekdays less 29 holidays leave 753 trading days of 390 minutes,
  // of which 5 end 180 minutes early.
  assert.deepEqual([minutes, open], [1096 * 1440, 753 * 390 - 5 * 180]);
});

// Rule: a 5-minute bar counts in a US stock's session figures and volume history only when it starts
// inside NYSE's hours for its New York day: never at a weekend or on an NYSE holiday, 09:30 to 13:00 on
// an NYSE early close, and 09:30 to 16:00 on every other weekday.
test('Formal session figures: on every New York day of 2026 to 2028 only the bars inside NYSE\'s published hours count, today and as an earlier session', () => {
  const holidays = new Set(NYSE_HOLIDAYS);
  const earlyCloses = new Set(NYSE_EARLY_CLOSES);
  const hoursOf = (date: string) => {
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    return weekday === 0 || weekday === 6 || holidays.has(date) ? null : { open: 9 * 60 + 30, close: earlyCloses.has(date) ? 13 * 60 : 16 * 60 };
  };
  // A bar every 5 minutes round the clock, as eToro's US bars run, each read after it ended. Its volume is
  // its slot of the New York day plus one and its prices rise through the day, so a bar let in or left
  // out changes the volume, and one after the close raises the high.
  const bar = (at: number, minute: number): StoredCandle => {
    const read = new Date(at + 300_000).toISOString();
    return { fromDate: new Date(at).toISOString(), open: 1000 + minute, high: 1001 + minute, low: 999 + minute, close: 1000 + minute, volume: minute / 5 + 1, fetchedAt: read, askedAt: read };
  };
  const days = new Map<string, StoredCandle[]>();
  for (let at = Date.parse('2026-01-01T05:00:00Z'); at < Date.parse('2029-01-01T05:00:00Z'); at += 300_000) {
    const summer = SUMMER_TIME.some(([start, end]) => at >= start && at < end);
    const local = new Date(at - (summer ? 4 : 5) * 3_600_000);
    const date = local.toISOString().slice(0, 10);
    if (!days.has(date)) days.set(date, []);
    days.get(date)!.push(bar(at, local.getUTCHours() * 60 + local.getUTCMinutes()));
  }
  // Three ordinary NYSE sessions before the range, Monday 1 to Wednesday 3 Dec 2025 (New York on winter
  // time), so every day has the three earlier sessions a volume average needs.
  const reference = { open: 9 * 60 + 30, close: 16 * 60 };
  const references = [1, 2, 3].flatMap(day => Array.from({ length: 78 }, (_, slot) => bar(Date.UTC(2025, 11, day, 14, 30) + slot * 300_000, reference.open + 5 * slot)));
  const volumeIn = ({ open }: { open: number }, close: number) => {
    let total = 0;
    for (let minute = open; minute < close; minute += 5) total += minute / 5 + 1;
    return total;
  };
  const near = (actual: number | null, expected: number) => actual !== null && Math.abs(actual - expected) < 1e-9 * expected;
  const dates = [...days.keys()];
  const wrong: string[] = [];
  let trading = 0;
  for (const [i, date] of dates.entries()) {
    const bars = days.get(date)!;
    const before = i > 0 ? dates[i - 1] : null;
    // 23:59:59 New York, after the day's last bar began.
    const now = new Date(Date.parse(bars[bars.length - 1].fromDate) + 299_000);
    const figures = computeIndicators({ market: 'US', daily: [], fiveMinute: [...references, ...(before ? days.get(before)! : []), ...bars], quote: null, now });
    const hours = hoursOf(date);
    const today = [figures.sessionToday, figures.sessionOpen, figures.sessionHigh, figures.sessionLow, figures.volumeToday, figures.minutesSinceOpen];
    const expected = hours ? [true, 1000 + hours.open, 1001 + hours.close - 5, 999 + hours.open, volumeIn(hours, hours.close), hours.close - hours.open] : [false, null, null, null, null, null];
    if (JSON.stringify(today) !== JSON.stringify(expected)) wrong.push(`${date} today ${JSON.stringify(today)} expected ${JSON.stringify(expected)}`);
    if (hours && !figures.sessionComplete) wrong.push(`${date} today not complete`);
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
      trading++;
    }
  }
  assert.deepEqual(wrong.slice(0, 20), []);
  assert.deepEqual([dates.length, trading], [1096, 753]);
});
