import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openFeedCopyRegistry } from './feed-copy-registry.ts';

test('captain choice: switch Tiingo on and off, and re-enable only after a completed local purge', () => {
  const dir = mkdtempSync(join(tmpdir(), 'feed-policy-command-'));
  const run = (command: string) => spawnSync(process.execPath, [resolve('scripts/feed-policy.ts'), command, '--data', dir], { encoding: 'utf8' });
  try {
    assert.deepEqual(JSON.parse(run('show').stdout), { source: 'legacy', generation: null });
    const selected = run('tiingo');
    assert.equal(selected.status, 0, selected.stderr);
    const policy = JSON.parse(selected.stdout) as { source: string; generation: string };
    assert.equal(policy.source, 'tiingo');
    assert.match(policy.generation, /^[0-9a-f-]{36}$/);
    assert.deepEqual(JSON.parse(run('show').stdout), policy);
    const off = run('legacy');
    assert.equal(off.status, 0, off.stderr);
    const legacy = JSON.parse(off.stdout) as { source: string; generation: string };
    assert.equal(legacy.source, 'legacy');
    assert.notEqual(legacy.generation, policy.generation);
    const on = JSON.parse(run('tiingo').stdout) as { source: string; generation: string };
    assert.notEqual(on.generation, legacy.generation);
    const registry = openFeedCopyRegistry(dir);
    const stray = join(dir, 'feed-data', 'unregistered.csv');
    writeFileSync(stray, 'generated');
    assert.throws(() => registry.purge(), /unregistered copy/);
    const incomplete = run('tiingo');
    assert.notEqual(incomplete.status, 0);
    assert.match(incomplete.stderr, /incomplete purge/);
    rmSync(stray);
    registry.purge();
    assert.equal(registry.isDisabled(), true);
    const afterPurge = run('tiingo');
    assert.equal(afterPurge.status, 0, afterPurge.stderr);
    assert.notEqual(JSON.parse(afterPurge.stdout).generation, on.generation);
    assert.equal(registry.isDisabled(), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
