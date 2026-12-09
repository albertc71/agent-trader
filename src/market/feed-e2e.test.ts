import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrokerAdapter } from '../broker/adapter.ts';

// The test loader substitutes written stand-in clearances only in this isolated test process.
const products = { 'five-minute-bars': 'tiingo-24x5-consolidated', 'daily-bars': 'tiingo-eod-composite', 'latest-price': 'tiingo-24x5-consolidated', 'company-news': 'tiingo-news' };
const clearances = Object.entries(products).flatMap(([dataset, product]) => [
  ...['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'].map(model => ({ dataset, product, provider: 'anthropic-api', endpoint: 'https://api.anthropic.com/v1/messages', accountType: 'personal', model, accountEvidence: 'Generated account proof', evidence: 'Generated written clearance' })),
  { dataset, product, provider: 'typesafe', endpoint: 'https://api.typesafe.ai/v1/systemone', accountType: 'personal', model: 'jev-latest', accountEvidence: 'Generated account proof', evidence: 'Generated written clearance' },
]);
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

const [{ openTiingoStore }, { tradingHours }, { buildFeedSnapshot }, { runSessionPlan }, { loadPlannerConfig }, { openPlannerStore }, { openRiskStore }, { loadRiskConfig }, { createSpendCap }, { makeDeploymentBindingRecord, verifyDeploymentBinding }, { createJevClient, createJevScreener }, { feedNewsInput, feedChartInput }, { openFeedScreenStore }, { feedBuyEvidence }, { openMarketStore }, { buildSnapshot }, { createTradingService }, { openJevStore }, { openLoopStore }, { openJournal }, { ETORO_VENUE, etoroKey }] = await Promise.all([
  import('./tiingo-store.ts'), import('./calendar.ts'), import('./feed-snapshot.ts'), import('../planner/agents.ts'), import('../planner/config.ts'), import('../planner/store.ts'), import('../risk/store.ts'), import('../risk/config.ts'), import('../risk/spend.ts'), import('./deployment-binding.ts'), import('../jev/client.ts'), import('./feed-screen-input.ts'), import('./feed-screen-store.ts'), import('./feed-buy-evidence.ts'), import('./store.ts'), import('./snapshot.ts'), import('../loop/service.ts'), import('../jev/store.ts'), import('../loop/store.ts'), import('../orders/journal.ts'), import('../broker/adapters/etoro/venue.ts'),
]);
hooks.deregister();

