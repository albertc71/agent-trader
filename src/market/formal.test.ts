import test from 'node:test';
import assert from 'node:assert/strict';
import { localTime } from './indicators.ts';

test('Formal verification (bounded, every UTC minute of 2026 to 2028 in New York and London): the exchange date and minute agree with Intl', () => {
  const end = Date.UTC(2029, 0, 1);
  let compared = 0;
  for (const timeZone of ['America/New_York', 'Europe/London']) {
    const oracle = new Intl.DateTimeFormat('sv-SE', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    for (let minute = Date.UTC(2026, 0, 1); minute < end; minute += 60_000) {
      const at = minute + 1 + (compared * 7919) % 59_999;
      const expected = oracle.format(at);
      const date = expected.slice(0, 10);
      const minuteOfDay = Number(expected.slice(11, 13)) * 60 + Number(expected.slice(14, 16));
      const actual = localTime(new Date(at), timeZone);
      if (actual.date !== date || actual.minute !== minuteOfDay) {
        assert.deepEqual(actual, { date, minute: minuteOfDay }, `${timeZone} at ${new Date(at).toISOString()}`);
      }
      compared++;
    }
  }
  assert.equal(compared, 2 * 1096 * 24 * 60);
});
