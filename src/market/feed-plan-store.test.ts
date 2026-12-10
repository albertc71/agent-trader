import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openPlannerStore } from '../planner/store.ts';
import { TIINGO_PRODUCTS } from './clearance.ts';
import type { SessionPlan } from '../planner/schema.ts';

const base: SessionPlan = {
  version: 'tradingagents-v0.7.1', date: '2026-12-07', market: 'us', generatedAt: '2026-12-07T14:00:00.000Z',
  trigger: 'manual', mode: 'jev-only', marketView: 'Generated view', noTradeReasons: [], stocks: {}, ratings: {},
  usage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0, calls: 0 },
};

test('approved licensed-feed plan: a switch generation never reuses a legacy or earlier feed plan', () => {
  const store = openPlannerStore(':memory:');
  try {
    store.savePlan(base);
    assert.equal(store.latestFeedPlanEntry(base.date, 'new-generation'), null);
    store.savePlan({ ...base, marketProvenance: { source: 'tiingo', generation: 'old-generation', datasets: ['daily-bars', 'five-minute-bars', 'latest-price', 'company-news'], products: TIINGO_PRODUCTS } });
    assert.equal(store.latestFeedPlanEntry(base.date, 'new-generation'), null);
    store.savePlan({ ...base, marketProvenance: { source: 'tiingo', generation: 'new-generation', datasets: ['daily-bars'], products: TIINGO_PRODUCTS } });
    assert.equal(store.latestFeedPlanEntry(base.date, 'new-generation'), null);
    store.savePlan({ ...base, marketProvenance: { source: 'tiingo', generation: 'new-generation', datasets: ['daily-bars', 'five-minute-bars', 'latest-price', 'company-news'], products: { ...TIINGO_PRODUCTS, 'five-minute-bars': 'tiingo-iex' } } });
    assert.equal(store.latestFeedPlanEntry(base.date, 'new-generation'), null);
    const seq = store.savePlan({ ...base, marketProvenance: { source: 'tiingo', generation: 'new-generation', datasets: ['daily-bars', 'five-minute-bars', 'latest-price', 'company-news'], products: TIINGO_PRODUCTS } });
    store.savePlan(base);
    assert.equal(store.latestFeedPlanEntry(base.date, 'new-generation')?.seq, seq);
    assert.equal(store.latestFeedPlanEntry(base.date, 'new-generation', [], undefined, 'scheduled'), null);
    const scheduled = store.savePlan({ ...base, trigger: 'scheduled', marketProvenance: { source: 'tiingo', generation: 'new-generation', datasets: ['daily-bars', 'five-minute-bars', 'latest-price', 'company-news'], products: TIINGO_PRODUCTS } });
    store.savePlan({ ...base, marketProvenance: { source: 'tiingo', generation: 'new-generation', datasets: ['daily-bars', 'five-minute-bars', 'latest-price', 'company-news'], products: TIINGO_PRODUCTS } });
    assert.equal(store.latestFeedPlanEntry(base.date, 'new-generation', [], undefined, 'scheduled')?.seq, scheduled);
    assert.equal(store.latestFeedPlanEntry(base.date, 'new-generation', ['ACME'], undefined, 'scheduled'), null);
  } finally { store.close(); }
});