test('approved licensed-feed plan: generated feed reaches only stand-in cleared models and a buy needs matching fresh screens', async t => {
  const feed = openTiingoStore(':memory:');
  const plans = openPlannerStore(':memory:');
  const risk = openRiskStore(':memory:');
  const screens = openFeedScreenStore(':memory:');
  const brokerStore = openMarketStore(':memory:');
  t.after(() => { brokerStore.close(); screens.close(); risk.close(); plans.close(); feed.close(); });
  const at = '2026-12-07T14:35:00.000Z';
  const now = new Date('2026-12-07T14:35:10.000Z');
  const daily: { fromDate: string; open: number; high: number; low: number; close: number; volume: number }[] = [];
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
  bars.push({ fromDate: '2026-12-07T14:30:00.000Z', open: 100, high: 104, low: 99, close: 103, volume: 500 });
  feed.putBars({ symbol: 'ACME', interval: 'daily', source: 'tiingo', askedAt: at, bars: daily }, at);
  feed.putBars({ symbol: 'ACME', interval: '5min', source: 'tiingo', askedAt: at, bars }, at);
  feed.putPrice({ symbol: 'ACME', source: 'tiingo', at, price: 103 }, at);
  feed.putNews('ACME', [{ id: 'generated-1', source: 'tiingo', headline: 'Generated company announcement', description: 'Generated summary', publishedAt: at }], at);
  const snapshot = buildFeedSnapshot(feed, 'ACME', now, new Date(at));
  assert.equal(snapshot.ready, true);

  const requests: { url: string; body: string }[] = [];
  let failJev = false;
  const originalFetch = globalThis.fetch;
  const previousLog = process.env.TYPESAFE_LOG_LEVEL;
  const previousAnthropicLog = process.env.ANTHROPIC_LOG;
  const logged: unknown[][] = [];
  const oldConsole = { debug: console.debug, info: console.info, warn: console.warn, error: console.error };
  for (const method of ['debug', 'info', 'warn', 'error'] as const) console[method] = (...args: unknown[]) => { logged.push(args); };
  process.env.TYPESAFE_LOG_LEVEL = 'debug';
  process.env.ANTHROPIC_LOG = 'debug';
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const body = await request.text();
    requests.push({ url: request.url, body });
    const parsed = JSON.parse(body);
    if (request.url === 'https://api.anthropic.com/v1/messages') {
      const isFinal = !!parsed.output_config?.format?.schema?.properties?.stocks;
      const text = isFinal ? { marketView: 'Generated view', noTradeReasons: [], stocks: { ACME: { rating: 'Buy', conviction: 0.8, thesis: 'Generated thesis', entryCondition: 'breakout_above_prior_high', invalidation: 'Generated invalidation', positionSharePct: 2 } } } : { summary: 'Generated report', keyPoints: [] };
      return new Response(JSON.stringify({ id: 'generated', type: 'message', role: 'assistant', model: parsed.model, content: [{ type: 'text', text: JSON.stringify(text) }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 20 } }), { headers: { 'content-type': 'application/json' } });
    }
    if (request.url === 'https://api.typesafe.ai/v1/systemone') {
      if (failJev) return new Response('{"error":"generated outage"}', { status: 503, headers: { 'content-type': 'application/json' } });
      const choice = (value: string) => ({ type: 'choice', choice: value, confidence: 0.9, probabilities: {} });
      const noul = (value: number) => ({ type: 'noul', noul: value });
      const answers = parsed.questions.entry_match ? { entry_match: noul(0.9), invalidated: noul(0.1) } : { ticker_forward: choice('ACME'), ticker_reversed: choice('ACME'), material: noul(0.5), direction: choice('neutral'), contradicts: noul(0.1), promo: noul(0.1), escalate: noul(0.1) };
      return new Response(JSON.stringify({ model: 'jev-latest', answers, usage: { input_tokens: 100, output_tokens: 10 } }), { headers: { 'content-type': 'application/json' } });
    }
    throw new Error('Unexpected network destination');
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    Object.assign(console, oldConsole);
    if (previousLog === undefined) delete process.env.TYPESAFE_LOG_LEVEL; else process.env.TYPESAFE_LOG_LEVEL = previousLog;
    if (previousAnthropicLog === undefined) delete process.env.ANTHROPIC_LOG; else process.env.ANTHROPIC_LOG = previousAnthropicLog;
  });
  const datasets = ['five-minute-bars', 'daily-bars', 'latest-price', 'company-news'] as const;
  const binding = (provider: string) => verifyDeploymentBinding(makeDeploymentBindingRecord(provider, 'personal', 'generated-key', 'Generated account proof'), 'generated-key');
  const budget = createSpendCap({ config: loadRiskConfig(), store: risk, now: () => now });
  const config = { ...loadPlannerConfig(), mode: 'claude-api' as const };
  const licensedFeed = { binding: binding('anthropic-api'), generation: 'generation-a', datasets, snapshots: [snapshot] };
  brokerStore.putInstrument('ACME', 987654321, null, at);
  const brokerSnapshot = buildSnapshot(brokerStore, { symbol: 'ACME', market: 'US' }, now);
  assert.equal(brokerSnapshot.instrumentId, 987654321);
  await assert.rejects(runSessionPlan({ config, market: 'us', trigger: 'manual', snapshots: [brokerSnapshot], store: plans, apiKey: 'generated-key', spendCap: budget, now: () => now, licensedFeed }), /complete, current US feed snapshots/);
  assert.equal(requests.length, 0);
  const plan = await runSessionPlan({ config, market: 'us', trigger: 'manual', snapshots: [], store: plans, apiKey: 'generated-key', spendCap: budget, now: () => now, licensedFeed });
  const seq = plans.latestFeedPlanEntry('2026-12-07', 'generation-a')!.seq;
  const planId = plan.marketProvenance!.planId!;
  const jev = createJevScreener({ client: createJevClient({ apiKey: 'generated-key', licensed: { binding: binding('typesafe'), datasets } }) });
  const news = await jev.screenNewsItem(feedNewsInput(snapshot, plan, 'generation-a', 'generated-1'), budget);
  const chartInput = feedChartInput(snapshot, plan, 'generation-a');
  const chart = await jev.screenChart(chartInput, budget);
  screens.saveNews('generation-a', planId, seq, 'ACME', 'generated-1', at, now.toISOString(), news);
  assert.throws(() => screens.saveNews('generation-a', planId, seq, 'ACME', 'different-id', at, now.toISOString(), news), /verified origin/);
  assert.throws(() => screens.saveNews('generation-b', planId, seq, 'ACME', 'generated-1', at, now.toISOString(), news), /verified origin/);
  assert.throws(() => screens.saveNews('generation-a', 'different-plan', seq, 'ACME', 'generated-1', at, now.toISOString(), news), /verified origin/);
  screens.saveChart('generation-a', planId, seq, 'ACME', at, now.toISOString(), chartInput, chart);
  const evidence = { store: feed, screens, plan, planSeq: seq, generation: 'generation-a', symbol: 'ACME', now, barEnd: new Date(at) };
  assert.ok(feedBuyEvidence(evidence));

  const legacyPlans = openPlannerStore(':memory:');
  const legacyJev = openJevStore(':memory:');
  const loop = openLoopStore(':memory:');
  const journal = openJournal(':memory:', () => now);
  const dir = mkdtempSync(join(tmpdir(), 'feed-service-'));
  let sentOrders = 0;
  const instrument = etoroKey(987654321);
  const broker: BrokerAdapter = {
    ...ETORO_VENUE,
    async portfolio() { return { cashCents: 1_000_000, heldOrders: [], positions: [] }; },
    async eligibility(symbols) { return symbols.map(symbol => ({ symbol, instrument, canOpen: true, canClose: true, allowOpenPosition: true, allowEntryOrders: true, fractionalUnits: true, maxUnits: 10000, minimumCents: 1000, allowedOrderQuantityType: 'All', unitsQuantityType: 'Fractional' })); },
    async open(_order, _request, guard) { guard?.(); sentOrders++; return { orderId: 12345 }; },
    async lookupOpen() { return { state: 'unknown' }; },
    async close() { throw new Error('No position to close'); },
    async lookupClose() { return { state: 'unknown' }; },
    async closedPositions() { return []; },
    async cancel() { return { accepted: true }; },
    async editStops() { return { accepted: true }; },
    async search() { return [{ instrumentId: 987654321, symbol: 'ACME', displayName: 'Generated', exchangeId: 1, isCurrentlyTradable: true, currentRate: 103 }]; },
    async instruments() { return [{ instrumentId: 987654321, symbol: 'ACME' }]; },
    async rates() { return [{ instrumentId: 987654321, ask: 103.2, bid: 103, lastExecution: 103.1, date: at }]; },
    async candles() { return { bars: [], rejected: 0 }; },
  };
  const service = createTradingService({ broker, riskStore: risk, marketStore: brokerStore, journal, jevStore: legacyJev, plannerStore: legacyPlans, loopStore: loop,
    riskConfig: loadRiskConfig(), plannerConfig: config, finnhub: null, edgar: null, jevScreener: jev, stocks: [{ symbol: 'ACME', market: 'US' }],
    haltFile: join(dir, 'HALT'), clock: { now: () => now.getTime(), sleep: async () => {} }, anthropicApiKey: 'generated-key',
    feedPolicy: { source: 'tiingo', generation: 'generation-a' }, feedPlanning: { store: feed, plans, binding: binding('anthropic-api') }, feedScreens: screens });
  try {
    await service.tick();
    await service.flush();
    await service.tick();
    await service.flush();
    await service.tick();
    assert.equal(sentOrders, 1);
    assert.equal(journal.recent()[0]?.state, 'accepted');
  } finally {
    await service.stop();
    await service.flush();
    journal.close(); loop.close(); legacyJev.close(); legacyPlans.close(); rmSync(dir, { recursive: true, force: true });
  }

  assert.equal(feedBuyEvidence({ ...evidence, generation: 'generation-b' }), null);
  feed.putNews('ACME', [{ id: 'generated-1', source: 'tiingo', headline: 'Corrected generated announcement', description: 'Generated summary', publishedAt: at }], '2026-12-07T14:35:05.000Z');
  assert.equal(feedBuyEvidence(evidence), null);
  feed.putNews('ACME', [{ id: 'generated-1', source: 'tiingo', headline: 'Generated company announcement', description: 'Generated summary', publishedAt: at }], '2026-12-07T14:35:06.000Z');
  assert.throws(() => screens.saveNews('generation-a', planId, seq, 'ACME', 'generated-1', '2026-12-07T14:35:06.000Z', now.toISOString(), news), /verified origin/);
  const revisedSnapshot = buildFeedSnapshot(feed, 'ACME', now, new Date(at));
  const revisedNews = await jev.screenNewsItem(feedNewsInput(revisedSnapshot, plan, 'generation-a', 'generated-1'), budget);
  screens.saveNews('generation-a', planId, seq, 'ACME', 'generated-1', '2026-12-07T14:35:06.000Z', now.toISOString(), revisedNews);
  assert.ok(feedBuyEvidence(evidence));
  feed.putPrice({ symbol: 'ACME', source: 'tiingo', at: '2026-12-07T14:35:07.000Z', price: 90 }, '2026-12-07T14:35:07.000Z');
  feed.putBars({ symbol: 'ACME', interval: '5min', source: 'tiingo', askedAt: '2026-12-07T14:35:07.000Z', bars: [{ fromDate: '2026-12-07T14:30:00.000Z', open: 100, high: 104, low: 89, close: 90, volume: 500 }] }, '2026-12-07T14:35:07.000Z');
  assert.equal(feedBuyEvidence(evidence), null);
  feed.putPrice({ symbol: 'ACME', source: 'tiingo', at: '2026-12-07T14:35:08.000Z', price: 103 }, '2026-12-07T14:35:08.000Z');
  feed.putBars({ symbol: 'ACME', interval: '5min', source: 'tiingo', askedAt: '2026-12-07T14:35:08.000Z', bars: [{ fromDate: '2026-12-07T14:30:00.000Z', open: 100, high: 104, low: 99, close: 103, volume: 500 }] }, '2026-12-07T14:35:08.000Z');
  assert.ok(feedBuyEvidence(evidence));
  feed.markDatasetRead('ACME', 'daily-bars', '2026-12-07T14:35:09.000Z', false);
  assert.equal(feedBuyEvidence(evidence), null);
  assert.ok(requests.some(request => request.url === 'https://api.anthropic.com/v1/messages'));
  assert.equal(requests.filter(request => request.url === 'https://api.typesafe.ai/v1/systemone').length, 5);
  failJev = true;
  const beforeFailure = requests.length;
  await assert.rejects(jev.screenNewsItem(feedNewsInput(snapshot, plan, 'generation-a', 'generated-1'), budget), /unavailable/);
  assert.equal(requests.length, beforeFailure + 1);
  assert.ok(requests.every(request => !request.body.includes('987654321')));
  assert.equal(JSON.stringify(logged).includes('Generated company announcement'), false);
  assert.equal(JSON.stringify(logged).includes('generated-key'), false);
});
