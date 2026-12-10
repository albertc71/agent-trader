import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { openFeedCopyRegistry } from './feed-copy-registry.ts';

test('approved licensed-feed plan: the purge command removes registered feed copies and retains safety state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'feed-purge-cli-'));
  const script = resolve('scripts/purge-tiingo.ts');
  const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args, '--data', dir], { encoding: 'utf8' });
  try {
    const registry = openFeedCopyRegistry(dir);
    const feed = registry.register('feed.sqlite');
    writeFileSync(feed, 'generated feed data');
    writeFileSync(join(dir, 'risk.sqlite'), 'preserved');
    const inventory = run('inventory');
    assert.equal(inventory.status, 0);
    assert.deepEqual(JSON.parse(inventory.stdout).copies, [{ name: 'feed.sqlite', registered: true }]);
    assert.notEqual(run('purge').status, 0);
    assert.equal(existsSync(feed), true);
    assert.equal(run('purge', '--confirm-purge').status, 0);
    assert.equal(existsSync(feed), false);
    assert.equal(readFileSync(join(dir, 'risk.sqlite'), 'utf8'), 'preserved');
    assert.equal(registry.isDisabled(), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
