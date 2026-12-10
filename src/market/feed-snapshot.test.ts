import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFeedSnapshot, isFeedSnapshot } from './feed-snapshot.ts';
import { openTiingoStore } from './tiingo-store.ts';
import { tradingHours } from './calendar.ts';
import { feedChartInput, feedNewsInput } from './feed-screen-input.ts';
import type { SessionPlan } from '../planner/schema.ts';
import { runSessionPlan } from '../planner/agents.ts';
import { loadPlannerConfig } from '../planner/config.ts';
import { TIINGO_PRODUCTS } from './clearance.ts';
import { makeDeploymentBindingRecord, verifyDeploymentBinding } from './deployment-binding.ts';

test('approved licensed-feed plan: feed snapshot is ready only with current generated inputs', async () => {
  const store = openTiingoStore(':memory:');
  try {
    const at = '2026-12-07T14:35:00.000Z';
    const now = new Date('2026-12-07T14:35:10Z');
    const end = new Date(at);
    store.putBars({ symbol: 'ACME', interval: 'daily', source: 'tiingo', askedAt: at, bars: [{ fromDate: '2026-12-04T00:00:00.000Z', open: 99, high: 102, low: 98, close: 100, volume: 5000 }] }, at);
    store.putBars({ symbol: 'ACME', interval: '5min', source: 'tiingo', askedAt: at, bars: [{ fromDate: '2026-12-07T14:30:00.000Z', open: 100, high: 102, low: 99, close: 101, volume: 500 }] }, at);
    store.putPrice({ symbol: 'ACME', source: 'tiingo', at, price: 101 }, at);
    assert.equal(buildFeedSnapshot(store, 'ACME', now, end).ready, false);
    store.putNews('ACME', [], at);
    assert.equal(buildFeedSnapshot(store, 'ACME', now, end).ready, false);
    const daily = [];
    for (let day = Date.parse('2026-12-04T00:00:00Z'); daily.length < 300; day -= 86_400_000) {
      const date = new Date(day).toISOString().slice(0, 10);
      if (tradingHours('US', date)) daily.push({ fromDate: `${date}T00:00:00.000Z`, open: 99, high: 102, low: 98, close: 100, volume: 5000 });
    }
    store.putBars({ symbol: 'ACME', interval: 'daily', source: 'tiingo', askedAt: at, bars: daily }, at);
    const history = [];
    let sessions = 0;
    for (let day = Date.parse('2026-12-04T00:00:00Z'); sessions < 20; day -= 86_400_000) {
      const date = new Date(day).toISOString().slice(0, 10);
      const hours = tradingHours('US', date);
      if (!hours) continue;
      sessions++;
      for (let minute = hours.open; minute < hours.close; minute += 5) {
        const time = new Date(day + (minute + 300) * 60_000).toISOString();
        history.push({ fromDate: time, open: 100, high: 102, low: 99, close: 101, volume: 500 });
      }
    }
    store.putBars({ symbol: 'ACME', interval: '5min', source: 'tiingo', askedAt: at, bars: history }, at);
    const snapshot = buildFeedSnapshot(store, 'ACME', now, end);
    assert.equal(snapshot.ready, true);
    assert.equal(snapshot.source, 'tiingo');
    assert.equal(isFeedSnapshot(snapshot), true);
    assert.equal(isFeedSnapshot({ ...snapshot }), false);
    assert.equal(Object.isFrozen(snapshot.indicators), true);
    store.markDatasetRead('ACME', 'daily-bars', '2026-12-07T14:35:05.000Z', false);
    assert.equal(buildFeedSnapshot(store, 'ACME', now, end).ready, false);
    assert.equal(snapshot.indicators.priorClose, 100);
    assert.deepEqual(snapshot.news, []);
    assert.equal('instrumentId' in snapshot, false);
    store.markDatasetRead('ACME', 'daily-bars', '2026-12-07T14:35:06.000Z', true);
    store.putNews('ACME', [{ id: 'generated-1', source: 'tiingo', headline: 'Generated company news', description: 'Generated summary', publishedAt: at }], at);
    const fresh = buildFeedSnapshot(store, 'ACME', now, end);
    const plan: SessionPlan = {
      version: 'tradingagents-v0.7.1', date: '2026-12-07', market: 'us', generatedAt: at, trigger: 'manual', mode: 'claude-api', marketView: 'Generated', noTradeReasons: [],
      stocks: { ACME: { symbol: 'ACME', rating: 'Buy', conviction: 0.8, thesis: 'Generated thesis', entryCondition: 'breakout_above_prior_high', invalidation: 'Generated invalidation', positionSharePct: 2 } },
      ratings: { ACME: 'Buy' }, usage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0, calls: 0 },
      marketProvenance: { source: 'tiingo', generation: 'generation-a', datasets: ['five-minute-bars', 'daily-bars', 'latest-price', 'company-news'], products: TIINGO_PRODUCTS },
    };
    assert.throws(() => feedNewsInput(fresh, plan, 'generation-a', 'generated-1'), /source-matched plan/);
    assert.throws(() => feedChartInput(fresh, plan, 'generation-a'), /source-matched plan/);
    const config = { ...loadPlannerConfig(), mode: 'claude-api' as const, fallbackToJev: true, jevFallbackCanPermitBuys: true };
    await assert.rejects(runSessionPlan({ config, market: 'us', trigger: 'manual', snapshots: [], now: () => now, licensedFeed: { binding: verifyDeploymentBinding(makeDeploymentBindingRecord('anthropic-api', 'personal', 'stand-in-key', 'Generated account proof'), 'stand-in-key'), generation: 'generation-a', datasets: plan.marketProvenance!.datasets, snapshots: [fresh] } }), /no fallback was used/);
    assert.equal(buildFeedSnapshot(store, 'ACME', new Date('2026-12-07T14:36:00Z'), end).ready, false);
    store.putBars({ symbol: 'BETA', interval: 'daily', source: 'tiingo', askedAt: at, bars: daily }, at);
    store.putBars({ symbol: 'BETA', interval: '5min', source: 'tiingo', askedAt: at, bars: history.slice(1) }, at);
    store.putBars({ symbol: 'BETA', interval: '5min', source: 'tiingo', askedAt: at, bars: [{ fromDate: '2026-12-07T14:30:00.000Z', open: 100, high: 102, low: 99, close: 101, volume: 500 }] }, at);
    store.putPrice({ symbol: 'BETA', source: 'tiingo', at, price: 101 }, at);
    store.putNews('BETA', [], at);
    assert.equal(buildFeedSnapshot(store, 'BETA', now, end).ready, false);
  } finally { store.close(); }
});
