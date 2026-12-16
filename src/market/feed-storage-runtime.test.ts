import { test, after } from 'node:test';
import https from 'node:https';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setFeedPolicy } from './feed-policy.ts';
import { openFeedCopyRegistry } from './feed-copy-registry.ts';
import { setDeploymentBinding } from './deployment-binding-store.ts';

let tiingoRequests = 0;
const originalRequest = https.request;
https.request = ((url: URL | string) => {
  if (String(url).startsWith('https://api.tiingo.com/')) tiingoRequests++;
  throw new Error('Network disabled in storage runtime test');
}) as typeof https.request;
after(() => { https.request = originalRequest; });
const standIn = 'export class Entry { getPassword() { return "generated-key"; } }';
const brokerStandIn = `import * as real from ${JSON.stringify(pathToFileURL(resolve('src/broker/adapters/etoro/broker.ts')).href)}; export const { parseCostQuote, parseCloseLookup, parseOpenLookup, parseTradeHistory } = real; export function createEtoroBroker(options) { return Object.freeze({ ...real.createEtoroBroker(options), portfolio: async () => ({ cashCents: 100000, positions: [], heldOrders: [] }), closedPositions: async () => [] }); }`;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@napi-rs/keyring') return { url: 'data:text/javascript,' + encodeURIComponent(standIn), shortCircuit: true };
    if (specifier === '../broker/adapters/etoro/broker.ts') return { url: 'data:text/javascript,' + encodeURIComponent(brokerStandIn), shortCircuit: true };
    return next(specifier, context);
  },
});
const { createRuntime } = await import('../loop/runtime.ts');
// The engine imports the key store module as it starts, not with runtime.ts, so the stand-in stays in
// place for every start below and no start reaches this computer's own key store.
after(() => hooks.deregister());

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

test('approved account-bound storage: absent or mismatched rights leave polling stopped and broker protection active', async () => {
  const root = mkdtempSync(join(tmpdir(), 'feed-rights-boundary-'));
  const dir = join(root, 'engine');
  tiingoRequests = 0;
  const start = () => createRuntime({ dataDir: dir, riskConfigPath: 'config/risk.json', plannerConfigPath: 'config/planner.json', llmConfigPath: 'config/llm.json', log: () => {} });
  try {
    setFeedPolicy(dir, 'tiingo');
    const missing = await start();
    try {
      missing.service.setFlatten(true, 'generated test');
      await missing.service.tick();
      assert.equal(missing.service.getState().flatten.on, true);
      assert.ok(missing.service.getState().status.lastTickAt);
      assert.equal(tiingoRequests, 0);
      assert.equal(existsSync(join(dir, 'feed-data', 'feed.sqlite')), false);
    } finally { await missing.close(); }
    setDeploymentBinding(dir, 'tiingo', 'power', 'old-generated-key', 'old account evidence');
    const registry = openFeedCopyRegistry(dir);
    const oldCopy = registry.register('old-cache.txt');
    writeFileSync(oldCopy, 'old account generated data');
    assert.throws(() => setDeploymentBinding(dir, 'tiingo', 'power', 'generated-key', 'replacement account evidence'), /completed local purge/);
    const mismatched = await start();
    try {
      await mismatched.service.tick();
      assert.equal(mismatched.service.getState().flatten.on, true);
      assert.equal(tiingoRequests, 0);
      assert.equal(existsSync(join(dir, 'feed-data', 'feed.sqlite')), false);
      assert.equal(readFileSync(oldCopy, 'utf8'), 'old account generated data');
    } finally { await mismatched.close(); }
    registry.purge();
    setFeedPolicy(dir, 'tiingo');
    setDeploymentBinding(dir, 'tiingo', 'power', 'generated-key', 'replacement account evidence');
    assert.equal(existsSync(oldCopy), false);
    const replacement = await start();
    try {
      assert.equal(existsSync(oldCopy), false);
      assert.equal(existsSync(join(dir, 'feed-data', 'feed.sqlite')), true);
      replacement.service.setFlatten(false, 'generated test');
      await replacement.service.tick();
      await replacement.service.flush();
      assert.ok(tiingoRequests > 0);
    }
    finally { await replacement.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('captain choice: restart keeps an interrupted or completed purge disabled until explicit reactivation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'feed-purge-runtime-'));
  const lines: string[] = [];
  const start = () => createRuntime({ dataDir: dir, riskConfigPath: 'config/risk.json', plannerConfigPath: 'config/planner.json', llmConfigPath: 'config/llm.json', log: line => lines.push(line) });
  try {
    const initial = setFeedPolicy(dir, 'tiingo');
    setDeploymentBinding(dir, 'tiingo', 'power', 'generated-key', 'generated account evidence');
    const registry = openFeedCopyRegistry(dir);
    const feed = join(dir, 'feed-data', 'feed.sqlite');
    const before = await start();
    try { assert.equal(existsSync(feed), true); }
    finally { await before.close(); }
    const unknown = join(dir, 'feed-data', 'unknown-copy');
    writeFileSync(unknown, 'generated backup');
    assert.throws(() => registry.purge(), /unregistered copy/);
    lines.length = 0;
    const interrupted = await start();
    try { assert.throws(() => setFeedPolicy(dir, 'tiingo')); }
    finally { await interrupted.close(); }
    assert.throws(() => setFeedPolicy(dir, 'tiingo'), /incomplete purge/);
    rmSync(unknown);
    registry.purge();
    lines.length = 0;
    const completed = await start();
    try { assert.equal(existsSync(feed), false); assert.equal(registry.isDisabled(), true); }
    finally { await completed.close(); }
    assert.equal(registry.isDisabled(), true);
    const reactivated = setFeedPolicy(dir, 'tiingo');
    assert.notEqual(reactivated.generation, initial.generation);
    setDeploymentBinding(dir, 'tiingo', 'power', 'generated-key', 'generated account evidence');
    const after = await start();
    try { assert.equal(registry.isDisabled(), false); assert.equal(existsSync(feed), true); }
    finally { await after.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
