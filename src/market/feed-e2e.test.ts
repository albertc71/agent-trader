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

const [{ openTiingoStore }, { tradingHours }, { buildFeedSnapshot }, { runSessionPlan }, { loadPlannerConfig }, { openPlannerStore }, { openRiskStore }, { loadRiskConfig }, { createSpendCap }, { makeDeploymentBindingRecord, verifyDeploymentBinding }, { createJevClient, createJevScreener }, { feedNewsInput, feedChartInput, feedFilingInput }, { openFeedScreenStore }, { feedBuyEvidence }, { openMarketStore }, { buildSnapshot }, { createTradingService }, { openJevStore }, { openLoopStore }, { openJournal }, { ETORO_VENUE, etoroKey }] = await Promise.all([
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
  const preOpen = openTiingoStore(':memory:');
  try {
    const preAt = '2026-12-07T14:00:00.000Z';
    preOpen.putBars({ symbol: 'ACME', interval: 'daily', source: 'tiingo', askedAt: preAt, bars: daily }, preAt);
    preOpen.putBars({ symbol: 'ACME', interval: '5min', source: 'tiingo', askedAt: preAt, bars }, preAt);
    preOpen.putPrice({ symbol: 'ACME', source: 'tiingo', at: preAt, price: 101 }, preAt);
    preOpen.putNews('ACME', [], preAt);
    const preSnapshot = buildFeedSnapshot(preOpen, 'ACME', new Date('2026-12-07T14:00:10.000Z'), new Date(preAt));
    assert.equal(preSnapshot.planningReady, true);
    assert.equal(preSnapshot.ready, false);
  } finally { preOpen.close(); }
  bars.push({ fromDate: '2026-12-07T14:30:00.000Z', open: 100, high: 104, low: 99, close: 103, volume: 500 });
  feed.putBars({ symbol: 'ACME', interval: 'daily', source: 'tiingo', askedAt: at, bars: daily }, at);
  feed.putBars({ symbol: 'ACME', interval: '5min', source: 'tiingo', askedAt: at, bars }, at);
  feed.putPrice({ symbol: 'ACME', source: 'tiingo', at, price: 103 }, at);
  feed.putNews('ACME', [{ id: 'generated-1', source: 'tiingo', headline: 'Generated company announcement', description: 'Generated summary', publishedAt: at }], at);
  brokerStore.putFiling({ accession: 'generated-filing', cik: 123456, symbol: 'ACME', form: '8-K', filedOn: '2026-12-07', acceptedAt: at, description: 'Generated public filing', url: 'https://www.sec.gov/example' }, at);
  const snapshot = buildFeedSnapshot(feed, 'ACME', now, new Date(at), false, brokerStore);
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
      const text = isFinal ? { marketView: 'Generated view', noTradeReasons: [], stocks: { ACME: { rating: 'Buy', conviction: 0.8, thesis: 'Generated thesis', entryCondition: 'breakout_above_prior_high', invalidation: 'Generated invalidation', positionSharePct: 5 } } } : { summary: 'Generated report', keyPoints: [] };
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
  brokerStore.putSessionFlag(987654321, true, 'search-tradable', at);
  const brokerSnapshot = buildSnapshot(brokerStore, { symbol: 'ACME', market: 'US' }, now);
  assert.equal(brokerSnapshot.instrumentId, 987654321);
  await assert.rejects(runSessionPlan({ config, market: 'us', trigger: 'manual', snapshots: [brokerSnapshot], store: plans, apiKey: 'generated-key', spendCap: budget, now: () => now, licensedFeed }), /complete, current US feed snapshots/);
  assert.equal(requests.length, 0);
  const plan = await runSessionPlan({ config, market: 'us', trigger: 'manual', snapshots: [], store: plans, apiKey: 'generated-key', spendCap: budget, now: () => now, licensedFeed });
  const { openFeedCopyRegistry } = await import('./feed-copy-registry.ts');
  const { openFeedPlanReceipts, isRestoredFeedPlan } = await import('./feed-plan-receipts.ts');
  const receiptDir = mkdtempSync(join(tmpdir(), 'feed-plan-receipt-'));
  try {
    const registry = openFeedCopyRegistry(receiptDir);
    const path = registry.registerSqlite('planner.sqlite');
    const signed = openPlannerStore(path, openFeedPlanReceipts(registry));
    const saved = signed.savePlan(plan);
    signed.close();
    const unsigned = openPlannerStore(path);
    const forgedSeq = unsigned.savePlan({ ...plan, marketView: 'forged' });
    unsigned.close();
    const { DatabaseSync } = await import('node:sqlite');
    const tamper = new DatabaseSync(path);
    try {
      tamper.prepare('INSERT INTO feed_plan_receipts SELECT ?, receipt FROM feed_plan_receipts WHERE plan_seq = ?').run(forgedSeq, saved);
    } finally { tamper.close(); }
    const reopened = openPlannerStore(path, openFeedPlanReceipts(registry));
    try {
      const restored = reopened.latestFeedPlanEntry('2026-12-07', 'generation-a');
      assert.equal(restored?.seq, saved);
      assert.equal(restored?.plan.marketView, plan.marketView);
      assert.equal(isRestoredFeedPlan(restored?.plan), true);
      assert.equal(reopened.latestFeedPlanEntry('2026-12-07', 'other-generation'), null);
    } finally { reopened.close(); }
    const { openRegisteredFeedScreenStore } = await import('./feed-screen-store.ts');
    const { feedPositionNewsInput, feedFilingInput } = await import('./feed-screen-input.ts');
    const savedScreens = openRegisteredFeedScreenStore(registry);
    const newsItem = feed.newsAt('ACME', now.toISOString())[0]!;
    try {
      savedScreens.savePositionThesis(plan, saved, 'generation-a', 'ACME', 123);
      assert.equal(savedScreens.claimNewsEffect('replan', newsItem), true);
      assert.equal(savedScreens.claimNewsEffect('replan', newsItem), false);
      assert.equal(savedScreens.claimNewsExit(newsItem, 'ACME', 123), true);
    } finally { savedScreens.close(); }
    const restoredScreens = openRegisteredFeedScreenStore(registry);
    try {
      const thesis = restoredScreens.positionThesis('generation-a', 'ACME', 123, '2026-12-07');
      assert.ok(thesis);
      assert.equal(restoredScreens.positionThesis('generation-a', 'ACME', 124, '2026-12-07'), null);
      assert.equal(restoredScreens.positionThesis('generation-a', 'ACME', 123, '2026-12-08'), null);
      assert.equal(restoredScreens.claimNewsEffect('replan', newsItem), false);
      assert.equal(restoredScreens.claimNewsExit(newsItem, 'ACME', 124), true);
      assert.equal(restoredScreens.claimNewsExit(newsItem, 'ACME', 123), true);
      restoredScreens.completeNewsExit(newsItem, 'ACME', 123);
      assert.equal(restoredScreens.claimNewsExit(newsItem, 'ACME', 123), false);
      assert.equal(restoredScreens.claimNewsExit(newsItem, 'BETA', 123), true);
      restoredScreens.completeNewsExit(newsItem, 'BETA', 123);
      assert.equal(restoredScreens.claimNewsExit(newsItem, 'BETA', 123), false);
      assert.equal(restoredScreens.claimNewsExit(newsItem, 'ACME', 124), true);
      restoredScreens.completeNewsExit(newsItem, 'ACME', 124);
      assert.equal(restoredScreens.claimNewsExit(newsItem, 'ACME', 124), false);
      const partial = openTiingoStore(':memory:');
      try {
        partial.putNews('ACME', [newsItem], now.toISOString());
        const snapshot = buildFeedSnapshot(partial, 'ACME', now, new Date('2026-12-07T14:35:00.000Z'));
        assert.equal(snapshot.ready, false);
        assert.equal(feedPositionNewsInput(snapshot, thesis, 'generation-a', newsItem.id).theses.ACME, thesis.thesis);
        assert.throws(() => feedPositionNewsInput(snapshot, { ...thesis }, 'generation-a', newsItem.id));
        const filingSnapshot = buildFeedSnapshot(partial, 'ACME', now, new Date('2026-12-07T14:35:00.000Z'), false, brokerStore);
        const filing = feedFilingInput(filingSnapshot, thesis, 'generation-a', 'generated-filing', 123456);
        assert.equal(filing.item.source, 'sec');
        assert.equal(filing.theses.ACME, thesis.thesis);
        assert.throws(() => feedFilingInput(filingSnapshot, thesis, 'generation-a', 'generated-filing', 123457));
      } finally { partial.close(); }
    } finally { restoredScreens.close(); }
    const corrupted = new DatabaseSync(path);
    try { corrupted.prepare('UPDATE session_plans SET data = ? WHERE seq = ?').run(JSON.stringify({ ...plan, marketView: 'altered' }), saved); }
    finally { corrupted.close(); }
    const checked = openPlannerStore(path, openFeedPlanReceipts(registry));
    try { assert.equal(checked.latestFeedPlanEntry('2026-12-07', 'generation-a'), null); }
    finally { checked.close(); }
    registry.purge();
  } finally { rmSync(receiptDir, { recursive: true, force: true }); }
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
  const evidence = { store: feed, publicStore: brokerStore, expectedCik: 123456, screens, plan, planSeq: seq, generation: 'generation-a', symbol: 'ACME', now, barEnd: new Date(at) };
  assert.equal(feedBuyEvidence(evidence), null);
  const filingResult = await jev.screenNewsItem(feedFilingInput(snapshot, plan, 'generation-a', 'generated-filing', 123456), budget);
  screens.saveNews('generation-a', planId, seq, 'ACME', 'sec:generated-filing', at, now.toISOString(), filingResult);
  assert.ok(feedBuyEvidence(evidence));

  const legacyPlans = openPlannerStore(':memory:');
  const legacyJev = openJevStore(':memory:');
  const loop = openLoopStore(':memory:');
  const journal = openJournal(':memory:', () => now);
  const dir = mkdtempSync(join(tmpdir(), 'feed-service-'));
  let sentOrders = 0, writeAttempts = 0, advanceDuringWrite = false;
  let rateTime = at;
  const instrument = etoroKey(987654321);
  const broker: BrokerAdapter = {
    ...ETORO_VENUE,
    async portfolio() { return { cashCents: 1_000_000, heldOrders: [], positions: [] }; },
    async eligibility(symbols) { return symbols.map(symbol => ({ symbol, instrument, canOpen: true, canClose: true, allowOpenPosition: true, allowEntryOrders: true, fractionalUnits: true, maxUnits: 10000, minimumCents: 1000, allowedOrderQuantityType: 'All', unitsQuantityType: 'Fractional' })); },
    async open(_order, _request, guard) {
      writeAttempts++;
      if (advanceDuringWrite) serviceNow = new Date('2026-12-07T14:50:00.000Z');
      guard?.(); sentOrders++; return { orderId: 12345 };
    },
    async lookupOpen() { return { state: 'unknown' }; },
    async close() { throw new Error('No position to close'); },
    async lookupClose() { return { state: 'unknown' }; },
    async closedPositions() { return []; },
    async cancel() { return { accepted: true }; },
    async editStops() { return { accepted: true }; },
    async search() { return [{ instrumentId: 987654321, symbol: 'ACME', displayName: 'Generated', exchangeId: 1, isCurrentlyTradable: true, currentRate: 103 }]; },
    async instruments() { return [{ instrumentId: 987654321, symbol: 'ACME' }]; },
    async rates() { return [{ instrumentId: 987654321, ask: 103.2, bid: 103, lastExecution: 103.1, date: rateTime }]; },
    async candles() { return { bars: [], rejected: 0 }; },
  };
  const preAt = '2026-12-07T14:00:00.000Z';
  feed.putBars({ symbol: 'ACME', interval: 'daily', source: 'tiingo', askedAt: preAt, bars: daily }, preAt);
  feed.putBars({ symbol: 'ACME', interval: '5min', source: 'tiingo', askedAt: preAt, bars: bars.slice(0, -1) }, preAt);
  feed.putPrice({ symbol: 'ACME', source: 'tiingo', at: preAt, price: 101 }, preAt);
  feed.putNews('ACME', [], preAt);
  let serviceNow = new Date('2026-12-07T14:00:10.000Z');
  const service = createTradingService({ broker, riskStore: risk, marketStore: brokerStore, journal, jevStore: legacyJev, plannerStore: legacyPlans, loopStore: loop,
    riskConfig: loadRiskConfig(), plannerConfig: config, finnhub: null, edgar: null, jevScreener: jev, stocks: [{ symbol: 'ACME', market: 'US', cik: 123456 }],
    haltFile: join(dir, 'HALT'), clock: { now: () => serviceNow.getTime(), sleep: async () => {} }, anthropicApiKey: 'generated-key',
    feedPolicy: { source: 'tiingo', generation: 'generation-a' }, feedPlanning: { store: feed, plans, binding: binding('anthropic-api') }, feedScreens: screens });
  try {
    await service.tick();
    await service.flush();
    serviceNow = now;
    await service.tick();
    await service.flush();
    brokerStore.putSessionFlag(987654321, false, 'order-status-11', '2026-12-07T14:35:09.000Z');
    await service.tick();
    assert.equal(sentOrders, 0);
    brokerStore.putSessionFlag(987654321, true, 'search-tradable', now.toISOString());
    await service.tick();
    assert.equal(sentOrders, 1, JSON.stringify(service.getState()));
    assert.equal(journal.recent()[0]?.state, 'accepted');
  } finally {
    await service.stop();
    await service.flush();
    journal.close(); loop.close(); legacyJev.close(); legacyPlans.close(); rmSync(dir, { recursive: true, force: true });
  }

  // Intent (the missed-plan fix, licensed feed): an engine that comes back after the US window builds the
  // day's licensed plan once, names the missed window, and a saved plan stops a second run.
  const catchUpPlans = openPlannerStore(':memory:');
  const catchUpLoop = openLoopStore(':memory:');
  const catchUpLegacy = openPlannerStore(':memory:');
  const catchUpJev = openJevStore(':memory:');
  const catchUpJournal = openJournal(':memory:', () => serviceNow);
  const catchUpRisk = openRiskStore(':memory:');
  const catchUpScreens = openFeedScreenStore(':memory:');
  // The feed was read just before the engine came back, so its planning snapshot is ready at 14:42.
  const readAt = '2026-12-07T14:41:30.000Z';
  feed.putPrice({ symbol: 'ACME', source: 'tiingo', at: readAt, price: 103 }, readAt);
  for (const dataset of ['five-minute-bars', 'daily-bars', 'latest-price'] as const) feed.markDatasetRead('ACME', dataset, readAt, true);
  feed.putNews('ACME', [], readAt);
  serviceNow = new Date('2026-12-07T14:42:00.000Z');
  const catchUpCallsBefore = requests.filter(request => request.url === 'https://api.anthropic.com/v1/messages').length;
  const catchUp = createTradingService({ broker, riskStore: catchUpRisk, marketStore: brokerStore, journal: catchUpJournal, jevStore: catchUpJev, plannerStore: catchUpLegacy, loopStore: catchUpLoop,
    riskConfig: loadRiskConfig(), plannerConfig: config, finnhub: null, edgar: null, jevScreener: jev, stocks: [{ symbol: 'ACME', market: 'US', cik: 123456 }],
    haltFile: join(dir, 'HALT-catch-up'), clock: { now: () => serviceNow.getTime(), sleep: async () => {} }, anthropicApiKey: 'generated-key',
    feedPolicy: { source: 'tiingo', generation: 'generation-a' }, feedPlanning: { store: feed, plans: catchUpPlans, binding: binding('anthropic-api') }, feedScreens: catchUpScreens });
  try {
    for (let check = 0; check < 3; check++) { await catchUp.tick(); await catchUp.flush(); serviceNow = new Date(serviceNow.getTime() + 30_000); }
    assert.ok(catchUpPlans.latestFeedPlanEntry('2026-12-07', 'generation-a', ['ACME'], serviceNow.toISOString(), 'scheduled'), JSON.stringify(catchUp.getState().loopEvents));
    assert.equal(catchUpLoop.events(50).filter(event => event.summary.startsWith('Catching up the US plan')).length, 1);
    assert.equal(catchUpPlans.plansForDay('2026-12-07').filter(item => item.trigger === 'scheduled').length, 1);
    assert.ok(requests.filter(request => request.url === 'https://api.anthropic.com/v1/messages').length > catchUpCallsBefore);
  } finally {
    await catchUp.stop();
    catchUpJournal.close(); catchUpLoop.close(); catchUpLegacy.close(); catchUpJev.close(); catchUpRisk.close(); catchUpScreens.close(); catchUpPlans.close();
  }
  serviceNow = new Date('2026-12-07T14:50:00.000Z');

  const restartDir = mkdtempSync(join(tmpdir(), 'feed-restart-'));
  const restartRegistry = openFeedCopyRegistry(restartDir);
  const restartPath = restartRegistry.registerSqlite('planner.sqlite');
  const restartWriter = openPlannerStore(restartPath, openFeedPlanReceipts(restartRegistry));
  restartWriter.savePlan(plan);
  restartWriter.close();
  const restartPlans = openPlannerStore(restartPath, openFeedPlanReceipts(restartRegistry));
  const restartScreens = openFeedScreenStore(':memory:');
  const restartLoop = openLoopStore(':memory:');
  const restartRisk = openRiskStore(':memory:');
  const restartJev = openJevStore(':memory:');
  const restartJournal = openJournal(':memory:', () => serviceNow);
  const lateAt = '2026-12-07T14:49:55.000Z';
  feed.putPrice({ symbol: 'ACME', source: 'tiingo', at: lateAt, price: 103 }, lateAt);
  feed.markDatasetRead('ACME', 'five-minute-bars', lateAt, true);
  feed.putNews('ACME', [{ id: 'generated-1', source: 'tiingo', headline: 'Generated company announcement', description: 'Generated summary', publishedAt: at }], lateAt);
  rateTime = lateAt;
  sentOrders = 0; writeAttempts = 0; advanceDuringWrite = true; serviceNow = new Date(lateAt);
  const plannerCallsBeforeRestart = requests.filter(request => request.url === 'https://api.anthropic.com/v1/messages').length;
  const restarted = createTradingService({ broker, riskStore: restartRisk, marketStore: brokerStore, journal: restartJournal, jevStore: restartJev, plannerStore: restartPlans, loopStore: restartLoop,
    riskConfig: loadRiskConfig(), plannerConfig: config, finnhub: null, edgar: null, jevScreener: jev, stocks: [{ symbol: 'ACME', market: 'US', cik: 123456 }],
    haltFile: join(restartDir, 'HALT'), clock: { now: () => serviceNow.getTime(), sleep: async () => {} }, anthropicApiKey: 'generated-key',
    schedule: { mode: 'cron', cron: '35 9 * * 1-5', timeZone: 'market' },
    feedPolicy: { source: 'tiingo', generation: 'generation-a' }, feedPlanning: { store: feed, plans: restartPlans, binding: binding('anthropic-api') }, feedScreens: restartScreens });
  try {
    await restarted.tick();
    assert.equal(restarted.getState().plans.us?.marketProvenance?.planId, planId);
    assert.equal(sentOrders, 0);
    await restarted.flush();
    assert.ok(restartScreens.news('generation-a', planId, 1, 'ACME', 'generated-1', at), 'news screen after restart');
    assert.ok(restartScreens.chart('generation-a', planId, 1, 'ACME', at), `chart screen after restart: ${JSON.stringify(restarted.getState().loopEvents)}`);
    assert.equal(requests.filter(request => request.url === 'https://api.anthropic.com/v1/messages').length, plannerCallsBeforeRestart);
    await restarted.tick();
    assert.equal(writeAttempts, 1, JSON.stringify(restarted.getState()));
    assert.equal(sentOrders, 0);

    const { DEFAULT_REAL_CONFIG_PATH, loadRealRiskConfig } = await import('../real/config.ts');
    const { openRealStore } = await import('../real/store.ts');
    const realConfig = loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH);
    const realStore = openRealStore(':memory:');
    const realRisk = openRiskStore(':memory:');
    const realScreens = openFeedScreenStore(':memory:');
    const realLoop = openLoopStore(':memory:');
    const realJev = openJevStore(':memory:');
    const realJournal = openJournal(':memory:', () => serviceNow);
    let spreadAvailable = false;
    const realBroker: BrokerAdapter = { ...broker, capabilities: { ...broker.capabilities, account: 'real' }, async quoteCosts() { return { charges: spreadAvailable ? [{ kind: 'marketSpread', amount: 0.01, currency: 'USD' }] : [] }; } };
    serviceNow = now; rateTime = at; sentOrders = 0; writeAttempts = 0; advanceDuringWrite = false;
    const realService = createTradingService({ broker: realBroker, riskStore: realRisk, marketStore: brokerStore, journal: realJournal, jevStore: realJev, plannerStore: restartPlans, loopStore: realLoop,
      riskConfig: realConfig.risk, plannerConfig: config, finnhub: null, edgar: null, jevScreener: jev, stocks: [{ symbol: 'ACME', market: 'US', cik: 123456 }],
      haltFile: join(restartDir, 'REAL-HALT'), clock: { now: () => serviceNow.getTime(), sleep: async () => {} }, anthropicApiKey: 'generated-key', maxOrderCents: realConfig.real.maxOrderCents,
      real: { limits: realConfig.real, store: realStore, ordersArmed: true },
      schedule: { mode: 'cron', cron: '35 9 * * 1-5', timeZone: 'market' },
      feedPolicy: { source: 'tiingo', generation: 'generation-a' }, feedPlanning: { store: feed, plans: restartPlans, binding: binding('anthropic-api') }, feedScreens: realScreens });
    try {
      const legacyApproval = realStore.request(now, 600_000, { kind: 'buy', symbol: 'ACME', instrument, costCents: 4000, units: 0.3, limitRate: 103.2, decision: 'every-check' });
      assert.ok(legacyApproval);
      assert.equal(realStore.decide(now, legacyApproval.approval.id, legacyApproval.token, true, 'dashboard').ok, true);
      await realService.tick(); await realService.flush(); await realService.tick();
      assert.equal(sentOrders, 0);
      assert.equal(realStore.recent().find(item => item.id === legacyApproval.approval.id)?.state, 'changed');
      const approval = realService.getState().real?.approvals[0];
      assert.ok(approval?.token, JSON.stringify(realService.getState()));
      assert.ok(approval.costCents <= realConfig.real.maxOrderCents);
      assert.equal(realService.decideApproval(approval.id, approval.token, true).ok, true);
      const resumedAt = '2026-12-07T14:42:00.000Z';
      serviceNow = new Date(resumedAt); rateTime = resumedAt;
      feed.putPrice({ symbol: 'ACME', source: 'tiingo', at: resumedAt, price: 103 }, resumedAt);
      feed.markDatasetRead('ACME', 'five-minute-bars', resumedAt, true);
      feed.putNews('ACME', [{ id: 'generated-1', source: 'tiingo', headline: 'Generated company announcement', description: 'Generated summary', publishedAt: at }], resumedAt);
      await realService.tick(); await realService.flush(); await realService.tick();
      assert.equal(sentOrders, 0);
      assert.ok(realStore.costQuotes()[0], JSON.stringify(realService.getState()));
      assert.match(realStore.costQuotes()[0].verdict, /no market spread/);
      spreadAvailable = true;
      await realService.tick();
      assert.equal(sentOrders, 1, JSON.stringify(realService.getState()));
      assert.equal(realStore.recent()[0]?.state, 'used');
    } finally {
      await realService.stop(); await realService.flush();
      realJournal.close(); realLoop.close(); realRisk.close(); realJev.close(); realScreens.close(); realStore.close();
    }
  } finally {
    await restarted.stop(); await restarted.flush();
    restartJournal.close(); restartLoop.close(); restartRisk.close(); restartJev.close(); restartScreens.close(); restartPlans.close();
    rmSync(restartDir, { recursive: true, force: true });
    advanceDuringWrite = false;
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
  assert.equal(buildFeedSnapshot(feed, 'ACME', now, new Date(at)).indicators.price, 90);
  assert.equal(buildFeedSnapshot(feed, 'ACME', now, new Date(at), true).indicators.price, 103);
  feed.putBars({ symbol: 'ACME', interval: '5min', source: 'tiingo', askedAt: '2026-12-07T14:35:07.000Z', bars: [{ fromDate: '2026-12-07T14:30:00.000Z', open: 100, high: 104, low: 89, close: 90, volume: 500 }] }, '2026-12-07T14:35:07.000Z');
  assert.equal(feedBuyEvidence(evidence), null);
  feed.putPrice({ symbol: 'ACME', source: 'tiingo', at: '2026-12-07T14:35:08.000Z', price: 103 }, '2026-12-07T14:35:08.000Z');
  feed.putBars({ symbol: 'ACME', interval: '5min', source: 'tiingo', askedAt: '2026-12-07T14:35:08.000Z', bars: [{ fromDate: '2026-12-07T14:30:00.000Z', open: 100, high: 104, low: 99, close: 103, volume: 500 }] }, '2026-12-07T14:35:08.000Z');
  assert.ok(feedBuyEvidence(evidence));
  feed.markDatasetRead('ACME', 'daily-bars', '2026-12-07T14:35:09.000Z', false);
  assert.equal(feedBuyEvidence(evidence), null);
  assert.ok(requests.some(request => request.url === 'https://api.anthropic.com/v1/messages' && request.body.includes('Generated public filing')));
  assert.ok(requests.some(request => request.url === 'https://api.typesafe.ai/v1/systemone' && request.body.includes('Generated public filing')));
  failJev = true;
  const beforeFailure = requests.length;
  await assert.rejects(jev.screenNewsItem(feedNewsInput(snapshot, plan, 'generation-a', 'generated-1'), budget), /unavailable/);
  assert.equal(requests.length, beforeFailure + 1);
  assert.ok(requests.every(request => !request.body.includes('987654321')));
  assert.equal(JSON.stringify(logged).includes('Generated company announcement'), false);
  assert.equal(JSON.stringify(logged).includes('generated-key'), false);
});
