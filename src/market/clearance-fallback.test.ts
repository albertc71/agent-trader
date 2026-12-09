import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FeedClearanceError } from './clearance.ts';
import { runSessionPlan } from '../planner/agents.ts';
import { loadPlannerConfig } from '../planner/config.ts';
import type { buildFeedSnapshot } from './feed-snapshot.ts';
import type { Snapshot } from './snapshot.ts';
import { makeDeploymentBindingRecord, verifyDeploymentBinding } from './deployment-binding.ts';

const binding = verifyDeploymentBinding(makeDeploymentBindingRecord('anthropic-api', 'personal', 'stand-in-key', 'Generated account proof'), 'stand-in-key');

test('approved licensed-feed plan: a wrapped clearance refusal never falls back to a buy-permitting plan', async () => {
  const config = { ...loadPlannerConfig(), mode: 'claude-cli' as const, fallbackToJev: true, jevFallbackCanPermitBuys: true };
  const refusal = new FeedClearanceError('Feed destination is not cleared');
  await assert.rejects(runSessionPlan({ config, market: 'us', trigger: 'manual', snapshots: [], claudeProgram: null, checkCliState: async () => { throw new Error('SDK connection refused', { cause: refusal }); } }), error => error instanceof Error && error.cause === refusal);
});

test('approved licensed-feed plan: missing feed provenance is denied before a CLI program runs', async () => {
  const config = { ...loadPlannerConfig(), mode: 'claude-cli' as const, fallbackToJev: true, jevFallbackCanPermitBuys: true };
  let checked = false;
  await assert.rejects(runSessionPlan({ config, market: 'us', trigger: 'manual', snapshots: [], licensedFeed: { binding, generation: 'test-generation', datasets: ['daily-bars'], snapshots: [] }, checkCliState: async () => { checked = true; throw new Error('unexpected'); } }), /requires complete, current US feed snapshots/);
  assert.equal(checked, false);
  const forged = { source: 'tiingo', ready: true, news: [], at: new Date().toISOString() } as unknown as ReturnType<typeof buildFeedSnapshot>;
  await assert.rejects(runSessionPlan({ config, market: 'us', trigger: 'manual', snapshots: [], licensedFeed: { binding, generation: 'test-generation', datasets: ['daily-bars', 'five-minute-bars', 'latest-price', 'company-news'], snapshots: [forged] }, checkCliState: async () => { checked = true; throw new Error('unexpected'); } }), /requires complete, current US feed snapshots/);
  assert.equal(checked, false);
  const brokerSnapshot = { symbol: 'ACME', market: 'US', instrumentId: 101, session: 'open', indicators: { price: 99 } } as unknown as Snapshot;
  await assert.rejects(runSessionPlan({ config, market: 'us', trigger: 'manual', snapshots: [brokerSnapshot], licensedFeed: { binding, generation: 'test-generation', datasets: ['daily-bars', 'five-minute-bars', 'latest-price', 'company-news'], snapshots: [forged] }, checkCliState: async () => { checked = true; throw new Error('unexpected'); } }), /requires complete, current US feed snapshots/);
  assert.equal(checked, false);
});
