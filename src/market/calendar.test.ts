// Intent: on New York exchange holidays and early-close days a US stock reads closed outside that day's
// actual trading hours. The days are NYSE's own: its Holidays & Trading Hours page
// (https://www.nyse.com/markets/hours-calendars), read on 7 Dec 2026, lists these holidays for 2026 to
// 2028 and these early closes at 1:00 p.m., with a 9:30 a.m. to 4:00 p.m. core session.
import test from 'node:test';
import assert from 'node:assert/strict';
import { inRegularHours } from './sessions.ts';

const NYSE_HOLIDAYS = [
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
  // No New Year's Day holiday is observed in 2028, since 1 Jan 2028 is a Saturday.
  '2028-01-17', '2028-02-21', '2028-04-14', '2028-05-29', '2028-06-19', '2028-07-04', '2028-09-04', '2028-11-23', '2028-12-25',
];
const NYSE_EARLY_CLOSES = ['2026-11-27', '2026-12-24', '2027-11-26', '2028-07-03', '2028-11-24'];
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
