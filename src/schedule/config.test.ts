// Intent: the captain's ask that the decision schedule defaults to twice a day, is the user's own cron
// to choose, and is checked before it is saved so that no schedule eToro's ban on scalping (UK terms,
// clause 23.1(e)) could catch is accepted without a refusal or a warning.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkSchedule, DEFAULT_SCHEDULE, EVERY_CHECK_WARNING, loadScheduleConfig, PRESETS, saveScheduleConfig, scanFires } from './config.ts';
import { parseCron } from './cron.ts';

// Sunday 6 December 2026, before the week's first fire; London is on GMT and New York on EST.
const SUNDAY = new Date('2026-12-06T12:00:00Z');
const cron = (text: string, timeZone = 'market') => ({ mode: 'cron' as const, cron: text, timeZone });

test('Spec schedule: the default decides each market twice a weekday, in its own time', () => {
  assert.deepEqual(DEFAULT_SCHEDULE, cron('0 11,15 * * 1-5'));
  const review = checkSchedule(DEFAULT_SCHEDULE, SUNDAY, 4);
  assert.deepEqual(review.errors, []);
  assert.deepEqual(review.warnings, []);
  assert.equal(review.mostPerDay, 2);
  // 11:00 and 15:00 London, then 11:00 and 15:00 New York (16:00 and 20:00 UTC).
  assert.deepEqual(review.nextRuns, [
    { at: '2026-12-07T11:00:00.000Z', markets: ['UK'] },
    { at: '2026-12-07T15:00:00.000Z', markets: ['UK'] },
    { at: '2026-12-07T16:00:00.000Z', markets: ['US'] },
    { at: '2026-12-07T20:00:00.000Z', markets: ['US'] },
  ]);
  assert.equal(review.reading, 'At 11:00 and 15:00, Monday to Friday, in each market\'s own time (London for London stocks, New York for US stocks)');
});

test('Spec schedule: no preset is refused', () => {
  for (const preset of PRESETS) assert.deepEqual(checkSchedule(preset.schedule, SUNDAY).errors, [], preset.id);
});

test('Spec schedule: a schedule that fires twice within an hour is refused', () => {
  const review = checkSchedule(cron('0,30 10-15 * * 1-5'), SUNDAY);
  // Read in each market's own time, it is refused once for London and once for New York.
  assert.equal(review.errors.length, 2);
  assert.match(review.errors[0], /10:00 and 10:30 London time, 30 minutes apart.*clause 23\.1\(e\)/);
  assert.match(review.errors[1], /10:00 and 10:30 New York time, 30 minutes apart/);
  // An hour apart is allowed.
  assert.deepEqual(checkSchedule(cron('0 10,11 * * 1-5'), SUNDAY).errors, []);
});

// A cron firing every minute fires 527,040 times in the year the check reads; read in full, the check
// took over 3 seconds on a desktop PC, and the editor runs it as the cron is typed. The scan stops at
// 8,785 fires, one more than a year holds an hour apart, so an hourly cron is still read for the year.
test('Spec schedule: a cron firing every minute is refused after a capped scan, and an hourly cron is still read for the year', () => {
  const start = SUNDAY.getTime();
  const everyMinute = scanFires(parseCron('* * * * *'), 'Europe/London', start);
  assert.equal(everyMinute.length, 366 * 24 + 1);
  const review = checkSchedule(cron('* * * * *'), SUNDAY);
  assert.equal(review.errors.length, 2);
  assert.match(review.errors[0], /12:00 and 12:01 London time, 1 minute apart/);
  const hourly = scanFires(parseCron('0 * * * *'), 'Europe/London', start);
  assert.equal(hourly.length, 366 * 24);
  assert.equal(new Date(hourly[hourly.length - 1]).toISOString(), '2027-12-07T11:00:00.000Z');
});

test('Spec schedule: every-check is warned that it decides more than once an hour, held only by the brakes', () => {
  const review = checkSchedule({ mode: 'every-check' }, SUNDAY);
  assert.deepEqual(review.errors, []);
  assert.deepEqual(review.warnings, [EVERY_CHECK_WARNING]);
  assert.match(EVERY_CHECK_WARNING, /more than once an hour.*brakes.*clause 23\.1\(e\)/);
});

test('Spec schedule: a schedule that never fires, cannot be read or names no time zone is refused', () => {
  assert.deepEqual(checkSchedule(cron('0 12 31 2 *'), SUNDAY).errors, ['It never fires in the coming year.']);
  assert.match(checkSchedule(cron('0 12 * *'), SUNDAY).errors[0], /five fields/);
  assert.deepEqual(checkSchedule(cron('0 12 * * 1-5', 'Mars/Base'), SUNDAY).errors, ['Mars/Base is not a time zone']);
});

test('Spec schedule: more than four decisions a day, or fires outside regular hours, are warned about', () => {
  const busy = checkSchedule(cron('0 10-15 * * 1-5'), SUNDAY);
  assert.deepEqual(busy.errors, []);
  assert.equal(busy.mostPerDay, 6);
  assert.equal(busy.warnings.length, 1);
  assert.match(busy.warnings[0], /up to 6 times in one day.*clause 23\.1\(e\)/);
  // 09:00 New York is before the 09:30 open; London is open at 09:00.
  const early = checkSchedule(cron('0 9 * * 1-5'), SUNDAY);
  assert.deepEqual(early.warnings, [
    'At 09:00 New York time, US stocks are outside regular hours or before the session\'s first 5-minute candle closes, so those fires decide no US stock.',
    'It never decides a US stock in the coming year.',
  ]);
  // 16:30 and 16:45 London are at or after the 16:30 close; 09:00 to 09:30 New York come before the first US bar closes.
  const quarter = checkSchedule(cron('0,15,30,45 9-16 * * 1-5'), SUNDAY);
  assert.ok(quarter.warnings.includes('At 16:30 and 16:45 London time, London stocks are outside regular hours or before the session\'s first 5-minute candle closes, so those fires decide no London stock.'), quarter.warnings.join('\n'));
  assert.ok(quarter.warnings.includes('At 09:00, 09:15, 09:30 and other times New York time, US stocks are outside regular hours or before the session\'s first 5-minute candle closes, so those fires decide no US stock.'), quarter.warnings.join('\n'));
});

test('Spec schedule: saving writes a checked schedule and a refused one writes nothing', () => {
  const folder = mkdtempSync(join(tmpdir(), 'schedule-'));
  try {
    const path = join(folder, 'schedule.json');
    writeFileSync(path, '{\r\n  "mode": "every-check"\r\n}\r\n');
    assert.throws(() => saveScheduleConfig(path, cron('*/15 * * * *'), SUNDAY), /15 minutes apart/);
    assert.equal(readFileSync(path, 'utf8'), '{\r\n  "mode": "every-check"\r\n}\r\n');
    saveScheduleConfig(path, cron('0  15 * * 1-5'), SUNDAY);
    assert.equal(readFileSync(path, 'utf8'), '{\r\n  "mode": "cron",\r\n  "cron": "0 15 * * 1-5",\r\n  "timeZone": "market"\r\n}\r\n');
    assert.deepEqual(loadScheduleConfig(path, SUNDAY), cron('0 15 * * 1-5'));
    assert.throws(() => saveScheduleConfig(path, { mode: 'cron', cron: '0 15 * * 1-5', timeZone: 'market', every: 1 }, SUNDAY), /Unknown schedule setting every/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
