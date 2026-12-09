import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFeedPolicy } from './feed-policy.ts';
import { openFeedCopyRegistry } from './feed-copy-registry.ts';
import { openPlannerStore } from '../planner/store.ts';
import { TIINGO_PRODUCTS } from './clearance.ts';

test('approved licensed-feed plan: showing a source-matched plan writes a registered purgeable output', () => {
  const dir = mkdtempSync(join(tmpdir(), 'feed-plan-show-'));
  try {
    const policy = setFeedPolicy(dir, 'tiingo');
    const registry = openFeedCopyRegistry(dir);
    const plans = openPlannerStore(registry.registerSqlite('planner.sqlite'));
    try {
      plans.savePlan({ version: 'tradingagents-v0.7.1', date: '2026-12-07', market: 'us', generatedAt: '2026-12-07T14:35:00.000Z',
        trigger: 'manual', mode: 'claude-api', marketView: 'Generated view', noTradeReasons: [], stocks: {}, ratings: {},
        marketProvenance: { source: 'tiingo', generation: policy.generation!, datasets: ['daily-bars', 'five-minute-bars', 'latest-price', 'company-news'], products: TIINGO_PRODUCTS },
        usage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0, calls: 0 } });
    } finally { plans.close(); }
    const run = spawnSync(process.execPath, ['scripts/plan.ts', 'show', '--data', dir, '--now', '2026-12-07T14:35:00.000Z'], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const output = registry.list().find(path => path.startsWith('output/plan-'));
    assert.ok(output);
    assert.equal(JSON.parse(readFileSync(join(dir, 'feed-data', output), 'utf8')).marketView, 'Generated view');
    registry.purge();
    assert.throws(() => readFileSync(join(dir, 'feed-data', output), 'utf8'), /ENOENT/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
