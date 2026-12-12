// Intent: the captain's ask that the user configures when buys are decided "using cron schedule (but
// with a nice UI)": standard five-field cron is read as cron reads it, in the chosen time zone, with a
// plain-language reading for the editor.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CronError, describeCron, fireTimes, lastFireAtOrBefore, parseCron } from './cron.ts';

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number[]) => ms.map(value => new Date(value).toISOString());

test('Spec cron: lists, ranges, steps and names read as standard cron', () => {
  const cron = parseCron('0,30 9-17/4 * JAN-mar mon-FRI');
  assert.deepEqual([...cron.minutes], [0, 30]);
  assert.deepEqual([...cron.hours], [9, 13, 17]);
  assert.deepEqual([...cron.months], [1, 2, 3]);
  assert.deepEqual([...cron.weekdays], [1, 2, 3, 4, 5]);
  // 7 is Sunday, as 0 is.
  assert.deepEqual([...parseCron('0 12 * * 7').weekdays], [0]);
  assert.equal(parseCron('  0   11,15 * *  1-5 ').source, '0 11,15 * * 1-5');
});

test('Spec cron: text cron cannot read is refused with the field it names', () => {
  for (const [text, message] of [
    ['@daily', /Shortcuts such as @daily/],
    ['0 11 * *', /five fields .* this one has 4/],
    ['60 11 * * *', /minute field has 60, outside 0 to 59/],
    ['0 25 * * *', /hour field has 25/],
    ['0 11 * * 1-', /day of week field has "", which is not a number or a name/],
    ['0 17-9 * * *', /runs backwards/],
    ['*/0 * * * *', /step .* whole number from 1/],
    ['0 11 * FOO *', /month field has "FOO"/],
  ] as const) assert.throws(() => parseCron(text), (error: Error) => error instanceof CronError && message.test(error.message), text);
});

test('Spec cron: a restricted day of month and day of week fire on either, as Vixie cron does', () => {
  // December 2026: the 1st is a Tuesday; 7 December is a Monday.
  const fires = fireTimes(parseCron('0 12 1 * 1'), 'UTC', at('2026-12-01T00:00:00Z'), at('2026-12-15T00:00:00Z'));
  assert.deepEqual(iso(fires), ['2026-12-01T12:00:00.000Z', '2026-12-07T12:00:00.000Z', '2026-12-14T12:00:00.000Z']);
});

test('Spec cron: times are read in the chosen zone, across the clocks going forward and back', () => {
  const cron = parseCron('30 1 * * *');
  // London clocks went forward at 01:00 on 29 March 2026, so 01:30 did not exist that day.
  assert.deepEqual(iso(fireTimes(cron, 'Europe/London', at('2026-03-28T00:00:00Z'), at('2026-03-31T00:00:00Z'))),
    ['2026-03-28T01:30:00.000Z', '2026-03-30T00:30:00.000Z']);
  // They went back at 02:00 BST on 25 October 2026, so 01:30 was shown twice.
  assert.deepEqual(iso(fireTimes(cron, 'Europe/London', at('2026-10-24T12:00:00Z'), at('2026-10-26T12:00:00Z'))),
    ['2026-10-25T00:30:00.000Z', '2026-10-25T01:30:00.000Z', '2026-10-26T01:30:00.000Z']);
  // Chatham clocks go forward and back inside an hour. On 27 September 2026 they went from 02:45 to
  // 03:45 at 14:00 UTC, so 03:50 still came, at 14:05 UTC.
  assert.deepEqual(iso(fireTimes(parseCron('50 3 * * *'), 'Pacific/Chatham', at('2026-09-26T13:00:00Z'), at('2026-09-26T16:00:00Z'))), ['2026-09-26T14:05:00.000Z']);
  // On 5 April 2026 they went from 03:45 back to 02:45 at 14:00 UTC, so 02:50 was shown twice.
  assert.deepEqual(iso(fireTimes(parseCron('50 2 * * *'), 'Pacific/Chatham', at('2026-04-04T12:00:00Z'), at('2026-04-04T16:00:00Z'))),
    ['2026-04-04T13:05:00.000Z', '2026-04-04T14:05:00.000Z']);
  // 11:00 in New York is 16:00 UTC in December.
  assert.deepEqual(iso(fireTimes(parseCron('0 11 * * 1-5'), 'America/New_York', at('2026-12-07T00:00:00Z'), at('2026-12-08T00:00:00Z'))), ['2026-12-07T16:00:00.000Z']);
});

test('Spec cron: the latest fire looks back only as far as asked', () => {
  const cron = parseCron('0 11,15 * * 1-5');
  assert.equal(lastFireAtOrBefore(cron, 'Europe/London', at('2026-12-07T11:14:30Z'), 15 * 60_000), at('2026-12-07T11:00:00Z'));
  assert.equal(lastFireAtOrBefore(cron, 'Europe/London', at('2026-12-07T11:15:30Z'), 15 * 60_000), null);
  assert.equal(lastFireAtOrBefore(cron, 'Europe/London', at('2026-12-07T11:00:00Z'), 15 * 60_000), at('2026-12-07T11:00:00Z'));
});

test('Spec cron: the editor reads a schedule back in plain words', () => {
  assert.equal(describeCron(parseCron('0 11,15 * * 1-5')), 'At 11:00 and 15:00, Monday to Friday');
  assert.equal(describeCron(parseCron('30 14 * * 3')), 'At 14:30, Wednesday');
  assert.equal(describeCron(parseCron('0 10-15 * * 1-5')), 'At 10:00, 11:00, 12:00, 13:00, 14:00 and 15:00, Monday to Friday');
  assert.equal(describeCron(parseCron('0 9 1,15 * *')), 'At 09:00, on day 1 and 15 of the month');
  assert.equal(describeCron(parseCron('0 12 * 1-3 1,3,5')), 'At 12:00, Monday, Wednesday and Friday, in January to March');
  // Hours with a gap read as their runs, so the reading never names an hour the cron skips.
  assert.equal(describeCron(parseCron('0,30 8-12,14-16 * * 1-5')), 'At :00 and :30 past each hour of 08:00 to 12:00 and 14:00 to 16:00 (8 hours), Monday to Friday');
  assert.equal(describeCron(parseCron('15 9-16 * * 1-5')), 'At :15 past each hour of 09:00 to 16:00 (8 hours), Monday to Friday');
});
