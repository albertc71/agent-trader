import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireEngineLock } from '../loop/engine-lock.ts';
import { readDeploymentBinding, setDeploymentBinding } from './deployment-binding-store.ts';

test('approved licensed-feed plan: account bindings survive restart without saving credentials and cannot change during an engine run', () => {
  const dir = mkdtempSync(join(tmpdir(), 'feed-binding-'));
  try {
    const key = 'generated-secret-a';
    assert.equal(readDeploymentBinding(dir, 'typesafe', key), null);
    setDeploymentBinding(dir, 'typesafe', 'personal', key, 'Generated written account proof');
    const binding = readDeploymentBinding(dir, 'typesafe', key);
    assert.equal(binding?.accountType, 'personal');
    assert.equal(readFileSync(join(dir, 'feed-deployment-bindings.json'), 'utf8').includes(key), false);
    assert.throws(() => readDeploymentBinding(dir, 'typesafe', 'generated-secret-b'), /does not match/);
    const lock = acquireEngineLock(dir);
    try { assert.throws(() => setDeploymentBinding(dir, 'typesafe', 'other', key, 'Generated written account proof'), /lock/i); }
    finally { lock.release(); }
    assert.equal(readDeploymentBinding(dir, 'typesafe', key)?.accountType, 'personal');
    writeFileSync(join(dir, 'feed-deployment-bindings.json'), '{bad json');
    assert.throws(() => readDeploymentBinding(dir, 'typesafe', key), /invalid or unreadable/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
