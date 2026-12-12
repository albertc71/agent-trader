import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openFeedCopyRegistry } from './feed-copy-registry.ts';
import { acquireEngineLock } from '../loop/engine-lock.ts';
import { watchdogFiles } from '../watchdog/local.ts';

test('approved licensed-feed plan: purge registered generated copies without deleting execution state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'feed-purge-'));
  try {
    const registry = openFeedCopyRegistry(dir);
    const db = registry.registerSqlite('feed.sqlite');
    const planner = registry.register('planner.sqlite');
    const output = registry.register('output/run.txt');
    const backup = registry.register('backups/feed.sqlite');
    for (const path of [db, `${db}-wal`, `${db}-shm`, `${db}-journal`, planner, output, backup]) writeFileSync(path, 'generated');
    const risk = join(dir, 'risk.sqlite');
    writeFileSync(risk, 'preserve execution state');
    const lock = acquireEngineLock(dir);
    assert.throws(() => registry.purge(), /Another trading engine/);
    assert.equal(registry.isDisabled(), false);
    assert.equal(existsSync(db), true);
    lock.release();
    const unregistered = join(dir, 'feed-data', 'unregistered.txt');
    writeFileSync(unregistered, 'unregistered');
    assert.throws(() => registry.purge(), /unregistered copy/);
    assert.equal(registry.isDisabled(), true);
    assert.throws(() => registry.register('new.sqlite'), /disabled after purge/);
    assert.equal(existsSync(db), true);
    assert.deepEqual(registry.inventory().find(entry => entry.name === 'unregistered.txt'), { name: 'unregistered.txt', registered: false });
    registry.registerExisting('unregistered.txt');
    assert.equal(registry.inventory().find(entry => entry.name === 'unregistered.txt')?.registered, true);
    const outsideBackup = join(dir, 'archive-copy');
    writeFileSync(outsideBackup, 'generated backup');
    assert.deepEqual(registry.inventory().find(entry => entry.name === '../archive-copy'), { name: '../archive-copy', registered: false });
    assert.throws(() => registry.purge(), /possible unregistered backup/);
    assert.equal(readFileSync(outsideBackup, 'utf8'), 'generated backup');
    assert.equal(existsSync(db), true);
    rmSync(outsideBackup);
    registry.purge();
    assert.equal(existsSync(unregistered), false);
    for (const path of [db, `${db}-wal`, `${db}-shm`, `${db}-journal`, planner, output, backup]) assert.equal(existsSync(path), false);
    assert.equal(readFileSync(risk, 'utf8'), 'preserve execution state');
    assert.deepEqual(registry.list(), []);
    registry.purge();
    assert.throws(() => registry.register('../risk.sqlite'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Intent: the engine watchdog keeps its log and its restarts of the past hour in the engine's data folder,
// and the desktop app keeps a HALT it owes there across closing the app; none stops the purge, and the
// purge leaves them.
test('the watchdog\'s log and restart record and a HALT the desktop app owes do not stop the purge', () => {
  const dir = mkdtempSync(join(tmpdir(), 'feed-purge-'));
  try {
    const registry = openFeedCopyRegistry(dir);
    const copy = registry.register('output/run.txt');
    writeFileSync(copy, 'generated');
    const files = watchdogFiles(dir);
    files.log('No heartbeat for 120 s: force-stopping the engine to start it again.');
    files.keepRestarts([120_000]);
    writeFileSync(files.haltOwedPath, 'HALT pressed at 2026-12-07T14:45:00.000Z; no engine has confirmed it yet.\n');
    registry.purge();
    assert.equal(existsSync(copy), false);
    assert.equal(existsSync(files.logPath), true);
    assert.equal(existsSync(files.restartsPath), true);
    assert.equal(existsSync(files.haltOwedPath), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
