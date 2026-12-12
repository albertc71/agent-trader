import test from 'node:test';
import assert from 'node:assert/strict';
import { runSessionPlan } from '../../../planner/agents.ts';
import { loadPlannerConfig } from '../../../planner/config.ts';
import type { Snapshot } from '../../../market/snapshot.ts';
import { buildFeedSnapshot } from '../../../market/feed-snapshot.ts';
import { openTiingoStore } from '../../../market/tiingo-store.ts';
import { tradingHours } from '../../../market/calendar.ts';
import { makeDeploymentBindingRecord, verifyDeploymentBinding } from '../../../market/deployment-binding.ts';
import type { FeedDataset } from '../../../market/clearance.ts';
import { createGatewayStandIn } from './gateway-stand-in.ts';

function feedFixture() {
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
  return { binding, datasets, feed, at, now, snapshot };
}

// Rule: IBKR's contract ids, asks and executions never reach a model request; planning in the licensed-feed
// mode takes only feed snapshots and refuses any other source, whichever model route it would use.
test('Approved offline paper plan: IBKR-sourced snapshots never reach a model in switched planning', async () => {
  const { binding, datasets, feed, now, snapshot } = feedFixture();
  const ib = createGatewayStandIn({ contracts: [{ conId: 265598, symbol: 'ACME', currency: 'USD', exchange: 'SMART' }] });
  const quote = await ib.gateway.quote(265598);
  let sends = 0, cases = 0;
  try {
    for (const mode of ['claude-api', 'claude-cli', 'providers', 'jev-only'] as const) {
      for (const trigger of ['scheduled', 'manual', 'jev-escalation'] as const) {
        for (const marker of [quote.conId, 987654321, 2147483647]) {
          const config = { ...loadPlannerConfig(), mode, fallbackToJev: true, jevFallbackCanPermitBuys: true };
          const fromIbkr = { symbol: 'ACME', market: 'US', instrumentId: marker, venue: 'ibkr', session: 'open', indicators: { price: marker } } as unknown as Snapshot;
          await assert.rejects(runSessionPlan({ config, market: 'us', trigger, snapshots: [fromIbkr],
            licensedFeed: { binding, generation: 'generated-generation', datasets, snapshots: [snapshot] }, now: () => now,
            sendApi: async () => { sends++; throw new Error('unexpected model call'); } }), /complete, current US feed snapshots/);
          cases++;
        }
      }
    }
  } finally { feed.close(); }
  assert.equal(cases, 36);
  assert.equal(sends, 0);
});

// The guard above must not be a blanket refusal: the same planning run with only feed snapshots passes it and
// goes on to the model route, where this offline run has no model and stops.
test('Approved offline paper plan: switched planning with feed snapshots only passes the source guard (it stops at the model route, not the feed check)', async () => {
  const { binding, datasets, feed, now, snapshot } = feedFixture();
  let sends = 0;
  try {
    const config = { ...loadPlannerConfig(), mode: 'claude-api' as const, fallbackToJev: false, jevFallbackCanPermitBuys: false };
    await assert.rejects(runSessionPlan({ config, market: 'us', trigger: 'scheduled', snapshots: [],
      licensedFeed: { binding, generation: 'generated-generation', datasets, snapshots: [snapshot] }, now: () => now,
      sendApi: async () => { sends++; throw new Error('model route reached'); } }), error => { assert.doesNotMatch(String((error as Error).message), /complete, current US feed snapshots/); assert.match(String((error as Error).message), /no fallback was used/); return true; });
  } finally { feed.close(); }
  assert.equal(sends, 0);
});
