import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime } from '../loop/runtime.ts';

test('approved licensed-feed plan: an unreadable policy leaves the broker protection runtime available', async () => {
  const root = mkdtempSync(join(tmpdir(), 'feed-invalid-policy-'));
  const dir = join(root, 'data');
  const fixtures = join(root, 'fixtures.json');
  mkdirSync(dir);
  writeFileSync(join(dir, 'feed-policy.json'), '{invalid');
  writeFileSync(fixtures, JSON.stringify({ now: '2026-12-07T14:35:00.000Z', portfolio: { cashCents: 100000, positions: [], heldOrders: [] } }));
  const messages: string[] = [];
  try {
    const runtime = await createRuntime({ dataDir: dir, riskConfigPath: 'config/risk.json', plannerConfigPath: 'config/planner.json', llmConfigPath: 'config/llm.json', fixturesPath: fixtures, log: line => messages.push(line) });
    try {
      await runtime.service.tick();
      assert.ok(messages.some(line => line.includes('model calls and new buys are disabled')));
      assert.equal(runtime.service.getState().plans.us, null);
      assert.equal(runtime.service.getState().orders.recentIntents.length, 0);
    } finally { await runtime.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
