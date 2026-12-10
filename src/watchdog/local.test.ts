import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { watchdogFiles } from './local.ts';

test('approved watchdog plan: restart logs and HALT stay in the affected engine folder', () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-trader-watchdog-'));
  try {
    const demo = join(root, 'demo');
    const real = join(root, 'real');
    const demoFiles = watchdogFiles(demo);
    const realFiles = watchdogFiles(real);
    demoFiles.log('Demo restart');
    realFiles.log('Real restart');
    realFiles.halt();
    assert.match(readFileSync(join(demo, 'watchdog.log'), 'utf8'), /Demo restart/);
    assert.doesNotMatch(readFileSync(join(demo, 'watchdog.log'), 'utf8'), /Real restart/);
    assert.match(readFileSync(join(real, 'watchdog.log'), 'utf8'), /Real restart/);
    assert.equal(existsSync(join(demo, 'HALT')), false);
    assert.match(readFileSync(join(real, 'HALT'), 'utf8'), /Watchdog restart limit reached/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
