import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setFeedPolicy } from './feed-policy.ts';
import { openFeedCopyRegistry } from './feed-copy-registry.ts';
import { openPlannerStore } from '../planner/store.ts';
import { TIINGO_PRODUCTS } from './clearance.ts';
import { setDeploymentBinding } from './deployment-binding-store.ts';

test('approved licensed-feed plan: showing a tag-only plan refuses an unsigned forged record', () => {
  const dir = mkdtempSync(join(tmpdir(), 'feed-plan-show-'));
  try {
    const policy = setFeedPolicy(dir, 'tiingo');
    setDeploymentBinding(dir, 'tiingo', 'power', 'generated-key', 'generated storage evidence');
    const loader = join(tmpdir(), `feed-keyring-${process.pid}-${Date.now()}.mjs`);
    const standIn = 'export class Entry { getPassword() { return "generated-key"; } }';
    writeFileSync(loader, `import { registerHooks } from 'node:module';\nregisterHooks({ resolve(specifier, context, next) { if (specifier === '@napi-rs/keyring') return { url: ${JSON.stringify('data:text/javascript,' + encodeURIComponent(standIn))}, shortCircuit: true }; return next(specifier, context); } });\n`);
    const registry = openFeedCopyRegistry(dir);
    const plans = openPlannerStore(registry.registerSqlite('planner.sqlite'));
    try {
      plans.savePlan({ version: 'tradingagents-v0.7.1', date: '2026-12-07', market: 'us', generatedAt: '2026-12-07T14:35:00.000Z',
        trigger: 'manual', mode: 'claude-api', marketView: 'Generated view', noTradeReasons: [], stocks: {}, ratings: {},
        marketProvenance: { source: 'tiingo', generation: policy.generation!, datasets: ['daily-bars', 'five-minute-bars', 'latest-price', 'company-news'], products: TIINGO_PRODUCTS },
        usage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0, calls: 0 } });
    } finally { plans.close(); }
    const invoke = (args: string[]) => spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', '--allow-fs-write=*', '--allow-addons', '--import', pathToFileURL(loader).href, 'scripts/plan.ts', ...args, '--data', dir, '--now', '2026-12-07T14:05:00.000Z'], { encoding: 'utf8' });
    try {
      const run = invoke(['show']);
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stdout, /No source-matched US plan is saved/);
      assert.equal(registry.list().some(path => path.startsWith('output/plan-')), false);
      const partial = invoke(['run', '--trigger', 'scheduled', '--symbol', 'AAPL']);
      assert.notEqual(partial.status, 0);
      assert.match(partial.stderr, /Scheduled licensed US planning is not due/);
      registry.purge();
      const status = invoke(['status']);
      assert.equal(status.status, 0, status.stderr);
      assert.equal(JSON.parse(status.stdout).usDue, false);
    } finally { rmSync(loader, { force: true }); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
