import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import type { BrokerAdapter } from '../broker/adapter.ts';
import { instrumentKey, parseInstrumentKey } from '../broker/adapter.ts';
import { ETORO_CAPABILITIES, ETORO_VENUE } from '../broker/adapters/etoro/venue.ts';
import { createJevScreener } from '../jev/client.ts';
import { openJevStore } from '../jev/store.ts';
import { openMarketStore } from '../market/store.ts';
import type { Edgar } from '../news/edgar.ts';
import type { Finnhub } from '../news/finnhub.ts';
import { openJournal } from '../orders/journal.ts';
import { DEFAULT_PLANNER_CONFIG_PATH, loadPlannerConfig } from '../planner/config.ts';
import type { SessionPlan } from '../planner/schema.ts';
import { seedScheduledPlan } from '../planner/test-plans.ts';
import { openPlannerStore } from '../planner/store.ts';
import { DEFAULT_CONFIG_PATH, loadRiskConfig } from '../risk/config.ts';
import { openRiskStore } from '../risk/store.ts';
import type { WatchedStock } from '../watchlist.ts';
import { createDashboardServer } from './dashboard.ts';
import { createTradingService } from './service.ts';
import { openLoopStore } from './store.ts';
import { buildRecordedBars } from './test-fixtures.ts';


type VenueIdentity = Pick<BrokerAdapter, 'venue' | 'capabilities' | 'costs' | 'key' | 'native'>;

// Intent: the captain's ask to support more trading platforms than eToro. A second venue as its
// adapter would state itself: its own name, and numeric ids, since the market store keeps ids as
// numbers.
const SECOND_VENUE: VenueIdentity = {
  venue: 'paper-sim',
  capabilities: ETORO_CAPABILITIES,
  costs: { markets: {} },
  key: id => instrumentKey('paper-sim', id),
  native: key => {
    const parsed = parseInstrumentKey(key);
    return parsed?.venue === 'paper-sim' && /^[1-9]\d*$/.test(parsed.native) ? Number(parsed.native) : null;
  },
};

test('Spec e2e: recorded eToro, news, Jev, and planner responses flow to order, reconciliation, dashboard, and safe restart', () => recordedJourney(ETORO_VENUE));

test('Spec e2e: an adapter for a second venue runs the same journey, its orders keyed to that venue', () => recordedJourney(SECOND_VENUE));

