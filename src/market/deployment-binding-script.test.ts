import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { readDeploymentBinding } from './deployment-binding-store.ts';

test('approved licensed-feed plan: the account-binding command saves a fingerprint without printing the credential', () => {
  const dir = mkdtempSync(join(tmpdir(), 'feed-account-'));
  const key = 'generated-model-credential';
  try {
    const run = spawnSync(process.execPath, [resolve('scripts/bind-feed-account.ts'), '--data', dir, '--provider', 'typesafe', '--account-type', 'personal', '--account-evidence', 'Generated written account proof'],
      { encoding: 'utf8', env: { ...process.env, TYPESAFE_API_KEY: key } });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.includes(key), false);
    assert.equal(run.stderr.includes(key), false);
    assert.equal(readFileSync(join(dir, 'feed-deployment-bindings.json'), 'utf8').includes(key), false);
    assert.equal(readDeploymentBinding(dir, 'typesafe', key)?.accountType, 'personal');
    assert.throws(() => readDeploymentBinding(dir, 'typesafe', 'other-generated-key'), /does not match/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
