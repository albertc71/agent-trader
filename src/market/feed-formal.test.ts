import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requireClearance, TIINGO_PRODUCTS } from './clearance.ts';
import type { Clearance, Deployment, FeedDataset } from './clearance.ts';
import { openFeedCopyRegistry } from './feed-copy-registry.ts';
import { runSessionPlan } from '../planner/agents.ts';
import { loadPlannerConfig } from '../planner/config.ts';
import type { Snapshot } from './snapshot.ts';
import { buildFeedSnapshot } from './feed-snapshot.ts';
import { openTiingoStore } from './tiingo-store.ts';
import { tradingHours } from './calendar.ts';
import { makeDeploymentBindingRecord, verifyDeploymentBinding } from './deployment-binding.ts';
import { buyApprovalDecision } from './feed-policy.ts';
import { openRealStore } from '../real/store.ts';
import { boundApproval } from '../real/guard.ts';
import { etoroKey } from '../broker/adapters/etoro/venue.ts';

test('approved licensed-feed plan: bounded clearance check requires every deployment and product field', () => {
  const destination: Deployment = { provider: 'example', endpoint: 'https://example.invalid/v1', accountType: 'personal', accountEvidence: 'Generated account proof', model: 'generated-model' };
  const datasets: FeedDataset[] = ['five-minute-bars', 'daily-bars', 'latest-price', 'company-news'];
  const fields = ['provider', 'endpoint', 'accountType', 'accountEvidence', 'model', 'dataset', 'product', 'evidence'] as const;
  let cases = 0;
  for (const dataset of datasets) {
    const valid: Clearance = { ...destination, dataset, product: TIINGO_PRODUCTS[dataset], evidence: 'Generated written clearance' };
    for (let mask = 0; mask < 2 ** fields.length; mask++) {
      const candidate = { ...valid };
      for (const [bit, field] of fields.entries()) {
        if (!(mask & (1 << bit))) continue;
        if (field === 'dataset') candidate.dataset = datasets[(datasets.indexOf(dataset) + 1) % datasets.length];
        else if (field === 'evidence') candidate.evidence = ' ';
        else candidate[field] = `${candidate[field]}-different`;
      }
      if (mask === 0) assert.doesNotThrow(() => requireClearance(destination, [dataset], [candidate]));
      else assert.throws(() => requireClearance(destination, [dataset], [candidate]));
      cases++;
    }
  }
  assert.equal(cases, 1024);
});

test('approved licensed-feed plan: bounded broker-snapshot inputs never reach a model in switched planning', async () => {
  const binding = verifyDeploymentBinding(makeDeploymentBindingRecord('anthropic-api', 'personal', 'generated-key', 'Generated account proof'), 'generated-key');
  const datasets: FeedDataset[] = ['five-minute-bars', 'daily-bars', 'latest-price', 'company-news'];
  const feed = openTiingoStore(':memory:');
  const at = '2026-12-07T14:35:00.000Z';
  const now = new Date('2026-12-07T14:35:10.000Z');
  const daily = [];
  for (let day = Date.parse('2026-12-04T00:00:00Z'); daily.length < 300; day -= 86_400_000) {
    const date = new Date(day).toISOString().slice(0, 10);
    if (tradingHours('US', date)) daily.push({ fromDate: `${date}T00:00:00.000Z`, open: 99, high: 102, low: 98, close: 100, volume: 5000 });
  }
  const bars = [];
  let sessions = 0;
  for (let day = Date.parse('2026-12-04T00:00:00Z'); sessions < 20; day -= 86_400_000) {
    const hours = tradingHours('US', new Date(day).toISOString().slice(0, 10));
    if (!hours) continue;
    sessions++;
    for (let minute = hours.open; minute < hours.close; minute += 5) bars.push({ fromDate: new Date(day + (minute + 300) * 60_000).toISOString(), open: 100, high: 102, low: 99, close: 101, volume: 500 });
  }
  bars.push({ fromDate: '2026-12-07T14:30:00.000Z', open: 100, high: 102, low: 99, close: 101, volume: 500 });
  feed.putBars({ symbol: 'ACME', interval: 'daily', source: 'tiingo', askedAt: at, bars: daily }, at);
  feed.putBars({ symbol: 'ACME', interval: '5min', source: 'tiingo', askedAt: at, bars }, at);
  feed.putPrice({ symbol: 'ACME', source: 'tiingo', at, price: 101 }, at);
  feed.putNews('ACME', [], at);
  const snapshot = buildFeedSnapshot(feed, 'ACME', now, new Date(at));
  assert.equal(snapshot.ready, true);
  let sends = 0, cases = 0;
  try {
  for (const mode of ['claude-api', 'claude-cli', 'providers', 'jev-only'] as const) {
    for (const trigger of ['scheduled', 'manual', 'jev-escalation'] as const) {
      for (const marker of [101, 987654321, 2147483647]) {
        const config = { ...loadPlannerConfig(), mode, fallbackToJev: true, jevFallbackCanPermitBuys: true };
        const broker = { symbol: 'ACME', market: 'US', instrumentId: marker, session: 'open', indicators: { price: marker } } as unknown as Snapshot;
        await assert.rejects(runSessionPlan({ config, market: 'us', trigger, snapshots: [broker],
          licensedFeed: { binding, generation: 'generated-generation', datasets, snapshots: [snapshot] }, now: () => now,
          sendApi: async () => { sends++; throw new Error('unexpected model call'); } }), /complete, current US feed snapshots/);
        cases++;
      }
    }
  }
  assert.equal(cases, 36);
  assert.equal(sends, 0);
  } finally { feed.close(); }
});

