import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setDeploymentBinding } from './deployment-binding-store.ts';
import { requireFeedStorageEntitlement } from './feed-storage-entitlement.ts';
import { setFeedPolicy } from './feed-policy.ts';
import { openFeedCopyRegistry } from './feed-copy-registry.ts';

test('approved licensed feed: durable storage needs recorded rights for the matching Tiingo account', () => {
  const dir = mkdtempSync(join(tmpdir(), 'feed-storage-rights-'));
  try {
    setFeedPolicy(dir, 'tiingo');
    assert.throws(() => requireFeedStorageEntitlement(dir, 'generated-key'), /entitlement/);
    assert.throws(() => setDeploymentBinding(dir, 'tiingo', 'starter', 'generated-key', 'published starter terms'), /paid account/);
    setDeploymentBinding(dir, 'tiingo', 'power', 'generated-key', 'generated written storage evidence');
    assert.throws(() => requireFeedStorageEntitlement(dir, 'other-generated-key'), /does not match/);
    assert.doesNotThrow(() => requireFeedStorageEntitlement(dir, 'generated-key'));
    assert.throws(() => setDeploymentBinding(dir, 'tiingo', 'power', 'other-account-key', 'other account evidence'), /completed local purge/);
    setDeploymentBinding(dir, 'tiingo', 'power', 'rotated-key', 'generated written storage evidence');
    assert.doesNotThrow(() => requireFeedStorageEntitlement(dir, 'rotated-key'));
    setFeedPolicy(dir, 'legacy');
    setFeedPolicy(dir, 'tiingo');
    assert.throws(() => requireFeedStorageEntitlement(dir, 'rotated-key'), /entitlement/);
    assert.throws(() => setDeploymentBinding(dir, 'tiingo', 'power', 'other-account-key', 'other account evidence'), /completed local purge/);
    openFeedCopyRegistry(dir).purge();
    setFeedPolicy(dir, 'legacy');
    setFeedPolicy(dir, 'tiingo');
    assert.throws(() => requireFeedStorageEntitlement(dir, 'rotated-key'), /entitlement/);
    assert.throws(() => requireFeedStorageEntitlement(dir, 'other-account-key'), /does not match/);
    setDeploymentBinding(dir, 'tiingo', 'power', 'other-account-key', 'other account evidence');
    assert.doesNotThrow(() => requireFeedStorageEntitlement(dir, 'other-account-key'));
    assert.throws(() => setDeploymentBinding(dir, 'tiingo', 'power', 'third-account-key', 'third account evidence'), /completed local purge/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
