// Intent: the approved plan's engine watchdog keeps its log in the engine's data folder and switches that
// engine's HALT on there; it keeps its restarts of the past hour there, since the limit of three an hour is
// the engine's; it watches during the engine's sessions and only on the London day a person started the engine.
import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inEngineSession, londonDay, restartNotice, watchdogFiles } from './local.ts';

function scratch(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), 'agent-trader-watchdog-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('the log and HALT go to the folder of the engine they are about, and a folder no engine made is not made', t => {
  const root = scratch(t);
  const demo = join(root, 'data');
  const real = join(root, 'data-real');
  mkdirSync(demo);
  mkdirSync(real);
  watchdogFiles(demo).log('Demo restart 1 of 3');
  watchdogFiles(real).log('Real restart 1 of 3');
  watchdogFiles(real).halt('three restarts within an hour');
  assert.match(readFileSync(join(demo, 'watchdog.log'), 'utf8'), /^\d{4}-\d\d-\d\dT[\d:.]+Z Demo restart 1 of 3\n$/);
  assert.match(readFileSync(join(real, 'watchdog.log'), 'utf8'), /^\S+ Real restart 1 of 3\n$/);
  assert.equal(existsSync(join(demo, 'HALT')), false);
  assert.match(readFileSync(join(real, 'HALT'), 'utf8'), /three restarts within an hour/);

  const never = join(root, 'cli-real');
  watchdogFiles(never).log('Watching');
  assert.equal(existsSync(never), false);
});

test('a HALT file already in the folder keeps its own words', t => {
  const root = scratch(t);
  writeFileSync(join(root, 'HALT'), 'Switched on by hand.\n');
  watchdogFiles(root).halt('three restarts within an hour');
  assert.equal(readFileSync(join(root, 'HALT'), 'utf8'), 'Switched on by hand.\n');
});

test('a HALT path that is a link to nothing is refused, since the engine reads it as HALT off', { skip: process.platform === 'win32' && 'a symbolic link needs an administrator on Windows' }, t => {
  const root = scratch(t);
  symlinkSync(join(root, 'moved-away'), join(root, 'HALT'));
  assert.throws(() => watchdogFiles(root).halt('three restarts within an hour'), /HALT is a link to nothing/);
});

test('the restarts kept in the data folder are read back by their age, a time after now counts as now, and a record that is not a list of times is refused', t => {
  const root = scratch(t);
  const files = watchdogFiles(root);
  assert.deepEqual(files.keptRestarts(), []);
  const now = Date.parse('2026-12-07T14:45:00.000Z');
  files.keepRestarts([1_500_000, 120_000], now);
  assert.equal(readFileSync(join(root, 'watchdog-restarts.json'), 'utf8'), '["2026-12-07T14:20:00.000Z","2026-12-07T14:43:00.000Z"]\n');
  assert.deepEqual(files.keptRestarts(now + 60_000), [1_560_000, 180_000]);
  // A clock set back by 10 minutes since the second was kept.
  assert.deepEqual(files.keptRestarts(now - 600_000), [900_000, 0]);
  writeFileSync(join(root, 'watchdog-restarts.json'), '["2026-12-07T14:20:00.000Z","2026-12-');
  assert.throws(() => files.keptRestarts(now), SyntaxError);
  writeFileSync(join(root, 'watchdog-restarts.json'), '{"restarts":2}\n');
  assert.throws(() => files.keptRestarts(now), /watchdog-restarts\.json does not hold a list of times/);
});

test('the London day turns at London midnight, in summer time too', () => {
  assert.equal(londonDay(Date.parse('2026-12-07T23:59:00.000Z')), '2026-12-07');
  assert.equal(londonDay(Date.parse('2026-12-08T00:00:00.000Z')), '2026-12-08');
  // 23:30 UTC on 7 July is 00:30 British Summer Time on 8 July.
  assert.equal(londonDay(Date.parse('2026-07-07T23:30:00.000Z')), '2026-07-08');
});

test('the engine is in session while London or New York is in its regular hours', () => {
  // London opens at 08:00 and New York closes at 16:00, 21:00 in London in December.
  assert.equal(inEngineSession(Date.parse('2026-12-07T07:59:00.000Z')), false);
  assert.equal(inEngineSession(Date.parse('2026-12-07T08:00:00.000Z')), true);
  assert.equal(inEngineSession(Date.parse('2026-12-07T20:59:00.000Z')), true);
  assert.equal(inEngineSession(Date.parse('2026-12-07T21:00:00.000Z')), false);
  assert.equal(inEngineSession(Date.parse('2026-12-05T12:00:00.000Z')), false, 'a Saturday');
  assert.equal(inEngineSession(Date.parse('2026-12-25T15:00:00.000Z')), false, 'Christmas Day');
});

test('the notification names the engine, the restart count and, on the third, that HALT is on', () => {
  assert.deepEqual(restartNotice('Demo', 1, false), {
    title: 'agent-trader Demo engine restarting',
    body: 'No heartbeat for 2 minutes. Restart 1 of 3 within an hour, on the same account, data folder and port.',
  });
  assert.deepEqual(restartNotice('Real', 3, true), {
    title: 'agent-trader Real engine restarting',
    body: 'No heartbeat for 2 minutes. Restart 3 of 3 within an hour: HALT is now on and the engine is not restarted again.',
  });
});
