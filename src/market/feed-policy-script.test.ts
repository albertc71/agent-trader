import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openFeedCopyRegistry } from './feed-copy-registry.ts';

test('approved licensed-feed plan: each engine starts on legacy and Tiingo selection is disabled after purge', () => {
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
    openFeedCopyRegistry(dir).purge();
    const afterPurge = run('tiingo');
    assert.notEqual(afterPurge.status, 0);
    assert.match(afterPurge.stderr, /disabled after purge/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
