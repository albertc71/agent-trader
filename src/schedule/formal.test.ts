import test from 'node:test';
import assert from 'node:assert/strict';
import { random } from '../risk/test-inputs.ts';
import { fireTimes, lastFireAtOrBefore, localMinute, matches, parseCron, type Cron } from './cron.ts';

const SEED = 20261212;
const CASES = 1500;
const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const ZONES = ['America/New_York', 'Europe/London', 'Asia/Kathmandu', 'Australia/Lord_Howe', 'Pacific/Chatham'];
const CHANGES = [
  ['America/New_York', '2026-03-08T07:00Z'], ['America/New_York', '2026-11-01T06:00Z'],
  ['Europe/London', '2026-03-29T01:00Z'], ['Europe/London', '2026-10-25T01:00Z'],
  ['Australia/Lord_Howe', '2026-04-04T15:00Z'], ['Australia/Lord_Howe', '2026-10-03T15:30Z'],
  ['Pacific/Chatham', '2026-04-04T14:00Z'], ['Pacific/Chatham', '2026-09-26T14:00Z'],
  // At UTC midnight Lagos went from 23:59 to 00:13. Skipping to the start of that local
  // hour would pass possible fires on the previous UTC day.
  ['Africa/Lagos', '1908-07-01T00:00Z'],
];

// This check covers UTC day offsets shared between overlapping windows. Each window must
// still see every matching minute, including both occurrences of a repeated wall time.
// Outside these windows the forward scan has a separate limit in Pacific/Chatham, where
// a step across a clock change can skip a fire such as 03:50 local time on 26 September 2027.
test('Formal verification (bounded, five zones, two overlapping windows per date, eight clock changes and one control date): cron fires agree with a minute scan', () => {
  let compared = 0;
  for (const [, change] of CHANGES) for (const zone of ZONES) {
    for (const [shift, rule] of ['0,30 * * * *', '7,37 0-12 * * *'].entries()) {
      const cron = parseCron(rule);
      const from = Date.parse(change) + (shift - 2) * 60 * MINUTE;
      const to = from + 3 * 60 * MINUTE;
      const expected = [];
      for (let ms = from; ms < to; ms += MINUTE) {
        if (matches(cron, localMinute(ms, zone))) expected.push(ms);
      }
      assert.deepEqual(fireTimes(cron, zone, from, to), expected, `${zone} ${change} ${rule}`);
      compared++;
    }
  }
  assert.equal(compared, 90);
});

// Only a whole minute inside the inclusive lookback can fire. Read every candidate through
// Intl so the oracle shares neither the offset cache nor the hour skips with the search.
function latest(cron: Cron, zone: string, at: number, lookback: number): number | null {
  for (let ms = Math.floor(at / MINUTE) * MINUTE; ms >= at - lookback; ms -= MINUTE) {
    if (matches(cron, localMinute(ms, zone))) return ms;
  }
  return null;
}

test(`Formal verification (property, seed ${SEED}, ${CASES} cases varying cron hours, minutes, weekdays, zone, moment and lookback): the latest matching whole minute within the lookback is returned, or null`, () => {
  const next = random(SEED);
  const below = (limit: number) => Math.floor(next() * limit);
  let found = 0, none = 0, changeDays = 0;
  for (let i = 0; i < CASES; i++) {
    const [zone, change] = i % 3 === 0 ? CHANGES[below(CHANGES.length)] : [ZONES[below(ZONES.length)], null] as const;
    const day = Date.UTC(2026, 0, 1) + below(1096) * DAY;
    const near = change ? Date.parse(change) : day + (i % 3 === 1 ? 0 : below(1440) * MINUTE);
    const minute = near + (below(91) - 45) * MINUTE;
    const at = minute + 1000 + below(59_000);
    // A change inside an hour can put a matching minute just before the jump.
    const distance = change && minute >= near && i % 2 === 0
      ? minute - near + (1 + below(12)) * MINUTE
      : below(241) * MINUTE;
    const lookback = distance + (i % 4 === 0 ? at - minute : below(MINUTE));
    // Aim some rules at the lower boundary or its neighbour. Independent random fields
    // alone seldom put a restricted weekday, hour and minute inside a short lookback.
    const target = localMinute(minute - distance, zone);
    const cron = parseCron(i % 2 === 0
      ? `${target.minute},${below(60)} ${target.hour} * * ${target.weekday}`
      : `*/${2 + below(28)} ${below(24)},${below(24)} * * ${below(7)},${below(7)}`);
    const expected = latest(cron, zone, at, lookback);
    const actual = lastFireAtOrBefore(cron, zone, at, lookback);
    if (actual !== expected) assert.equal(actual, expected, `${cron.source} in ${zone} at ${new Date(at).toISOString()}, lookback ${lookback} ms`);
    if (expected === null) none++;
    else found++;
    const midnight = Math.floor(at / DAY) * DAY;
    const before = localMinute(midnight - MINUTE, zone);
    const after = localMinute(midnight + DAY - MINUTE, zone);
    if (before.hour !== after.hour || before.minute !== after.minute) changeDays++;
  }
  assert.ok(found > 400 && none > 400 && changeDays > 400, JSON.stringify({ found, none, changeDays }));
});
