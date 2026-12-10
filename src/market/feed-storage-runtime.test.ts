import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFeedPolicy } from './feed-policy.ts';
import { openFeedCopyRegistry } from './feed-copy-registry.ts';

const standIn = 'export class Entry { getPassword() { return "generated-key"; } }';
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@napi-rs/keyring') return { url: 'data:text/javascript,' + encodeURIComponent(standIn), shortCircuit: true };
    return next(specifier, context);
  },
});
const { createRuntime } = await import('../loop/runtime.ts');
hooks.deregister();

test('approved licensed feed: a valid-looking key without recorded storage rights starts no persistent feed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'feed-storage-runtime-'));
  const lines: string[] = [];
  try {
    setFeedPolicy(dir, 'tiingo');
    const runtime = await createRuntime({ dataDir: dir, riskConfigPath: 'config/risk.json', plannerConfigPath: 'config/planner.json', llmConfigPath: 'config/llm.json', log: line => lines.push(line) });
    try {
      assert.equal(existsSync(join(dir, 'feed-data', 'feed.sqlite')), false);
      assert.ok(lines.includes('Licensed feed polling is unavailable.'));
    } finally { await runtime.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('captain choice: restart keeps an interrupted or completed purge disabled until explicit reactivation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'feed-purge-runtime-'));
  const start = () => createRuntime({ dataDir: dir, riskConfigPath: 'config/risk.json', plannerConfigPath: 'config/planner.json', llmConfigPath: 'config/llm.json', log: () => {} });
  try {
    const initial = setFeedPolicy(dir, 'tiingo');
    const registry = openFeedCopyRegistry(dir);
    const feed = registry.register('feed.sqlite');
    writeFileSync(feed, 'generated feed');
    const unknown = join(dir, 'feed-data', 'unknown-copy');
    writeFileSync(unknown, 'generated backup');
    assert.throws(() => registry.purge(), /unregistered copy/);
    const interrupted = await start();
    try { assert.equal(registry.isDisabled(), true); assert.throws(() => setFeedPolicy(dir, 'tiingo')); }
    finally { await interrupted.close(); }
    assert.throws(() => setFeedPolicy(dir, 'tiingo'), /incomplete purge/);
    rmSync(unknown);
    registry.purge();
    const completed = await start();
    try { assert.equal(registry.isDisabled(), true); assert.equal(existsSync(feed), false); }
    finally { await completed.close(); }
    assert.equal(registry.isDisabled(), true);
    const reactivated = setFeedPolicy(dir, 'tiingo');
    assert.notEqual(reactivated.generation, initial.generation);
    const after = await start();
    try { assert.equal(registry.isDisabled(), false); assert.equal(existsSync(feed), false); }
    finally { await after.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