test('approved source switch: bounded Real buy approvals cannot cross a source, generation, plan or scheduled decision', () => {
  const generations = ['9cbb2df2-f5e0-419c-b313-56d8c479b091', '8916222f-7125-4db1-9d2c-1dd70e1fe1cb'];
  const plans = ['67a578de-2f3c-4c50-92f5-34c06e4c99c1', 'f66d21af-b8ba-410d-a064-39b60a97eb2c'];
  const fires = ['every-check', '2026-12-07T14:35:00.000Z'];
  const decisions = fires.flatMap(fire => [buyApprovalDecision({ source: 'legacy', generation: null }, fire),
    ...generations.map(generation => buyApprovalDecision({ source: 'legacy', generation }, fire)),
    ...generations.flatMap(generation => plans.map(plan => buyApprovalDecision({ source: 'tiingo', generation }, fire, plan)))]);
  const now = new Date('2026-12-07T14:35:10.000Z');
  for (const [index, decision] of decisions.entries()) {
    const store = openRealStore(':memory:');
    try {
      const made = store.request(now, 600_000, { kind: 'buy', symbol: 'ACME', instrument: etoroKey(987654321), costCents: 4000, units: 0.3, limitRate: 103.2, decision });
      assert.ok(made);
      assert.equal(store.decide(now, made.approval.id, made.token, true, 'dashboard').ok, true);
      const approval = store.get(made.approval.id);
      for (const [other, target] of decisions.entries()) assert.equal(boundApproval(approval, target) !== null, index === other);
    } finally { store.close(); }
  }
  assert.equal(decisions.length, 14);
  assert.throws(() => buyApprovalDecision({ source: 'tiingo', generation: null }, fires[0], plans[0]));
  assert.throws(() => buyApprovalDecision({ source: 'tiingo', generation: generations[0] }, fires[0]));
});

test('approved licensed-feed plan: bounded purge removes every registered file combination without touching risk state', () => {
  const names = ['feed.sqlite', 'feed.sqlite-wal', 'feed.sqlite-shm', 'feed.sqlite-journal', 'planner.sqlite', 'jev.sqlite', 'backup.sqlite'];
  for (let mask = 0; mask < 2 ** names.length; mask++) {
    const dir = mkdtempSync(join(tmpdir(), 'feed-formal-'));
    try {
      const registry = openFeedCopyRegistry(dir);
      const copies = names.map(name => registry.register(name));
      for (const [i, path] of copies.entries()) if (mask & (1 << i)) writeFileSync(path, 'generated');
      const risk = join(dir, 'risk.sqlite');
      writeFileSync(risk, 'keep');
      registry.purge();
      for (const path of copies) assert.equal(existsSync(path), false, `mask ${mask}`);
      assert.equal(existsSync(risk), true, `mask ${mask}`);
      assert.equal(registry.isDisabled(), true, `mask ${mask}`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});
