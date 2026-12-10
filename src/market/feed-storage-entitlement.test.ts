import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setDeploymentBinding } from './deployment-binding-store.ts';
import { requireFeedStorageEntitlement } from './feed-storage-entitlement.ts';
import { setFeedPolicy } from './feed-policy.ts';

test('approved licensed feed: durable storage needs recorded rights for the matching Tiingo account', () => {
  const dir = mkdtempSync(join(tmpdir(), 'feed-storage-rights-'));
  try {
    setFeedPolicy(dir, 'tiingo');
    assert.throws(() => requireFeedStorageEntitlement(dir, 'generated-key'), /entitlement/);
    assert.throws(() => setDeploymentBinding(dir, 'tiingo', 'starter', 'generated-key', 'published starter terms'), /paid account/);
    setDeploymentBinding(dir, 'tiingo', 'power', 'generated-key', 'generated written storage evidence');
    assert.throws(() => requireFeedStorageEntitlement(dir, 'other-generated-key'), /does not match/);
    assert.doesNotThrow(() => requireFeedStorageEntitlement(dir, 'generated-key'));
    setFeedPolicy(dir, 'legacy');
    setFeedPolicy(dir, 'tiingo');
    assert.throws(() => requireFeedStorageEntitlement(dir, 'generated-key'), /entitlement/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