async function recordedJourney(identity: VenueIdentity) {
  const aapl = identity.key(1001);
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-loop-'));
  let nowMs = Date.parse('2026-12-07T14:15:00.000Z');
  const clock = { now: () => nowMs, sleep: async () => {} };

  let openCalls = 0;
  let lookupCalls = 0;
  const openRequests: unknown[] = [];

  const recordedBroker: BrokerAdapter = {
    ...identity,
    async portfolio() {
      return { cashCents: 1_000_000, heldOrders: [], positions: [] };
    },
    async eligibility(symbols) {
      return symbols.map(symbol => ({
        symbol,
        instrument: symbol === 'AAPL' ? aapl : null,
        canOpen: symbol === 'AAPL',
        canClose: symbol === 'AAPL',
        allowOpenPosition: symbol === 'AAPL',
        allowEntryOrders: symbol === 'AAPL',
        fractionalUnits: true,
        maxUnits: 1000,
        minimumCents: 1000,
        allowedOrderQuantityType: 'All',
        unitsQuantityType: 'Fractional',
      }));
    },
    async open(order, requestId, guard) {
      guard?.();
      openCalls++;
      openRequests.push({ order, requestId });
      return { orderId: 77001 };
    },
    async lookupOpen(expected) {
      lookupCalls++;
      return { state: 'filled', orderId: expected.orderId, positionId: 88001 };
    },
    async close() {
      return { orderId: 77002 };
    },
    async lookupClose() {
      return { state: 'filled', positionId: 88001, remainingUnits: 0 };
    },
    async closedPositions() {
      return [];
    },
    async cancel() {
      return { accepted: true };
    },
    async editStops() {
      return { accepted: true };
    },
    async search(symbol) {
      if (symbol === 'AAPL') {
        return [{
          instrumentId: 1001,
          symbol: 'AAPL',
          displayName: 'Apple Inc',
          exchangeId: 4,
          isCurrentlyTradable: true,
          currentRate: 205,
        }];
      }
      return [];
    },
    async instruments(ids) {
      return ids.map(id => ({ instrumentId: id, symbol: id === 1001 ? 'AAPL' : null, displayName: 'Apple Inc' }));
    },
    async rates(ids) {
      return ids.map(id => ({
        instrumentId: id,
        ask: 205,
        bid: 204.9,
        lastExecution: 205,
        date: new Date(nowMs - 5_000).toISOString(),
      }));
    },
    async candles(id, interval) {
      if (interval === 'OneDay') {
        // Prior-day high is 202, current price is 205 -> above prior-day high.
        return {
          bars: [
            { instrumentId: id, fromDate: '2026-12-07T00:00:00.000Z', open: 203, high: 206, low: 202, close: 205, volume: 100_000 },
            { instrumentId: id, fromDate: '2026-12-04T00:00:00.000Z', open: 198, high: 202, low: 197, close: 200, volume: 100_000 },
          ],
          rejected: 0,
        };
      }
      return {
        bars: buildRecordedBars(nowMs, 20, 5 * 60_000, 205),
        rejected: 0,
      };
    },
  };

  const recordedFinnhub: Finnhub = {
    async companyNews() {
      return [{
        externalId: 'fh-101',
        headline: 'AAPL expands AI hardware lineup',
        summary: 'Product announcement',
        publisher: 'Reuters',
        source: 'finnhub',
        url: 'https://example.com/aapl-news',
        publishedAt: '2026-12-07T14:05:00.000Z',
      }];
    },
  };

  const recordedEdgar: Edgar = {
    async recentFilings() {
      return [];
    },
  };

  // The real screener over a recorded Jev answer, so each call goes through the AI spend ledger:
  // 100 news input tokens cost round(100 x 0.042) = 4 micros and 80 chart tokens round(3.36) = 3.
  let jevCalls = 0;
  let plannerRuns = 0;
  const recordedJev = createJevScreener({
    client: {
      async systemOne(request) {
        jevCalls++;
        const news = 'ticker_forward' in request.questions;
        const answers = news
          ? {
            ticker_forward: { type: 'choice', choice: 'AAPL', confidence: 0.9, probabilities: {} },
            ticker_reversed: { type: 'choice', choice: 'AAPL', confidence: 0.9, probabilities: {} },
            material: { type: 'noul', noul: 0.7 },
            direction: { type: 'choice', choice: 'positive', confidence: 0.8, probabilities: {} },
            contradicts: { type: 'noul', noul: 0.05 },
            promo: { type: 'noul', noul: 0.1 },
            escalate: { type: 'noul', noul: 0.2 },
          }
          : { entry_match: { type: 'noul', noul: 0.9 }, invalidated: { type: 'noul', noul: 0.05 } };
        return {
          model: 'jev-latest',
          answers: answers as any,
          usage: { input_tokens: news ? 100 : 80, output_tokens: news ? 10 : 5 },
        };
      },
    },
  });

  const stocks: WatchedStock[] = [{ symbol: 'AAPL', market: 'US', cik: 320193 }];
  const riskConfig = loadRiskConfig(DEFAULT_CONFIG_PATH);
  const plannerConfig = { ...loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH), mode: 'jev-only' as const };

  const riskStore = openRiskStore(join(dir, 'risk.sqlite'));
  const marketStore = openMarketStore(join(dir, 'market.sqlite'));
  const journal = openJournal(join(dir, 'orders.sqlite'), () => new Date(nowMs));
  const jevStore = openJevStore(join(dir, 'jev.sqlite'));
  const plannerStore = openPlannerStore(join(dir, 'planner.sqlite'));
  const loopStore = openLoopStore(join(dir, 'loop.sqlite'));

  const runPlanner = async (opts: { market: 'uk' | 'us'; trigger: 'scheduled' | 'jev-escalation' | 'manual' }): Promise<SessionPlan> => {
    plannerRuns++;
    const plan: SessionPlan = {
      version: 'tradingagents-v0.7.1',
      date: '2026-12-07',
      market: opts.market,
      generatedAt: new Date(nowMs).toISOString(),
      trigger: opts.trigger,
      mode: 'jev-only',
      marketView: 'US tech leadership',
      noTradeReasons: [],
      stocks: {
        AAPL: {
          symbol: 'AAPL',
          rating: 'Buy',
          conviction: 0.8,
          thesis: 'Breakout above prior-day high',
          entryCondition: 'breakout_above_prior_high',
          invalidation: 'Break below prior-day low',
          positionSharePct: 4,
        },
      },
      ratings: { AAPL: 'Buy' },
      usage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0, calls: 0 },
    };
    plannerStore.savePlan(plan);
    return plan;
  };

  const serviceOptions = {
    broker: recordedBroker,
    journal,
    riskStore,
    riskConfig,
    marketStore,
    jevStore,
    plannerStore,
    plannerConfig,
    loopStore,
    finnhub: recordedFinnhub,
    edgar: recordedEdgar,
    jevScreener: recordedJev,
    stocks,
    haltFile: join(dir, 'HALT'),
    clock,
    tickIntervalMs: 60_000,
    reconcileIntervalMs: 60_000,
    runPlanner: runPlanner as any,
  };
  // A venue that cannot take the engine's immediate-or-cancel limit orders is refused before the
  // loop reads or sends anything.
  assert.throws(() => createTradingService({ ...serviceOptions, broker: { ...recordedBroker, capabilities: { ...recordedBroker.capabilities, orderTypes: ['market'] } } }),
    { message: `The ${identity.venue} adapter cannot serve the risk engine: The venue takes no immediate-or-cancel limit orders` });
  seedScheduledPlan(plannerStore, 'uk', '2026-12-07');
  const service = createTradingService(serviceOptions);

  const dashboard = createDashboardServer(service);
  const addr = await dashboard.listen(0);
  let journal2: ReturnType<typeof openJournal> | null = null;
  let journal3: ReturnType<typeof openJournal> | null = null;

  try {
    service.riskEngine.markEquity({ at: '2026-12-07T08:00:00.000Z', equityCents: 513_000, cashCents: 500_000, heldOrders: [], positions: [] });
    // Intent (Phase 0: pause AI during a kill switch or halt): with the kill switch engaged before
    // the first tick, nothing is bought and neither the planner nor Jev is called.
    service.setKillSwitch(true, 'pre-buy-test');
    await service.start();
    await service.flush();
    await service.tick();
    assert.equal(openCalls, 0);
    assert.deepEqual([plannerRuns, jevCalls], [0, 0]);
    assert.match(loopStore.events(20).find(e => e.kind === 'ai-paused')!.summary, /^Planner and Jev paused: kill switch on \(switched on by pre-buy-test/);

    // Disengage kill switch: the next tick plans and screens, and the one after places the buy.
    service.setKillSwitch(false, 'pre-buy-test-clear');
    await service.tick();
    await service.flush();
    assert.equal(plannerRuns, 1);
    assert.ok(loopStore.events(20).some(e => e.kind === 'ai-resumed'));
    // The US plan is written in its 09:00 New York window, 14:00 London in December, before New York opens;
    // the buy waits for the regular session.
    assert.equal(openCalls, 0);
    nowMs = Date.parse('2026-12-07T14:45:00.000Z');
    await service.tick();
    assert.equal(openCalls, 1);
    assert.equal(openRequests.length, 1);
    assert.equal((openRequests[0] as { order: { instrument: string } }).order.instrument, `${identity.venue}:1001`);
    assert.equal(journal.recent().find(intent => intent.kind === 'open')?.subject, `instrument:${identity.venue}:1001`);
    // Intent: the Phase 0 telemetry goal - the buy carries the plan, trigger and conviction behind it.
    const buyIntent = journal.recent(5).find(intent => intent.kind === 'open')!;
    assert.deepEqual(journal.attributionOf(buyIntent.id), { strategyId: 'plan:jev-only', planSeq: plannerStore.latestPlanEntry('2026-12-07', 'us')!.seq, entryCondition: 'breakout_above_prior_high',
      conviction: 0.8, exitReason: null, gitHead: null, riskConfigSha256: null, plannerConfigSha256: null });

    // Reconcile settles the accepted order to filled.
    await service.reconcile();
    assert.ok(lookupCalls >= 1);

    // Verify dashboard HTML, CSRF/Host protection, and JSON API.
    const badHostStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({
        hostname: '127.0.0.1',
        port: addr.port,
        path: '/api/state',
        method: 'GET',
        headers: { Host: 'evil.example' },
      }, res => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(badHostStatus, 403);

    const noCsrfRes = await fetch(`${addr.url}/api/kill-switch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ on: true }),
    });
    assert.equal(noCsrfRes.status, 403);

    const htmlRes = await fetch(addr.url);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /agent-trader/);
    assert.match(html, /Today's Plan/);
    assert.match(html, /Events with Jev Answers/);

    const stateRes = await fetch(`${addr.url}/api/state`);
    assert.equal(stateRes.status, 200);
    const state = await stateRes.json() as any;
    assert.equal(state.account.equityCents, 1_000_000);
    assert.equal(state.plans.us.stocks.AAPL.rating, 'Buy');
    assert.equal(state.jev.newsScreens.length, 1);
    assert.equal(state.jev.chartScreens.length, 1);
    assert.equal(state.spend.dayMicros, 7);
    // Intent (Phase 0: unify Jev and Claude spend): Jev's 4 + 3 micros are charged to the same
    // risk.sqlite ledger the planner's paid calls reserve against.
    assert.equal(riskStore.spentOn('2026-12-07'), 7);
    assert.equal(state.orders.recentIntents[0].state, 'filled');

    // Toggle kill switch ON via dashboard API and verify it blocks a new eligible buy.
    const killRes = await fetch(`${addr.url}/api/kill-switch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': dashboard.csrfToken },
      body: JSON.stringify({ on: true, reason: 'e2e-test' }),
    });
    assert.equal(killRes.status, 200);
    const killState = await killRes.json() as any;
    assert.equal(killState.killSwitch.on, true);

    // Intent (Phase 0: harden the dashboard's kill-switch OFF): the page's CSRF token alone cannot
    // turn trading back on; the console-printed off code can, and each refusal is logged.
    const switchOff = (extra: Record<string, unknown>) => fetch(`${addr.url}/api/kill-switch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': dashboard.csrfToken },
      body: JSON.stringify({ on: false, reason: 'e2e-test', ...extra }),
    });
    assert.equal((await switchOff({})).status, 403);
    assert.equal((await switchOff({ offCode: `${dashboard.offCode}x` })).status, 403);
    assert.equal(service.getState().killSwitch.on, true);
    assert.deepEqual(loopStore.events(5).filter(e => e.kind === 'dashboard-refused').map(e => e.detail), ['wrong off code', 'no off code given']);
    const offRes = await switchOff({ offCode: dashboard.offCode });
    assert.equal(offRes.status, 200);
    assert.equal(((await offRes.json()) as any).killSwitch.on, false);
    const onAgain = await fetch(`${addr.url}/api/kill-switch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': dashboard.csrfToken },
      body: JSON.stringify({ on: true, reason: 'e2e-test' }),
    });
    assert.equal(onAgain.status, 200);
    assert.equal(service.getState().killSwitch.on, true);
    // Flatten follows the same rule: on needs no code, off needs the off code.
    const flattenTo = (body: Record<string, unknown>) => fetch(`${addr.url}/api/flatten`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': dashboard.csrfToken },
      body: JSON.stringify({ reason: 'e2e-test', ...body }),
    });
    assert.equal((await flattenTo({ on: true })).status, 200);
    assert.equal(service.getState().flatten.on, true);
    assert.equal((await flattenTo({ on: false })).status, 403);
    assert.equal(service.getState().flatten.on, true);
    assert.equal((await flattenTo({ on: false, offCode: dashboard.offCode })).status, 200);
    assert.equal(service.getState().flatten.on, false);

    await service.flush();
    await service.stop();
    await dashboard.close();
    journal.close();

    // Turn kill switch OFF, create a fresh orders-restart.sqlite containing ONLY an unknown AAPL intent
    // (with its saved cost bound in riskStore), and verify restart never resends it even though no filled
    // position exists in the journal or portfolio.
    service.setKillSwitch(false, 'restart-test');
    const restartOrdersPath = join(dir, 'orders-restart.sqlite');
    journal2 = openJournal(restartOrdersPath, () => new Date(nowMs));
    const unknownIntent = await journal2.submitOpen(
      { open: async () => { throw new Error('network timeout'); } },
      { symbol: 'AAPL', instrument: aapl, units: 1, limitRate: 205, stopLossRate: 200.9, takeProfitRate: 213.2 },
    );
    assert.equal(unknownIntent.state, 'unknown');
    riskStore.bindIntentCost(unknownIntent.id, 10_000, new Date(nowMs), null);
    journal2.close();
    journal2 = null;

    journal3 = openJournal(restartOrdersPath, () => new Date(nowMs));
    const service2 = createTradingService({
      broker: recordedBroker,
      journal: journal3,
      riskStore,
      riskConfig,
      marketStore,
      jevStore,
      plannerStore,
      plannerConfig,
      loopStore,
      finnhub: recordedFinnhub,
      edgar: recordedEdgar,
      jevScreener: recordedJev,
      stocks,
      haltFile: join(dir, 'HALT'),
      clock,
      tickIntervalMs: 60_000,
      reconcileIntervalMs: 60_000,
      runPlanner: runPlanner as any,
    });
    await service2.start();
    // openCalls must still be 1: unknown AAPL order was never resent even with kill switch OFF.
    assert.equal(openCalls, 1);
    assert.equal(journal3.unresolved().length, 1);
    assert.equal(journal3.unresolved()[0].state, 'unknown');

    // Even a direct placeBuy for AAPL is blocked at Gate 6 by the unknown journal intent (not unreadable-pending).
    const directBlocked = await service2.riskEngine.placeBuy(
      journal3,
      recordedBroker,
      { side: 'buy', symbol: 'AAPL', instrument: aapl, notionalCents: 10_000, limitRate: 205 },
      {
        account: { at: new Date(nowMs).toISOString(), equityCents: 1_000_000, cashCents: 1_000_000, heldOrders: [], positions: [] },
        stock: {
          symbol: 'AAPL',
          instrument: aapl,
          exchangeOpen: true,
          currentlyTradable: true,
          quote: { instrument: aapl, ask: 205, bid: 204.9, at: new Date(nowMs - 5_000).toISOString() },
          usdPerQuoteUnit: 1,
          eligibility: { instrument: aapl, minimumCents: 1000, maxUnits: 1000, fractionalUnits: true },
          chartCondition: true,
          entryMatch: 0.9,
          invalidated: 0.05,
          chartScreenedAt: new Date(nowMs - 60_000).toISOString(),
          news: [],
        },
        plan: { date: '2026-12-07', market: 'us', ratings: { AAPL: 'Buy' } },
      },
    );
    assert.equal(directBlocked.verdict.approved, false);
    if (!directBlocked.verdict.approved) {
      assert.equal(directBlocked.verdict.gate, 6);
      assert.match(directBlocked.verdict.reason, /already has a position or an unsettled order/);
    }
    assert.equal(openCalls, 1);

    await service2.flush();
    await service2.stop();
    journal3.close();
    journal3 = null;
  } finally {
    await service.stop();
    await dashboard.close().catch(() => {});
    try { journal.close(); } catch {}
    try { journal2?.close(); } catch {}
    try { journal3?.close(); } catch {}
    try { loopStore.close(); } catch {}
    try { plannerStore.close(); } catch {}
    try { jevStore.close(); } catch {}
    try { marketStore.close(); } catch {}
    try { riskStore.close(); } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test('Spec safety: incomplete UK valuation never marks bogus zero equity, and blocked early exit retries same London day', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-safety-'));
  let nowMs = Date.parse('2026-12-07T15:00:00.000Z');
  const clock = { now: () => nowMs, sleep: async () => {} };

  let exchangeOpen = false;
  let gbpUsdRate: number | null = null;
  let closeCalls = 0;

  const broker: BrokerAdapter = {
    ...ETORO_VENUE,
    async portfolio() {
      return {
        cashCents: 500_000,
        heldOrders: [],
        positions: [{ positionId: 9001, instrument: 'etoro:7078', units: 100, openRate: 68, stopLossRate: 64, takeProfitRate: 74 }],
      };
    },
    async eligibility(symbols) {
      return symbols.map(symbol => ({
        symbol,
        instrument: 'etoro:7078',
        canOpen: true,
        canClose: true,
        allowOpenPosition: true,
        allowEntryOrders: true,
        fractionalUnits: true,
        maxUnits: 10000,
        minimumCents: 1000,
        allowedOrderQuantityType: 'All',
        unitsQuantityType: 'Fractional',
      }));
    },
    async open() { return { orderId: 1 }; },
    async lookupOpen() { return { state: 'unknown' }; },
    async close(_posId, _instrument, _reqId, guard) {
      guard?.();
      closeCalls++;
      return { orderId: 9901 };
    },
    async lookupClose() { return { state: 'filled', positionId: 9001, remainingUnits: 0 }; },
    async closedPositions() { return []; },
    async cancel() { return { accepted: true }; },
    async editStops() { return { accepted: true }; },
    async search() {
      return [{ instrumentId: 7078, symbol: 'VOD.L', displayName: 'Vodafone', exchangeId: 7, isCurrentlyTradable: exchangeOpen, currentRate: 68 }];
    },
    async instruments() { return [{ instrumentId: 7078, symbol: 'VOD.L' }]; },
    async rates() { return [{ instrumentId: 7078, ask: 68.2, bid: 68.0, lastExecution: 68.1, date: new Date(nowMs - 5_000).toISOString() }]; },
    async candles() { return { bars: [], rejected: 0 }; },
  };

  const stocks: WatchedStock[] = [{ symbol: 'VOD.L', market: 'UK' }];
  const riskConfig = loadRiskConfig(DEFAULT_CONFIG_PATH);
  const plannerConfig = { ...loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH), mode: 'jev-only' as const };
  const riskStore = openRiskStore(join(dir, 'risk.sqlite'));
  const marketStore = openMarketStore(join(dir, 'market.sqlite'));
  const journal = openJournal(join(dir, 'orders.sqlite'), () => new Date(nowMs));
  const jevStore = openJevStore(join(dir, 'jev.sqlite'));
  const plannerStore = openPlannerStore(join(dir, 'planner.sqlite'));
  const loopStore = openLoopStore(join(dir, 'loop.sqlite'));

  // Seed an initial valid equity reading via riskEngine.markEquity (after creating service below)
  // so a bogus zero-valued UK position would otherwise trigger a 10% halt.

  // Record a contradicting-news screen and pending early exit for position 9001 today while exchange is closed.
  jevStore.recordNewsScreenAndApplyPolicy({
    result: {
      ticker: 'VOD.L',
      tickerForward: 'VOD.L',
      tickerReversed: 'VOD.L',
      tickerAgreed: true,
      material: 0.9,
      direction: 'negative',
      contradicts: 0.9,
      promo: 0.0,
      escalate: 0.2,
      model: 'jev-latest',
      inputTokens: 100,
      outputTokens: 10,
      costMicros: 4,
    },
    headline: 'VOD.L profit warning',
    at: new Date(nowMs),
    isHeld: true,
    thresholds: { newsBlockScore: 0.7, escalateScore: 0.7, maxEscalationsPerDay: 4 },
  });
  loopStore.addPendingEarlyExit('2026-12-07', 'VOD.L', 9001, new Date(nowMs).toISOString());

  const service = createTradingService({
    broker,
    journal,
    riskStore,
    riskConfig,
    marketStore,
    jevStore,
    plannerStore,
    plannerConfig,
    loopStore,
    finnhub: null,
    edgar: null,
    jevScreener: null,
    stocks,
    haltFile: join(dir, 'HALT'),
    clock,
    tickIntervalMs: 60_000,
    reconcileIntervalMs: 60_000,
    readGbpUsdRate: async () => gbpUsdRate,
  });

  try {
    service.riskEngine.markEquity({ at: '2026-12-07T08:00:00.000Z', equityCents: 513_000, cashCents: 500_000, heldOrders: [], positions: [] });
    await service.start();
    // 1. GBP/USD was null, so valuationComplete is false: must NOT mark bogus 500,000 equity or trigger halt!
    assert.equal(riskStore.lossState().halted, false);
    assert.equal(riskStore.lossState().lastCents, 513_000);
    // 2. Exchange was closed, so early exit was blocked (closeCalls === 0).
    assert.equal(closeCalls, 0);

    // Now GBP/USD is readable and exchange opens on the same London day: early exit must retry and succeed!
    gbpUsdRate = 1.25;
    exchangeOpen = true;
    nowMs += 6 * 60_000;
    await service.tick();
    assert.equal(closeCalls, 1);
    assert.equal(riskStore.lossState().halted, false);
  } finally {
    await service.stop();
    try { journal.close(); } catch {}
    try { loopStore.close(); } catch {}
    try { plannerStore.close(); } catch {}
    try { jevStore.close(); } catch {}
    try { marketStore.close(); } catch {}
    try { riskStore.close(); } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

// Intent: npm start runs the trader on recorded answers, without keys, and serves its dashboard on 127.0.0.1 (README).
// It also starts where the key store module cannot load, as on a Windows PC without the Microsoft Visual C++
// runtime, which could not start agent-trader at all (defect found on a clean Windows 11 install).
test('Spec cli: npm start entrypoint runs with recorded fixtures and serves 127.0.0.1 dashboard', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-cli-'));
  // Every process the start makes inherits this hook, which refuses the key store module and notes the attempt.
  const attempt = join(dir, 'key-store-attempt');
  const refuse = join(dir, 'refuse-key-store.mjs');
  writeFileSync(refuse, `import { writeFileSync } from 'node:fs';\nimport { registerHooks } from 'node:module';\nregisterHooks({ resolve(specifier, context, next) { if (specifier !== '@napi-rs/keyring') return next(specifier, context); writeFileSync(${JSON.stringify(attempt)}, 'loaded'); throw new Error('Cannot find native binding'); } });\n`);
  const fxPath = join(dir, 'fixtures.json');
  const dataDir = join(dir, 'data');
  const nowIso = '2026-12-07T14:15:00.000Z';
  writeFileSync(fxPath, JSON.stringify({
    now: nowIso,
    portfolio: { cashCents: 1_000_000, heldOrders: [], positions: [] },
    eligibility: {
      AAPL: {
        symbol: 'AAPL', instrumentId: 1001, canOpen: true, canClose: true,
        allowOpenPosition: true, allowEntryOrders: true, fractionalUnits: true,
        maxUnits: 1000, minimumCents: 1000, allowedOrderQuantityType: 'All', unitsQuantityType: 'Fractional',
      },
    },
    search: {
      AAPL: [{ instrumentId: 1001, symbol: 'AAPL', displayName: 'Apple Inc', exchangeId: 4, isCurrentlyTradable: true, currentRate: 205 }],
    },
    rates: {
      '1001': { instrumentId: 1001, ask: 205, bid: 204.9, lastExecution: 205, date: '2026-12-07T14:14:55.000Z' },
    },
    candles: {
      '1001': {
        OneDay: [
          { instrumentId: 1001, fromDate: '2026-12-07T00:00:00.000Z', open: 203, high: 206, low: 202, close: 205, volume: 100_000 },
          { instrumentId: 1001, fromDate: '2026-12-04T00:00:00.000Z', open: 198, high: 202, low: 197, close: 200, volume: 100_000 },
        ],
        FiveMinutes: buildRecordedBars(Date.parse(nowIso), 20, 5 * 60_000, 205),
      },
    },
    news: { AAPL: [] },
    filings: { AAPL: [] },
    jevNews: { ticker: 'none', tickerForward: 'none', tickerReversed: 'none', tickerAgreed: true, material: 0.1, direction: 'neutral', contradicts: 0, promo: 0, escalate: 0, model: 'jev-latest', inputTokens: 50, outputTokens: 5, costMicros: 2 },
    jevChart: { entryMatch: 0.9, invalidated: 0.05, model: 'jev-latest', inputTokens: 80, outputTokens: 5, costMicros: 3 },
    plan: {
      version: 'tradingagents-v0.7.1',
      date: '2026-12-07',
      generatedAt: nowIso,
      mode: 'jev-only',
      marketView: 'Recorded CLI test',
      noTradeReasons: [],
      stocks: {
        AAPL: { symbol: 'AAPL', rating: 'Buy', conviction: 0.8, thesis: 'Breakout', entryCondition: 'breakout_above_prior_high', invalidation: 'Below 200', positionSharePct: 4 },
      },
      ratings: { AAPL: 'Buy' },
      usage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0, calls: 0 },
    },
  }));

  const child = spawn(process.execPath, ['--import', pathToFileURL(refuse).href, 'scripts/start.ts', '--port', '0', '--data', dataDir, '--fixtures', fxPath, '--max-order-cents', '1000'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Taken at the spawn, so the cleanup below also sees an exit that came first, such as an engine whose keyring
  // binding fails to load: a listener added after that exit never fires, and node:test then holds the whole run open.
  const exited = once(child, 'exit');
  // 'close', not 'exit': it comes once both output pipes have ended, so the output then holds the last lines, such as
  // the watchdog's line saying the engine exited before it was ready. It never rejects, so a passing run that does
  // not wait for it leaves no unhandled rejection.
  const closed = new Promise<string>(resolve => child.once('close', (code, signal) => resolve(String(code ?? signal))));
  let out = '';
  child.stdout.on('data', chunk => { out += chunk.toString(); });
  child.stderr.on('data', chunk => { out += chunk.toString(); });

  let failure: { error: unknown } | null = null;
  try {
    const url = await new Promise<string>((resolve, reject) => {
      // A start takes 3 to 6 s alone on a Windows PC and over 8 s while npm test runs other files beside it,
      // before printing anything; the wait only bounds a start that hangs.
      const timer = setTimeout(() => reject(new Error('Timed out waiting for dashboard URL')), 30_000);
      child.stdout.on('data', () => {
        const match = out.match(/http:\/\/127\.0\.0\.1:\d+/);
        if (match) {
          clearTimeout(timer);
          resolve(match[0]);
        }
      });
      void closed.then(code => {
        clearTimeout(timer);
        reject(new Error(`Child exited early with ${code}`));
      });
    });

    const res = await fetch(`${url}/api/state`);
    assert.equal(res.status, 200);
    const state = await res.json() as any;
    assert.equal(state.status.running, true);
    assert.equal(state.account.equityCents, 1_000_000);
    assert.equal(existsSync(attempt), false, 'a recorded run loaded the key store module');
  } catch (error) {
    failure = { error };
  } finally {
    child.kill('SIGTERM');
    await exited;
    if (failure) {
      // A child that stops while the state is read fails the fetch before its last lines arrive. The wait for them
      // is bounded: an engine that outlived its watchdog would hold the pipes open, and the run must still end.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([closed, new Promise(resolve => { timer = setTimeout(resolve, 1_000); })]);
      clearTimeout(timer);
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  if (failure) {
    // A refused fetch does not say why the child stopped; its output does.
    const { error } = failure;
    throw new Error(`${error instanceof Error ? error.message : String(error)}. Output: ${out}`, { cause: error });
  }
});
