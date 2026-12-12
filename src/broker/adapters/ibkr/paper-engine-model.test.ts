import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import type { Snapshot } from '../../../market/snapshot.ts';
import type { FeedDataset } from '../../../market/clearance.ts';
import { createGatewayStandIn } from './gateway-stand-in.ts';

// The test loader substitutes written stand-in clearances only in this isolated test process, so a feed-only run
// can reach a provider request; no real deployment is cleared.
const products = { 'five-minute-bars': 'tiingo-24x5-consolidated', 'daily-bars': 'tiingo-eod-composite', 'latest-price': 'tiingo-24x5-consolidated', 'company-news': 'tiingo-news' };
const clearances = Object.entries(products).flatMap(([dataset, product]) => ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'].map(model => ({ dataset, product, provider: 'anthropic-api', endpoint: 'https://api.anthropic.com/v1/messages', accountType: 'personal', model, accountEvidence: 'Generated account proof', evidence: 'Generated written clearance' })));
const hooks = registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (!url.endsWith('/market/clearance.ts')) return result;
    const source = typeof result.source === 'string' ? result.source : Buffer.from(result.source as ArrayBuffer).toString('utf8');
    const original = 'export const CLEARED_DEPLOYMENTS: readonly Clearance[] = Object.freeze([]);';
    if (!source.includes(original)) throw new Error('Stand-in clearance fixture no longer matches');
    return { ...result, source: source.replace(original, `export const CLEARED_DEPLOYMENTS: readonly Clearance[] = Object.freeze(${JSON.stringify(clearances)});`) };
  },
});
const [{ runSessionPlan }, { loadPlannerConfig }, { buildFeedSnapshot }, { openTiingoStore }, { tradingHours }, { makeDeploymentBindingRecord, verifyDeploymentBinding }, { openRiskStore }, { createSpendCap }, { loadRiskConfig }] = await Promise.all([
  import('../../../planner/agents.ts'), import('../../../planner/config.ts'), import('../../../market/feed-snapshot.ts'), import('../../../market/tiingo-store.ts'), import('../../../market/calendar.ts'),
  import('../../../market/deployment-binding.ts'), import('../../../risk/store.ts'), import('../../../risk/spend.ts'), import('../../../risk/config.ts'),
]);
hooks.deregister();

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

// One permitted provider route for both the control and the adverse cases: a stubbed transport that answers the
// planner's requests and records each body, so a refusal is shown by zero requests on the route that works.
function stubProvider(t: { after(fn: () => void): void }) {
  const requests: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const body = await request.text();
    requests.push(body);
    const parsed = JSON.parse(body);
    const isFinal = !!parsed.output_config?.format?.schema?.properties?.stocks;
    const text = isFinal ? { marketView: 'Generated view', noTradeReasons: [], stocks: { ACME: { rating: 'Buy', conviction: 0.8, thesis: 'Generated thesis', entryCondition: 'breakout_above_prior_high', invalidation: 'Generated invalidation', positionSharePct: 5 } } } : { summary: 'Generated report', keyPoints: [] };
    return new Response(JSON.stringify({ id: 'generated', type: 'message', role: 'assistant', model: parsed.model, content: [{ type: 'text', text: JSON.stringify(text) }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 20 } }), { headers: { 'content-type': 'application/json' } });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  return requests;
}

// Rule: IBKR's contract ids, asks and executions never reach a model request; planning in the licensed-feed
// mode takes only feed snapshots and refuses any other source, whichever model route it would use.
test('Approved offline paper plan: IBKR-sourced snapshots never reach a model in switched planning', async t => {
  const { binding, datasets, feed, now, snapshot } = feedFixture();
  t.after(() => feed.close());
  const risk = openRiskStore(':memory:');
  t.after(() => risk.close());
  const requests = stubProvider(t);
  const spendCap = createSpendCap({ config: loadRiskConfig(), store: risk, now: () => now });
  const ib = createGatewayStandIn({ contracts: [{ conId: 265598, symbol: 'ACME', currency: 'USD', exchange: 'SMART' }] });
  const quote = await ib.gateway.quote(265598);
  let cases = 0;
  for (const mode of ['claude-api', 'claude-cli', 'providers', 'jev-only'] as const) {
    for (const trigger of ['scheduled', 'manual', 'jev-escalation'] as const) {
      for (const marker of [quote.conId, 987654321, 2147483647]) {
        const config = { ...loadPlannerConfig(), mode, fallbackToJev: true, jevFallbackCanPermitBuys: true };
        const fromIbkr = { symbol: 'ACME', market: 'US', instrumentId: marker, venue: 'ibkr', session: 'open', indicators: { price: marker } } as unknown as Snapshot;
        const licensedFeed = { binding, generation: 'generated-generation', datasets, snapshots: [snapshot] };
        // Alone, and mixed with the feed snapshot that would otherwise be permitted: both are refused before any request.
        for (const snapshots of [[fromIbkr], [fromIbkr, snapshot as unknown as Snapshot]]) {
          await assert.rejects(runSessionPlan({ config, market: 'us', trigger, snapshots, licensedFeed, apiKey: 'generated-key', spendCap, now: () => now }), /complete, current US feed snapshots/);
          cases++;
        }
      }
    }
  }
  assert.equal(cases, 72);
  assert.deepEqual(requests, [], 'the route that carries the feed-only control sent nothing for any IBKR-sourced input');
});

// the guard above is not a blanket refusal. The same planning run with only feed snapshots reaches a permitted provider request, and the request carries the feed's symbol and none of IBKR's identifiers.
test('Approved offline paper plan: switched planning with feed snapshots only sends a provider request with no IBKR identifier in it', async t => {
  const { binding, datasets, feed, now, snapshot } = feedFixture();
  t.after(() => feed.close());
  const risk = openRiskStore(':memory:');
  t.after(() => risk.close());
  const requests = stubProvider(t);
  const config = { ...loadPlannerConfig(), mode: 'claude-api' as const, fallbackToJev: false, jevFallbackCanPermitBuys: false };
  const spendCap = createSpendCap({ config: loadRiskConfig(), store: risk, now: () => now });
  const plan = await runSessionPlan({ config, market: 'us', trigger: 'scheduled', snapshots: [], apiKey: 'generated-key', spendCap, now: () => now, licensedFeed: { binding, generation: 'generated-generation', datasets, snapshots: [snapshot] } });
  assert.ok(requests.length > 0, 'a feed-only run reaches the provider');
  assert.ok(requests.some(body => body.includes('ACME')), 'the request names the feed symbol');
  assert.ok(requests.every(body => !body.includes('265598') && !body.includes('987654321')), 'no IBKR identifier is in any request');
  assert.equal(plan.marketProvenance?.source, 'tiingo');
});
