import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFeedPolicy, setFeedPolicy } from './feed-policy.ts';
import { acquireEngineLock } from '../loop/engine-lock.ts';

test('approved licensed-feed plan: each engine starts switched off and a source change invalidates its generation', () => {
  const root = mkdtempSync(join(tmpdir(), 'feed-policy-'));
  try {
    const a = join(root, 'a'), b = join(root, 'b');
    assert.deepEqual(readFeedPolicy(a), { source: 'legacy', generation: null });
    const first = setFeedPolicy(a, 'tiingo');
    assert.equal(first.source, 'tiingo');
    assert.equal(readFeedPolicy(b).source, 'legacy');
    assert.deepEqual(setFeedPolicy(a, 'tiingo'), first);
    const off = setFeedPolicy(a, 'legacy');
    const again = setFeedPolicy(a, 'tiingo');
    assert.notEqual(off.generation, first.generation);
    assert.notEqual(again.generation, first.generation);
    assert.deepEqual(readFeedPolicy(a), again);
    const lock = acquireEngineLock(a);
    assert.throws(() => setFeedPolicy(a, 'legacy'), /Another trading engine/);
    lock.release();
    writeFileSync(join(a, 'feed-policy.json'), '{bad json');
    assert.throws(() => readFeedPolicy(a));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
