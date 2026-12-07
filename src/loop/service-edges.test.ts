// Intent: the Phase 0 runtime-hygiene goal's loop edge cases - an early exit blocked at night is still
// tried after London midnight, a close eToro never received leaves the exit pending, a drawdown
// halt already in force still closes positions while a valuation gap stops equity marking, and a
// news item that arrives while its market's re-plan runs takes no escalation slot. Broker answers
// are shaped as eToro Demo returned them for Vodafone (instrument 7078) and Apple (1001).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrokerAdapter } from '../broker/adapter.ts';
import { ETORO_VENUE, etoroKey } from '../broker/adapters/etoro/venue.ts';
import { NotSentError } from '../broker/errors.ts';
import { createJevScreener } from '../jev/client.ts';
import { openJevStore } from '../jev/store.ts';
import { openMarketStore } from '../market/store.ts';
import type { Finnhub } from '../news/finnhub.ts';
import { openJournal } from '../orders/journal.ts';
import { DEFAULT_PLANNER_CONFIG_PATH, loadPlannerConfig } from '../planner/config.ts';
import { openPlannerStore } from '../planner/store.ts';
import { DEFAULT_CONFIG_PATH, loadRiskConfig } from '../risk/config.ts';
import { openRiskStore } from '../risk/store.ts';
import type { WatchedStock } from '../watchlist.ts';
import { createTradingService } from './service.ts';
import type { TradingServiceOptions } from './service.ts';
import { openLoopStore } from './store.ts';

const VOD_POSITION = { positionId: 9001, instrument: etoroKey(7078), units: 100, openRate: 106, stopLossRate: 100, takeProfitRate: 115 };

function vodBroker(state: { nowMs: number; exchangeOpen: boolean; closeCalls: number; refuseNextClose: boolean; cancelCalls?: number }): BrokerAdapter {
  return {
    ...ETORO_VENUE,
    async portfolio() {
      return { cashCents: 500_000, heldOrders: [], positions: [VOD_POSITION] };
    },
    async eligibility(symbols) {
      return symbols.map(symbol => ({
        symbol, instrument: etoroKey(7078), canOpen: true, canClose: true, allowOpenPosition: true, allowEntryOrders: true,
        fractionalUnits: true, maxUnits: 11300, minimumCents: 1000, allowedOrderQuantityType: 'All', unitsQuantityType: 'Fractional',
      }));
    },
    async open() { return { orderId: 1 }; },
    async lookupOpen() { return { state: 'unknown' }; },
    async close(_positionId, _instrument, _requestId, guard) {
      guard?.();
      state.closeCalls++;
      if (state.refuseNextClose) {
        state.refuseNextClose = false;
        throw new NotSentError('connection refused before the request was written');
      }
      return { orderId: 9901 + state.closeCalls };
    },
    async lookupClose() { return { state: 'pending' }; },
    async closedPositions() { return []; },
    async cancel(_orderId, _requestId, guard) {
      guard?.();
      state.cancelCalls = (state.cancelCalls ?? 0) + 1;
      return { accepted: true };
    },
    async editStops() { return { accepted: true }; },
    async search() {
      return [{ instrumentId: 7078, symbol: 'VOD.L', displayName: 'Vodafone', exchangeId: 7, isOpen: state.exchangeOpen, isExchangeOpen: state.exchangeOpen, currentRate: 106 }];
    },
    async instruments() { return [{ instrumentId: 7078, symbol: 'VOD.L' }]; },
    async rates() { return [{ instrumentId: 7078, ask: 68.2, bid: 68.0, lastExecution: 68.1, date: new Date(state.nowMs - 5_000).toISOString() }]; },
    async candles() { return { bars: [], rejected: 0 }; },
  };
}

function openStores(dir: string, now: () => number) {
  return {
    riskStore: openRiskStore(join(dir, 'risk.sqlite')),
    marketStore: openMarketStore(join(dir, 'market.sqlite')),
    journal: openJournal(join(dir, 'orders.sqlite'), () => new Date(now())),
    jevStore: openJevStore(join(dir, 'jev.sqlite')),
    plannerStore: openPlannerStore(join(dir, 'planner.sqlite')),
    loopStore: openLoopStore(join(dir, 'loop.sqlite')),
  };
}

async function withService(
  setup: { nowMs: () => number; broker: BrokerAdapter; stocks: WatchedStock[]; gbpUsd: () => number | null; extra?: Partial<TradingServiceOptions> },
  run: (ctx: ReturnType<typeof openStores> & { service: ReturnType<typeof createTradingService>; haltFile: string }) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-edges-'));
  const stores = openStores(dir, setup.nowMs);
  const service = createTradingService({
    broker: setup.broker,
    ...stores,
    riskConfig: loadRiskConfig(DEFAULT_CONFIG_PATH),
    plannerConfig: { ...loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH), mode: 'jev-only' as const },
    finnhub: null,
    edgar: null,
    jevScreener: null,
    stocks: setup.stocks,
    haltFile: join(dir, 'HALT'),
    clock: { now: setup.nowMs, sleep: async () => {} },
    tickIntervalMs: 60_000,
    reconcileIntervalMs: 60_000,
    readGbpUsdRate: async () => setup.gbpUsd(),
    ...setup.extra,
  });
  try {
    await run({ ...stores, service, haltFile: join(dir, 'HALT') });
  } finally {
    await service.stop();
    for (const store of Object.values(stores)) {
      try { store.close(); } catch { /* already closed */ }
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test('Spec early exit: one blocked by a closed London market late on Monday is still placed on Tuesday morning', async () => {
  const state = { nowMs: Date.parse('2026-12-07T23:58:00.000Z'), exchangeOpen: false, closeCalls: 0, refuseNextClose: false };
  await withService({ nowMs: () => state.nowMs, broker: vodBroker(state), stocks: [{ symbol: 'VOD.L', market: 'UK' }], gbpUsd: () => 1.25 }, async ({ service, loopStore }) => {
    loopStore.addPendingEarlyExit('2026-12-07', 'VOD.L', 9001, new Date(state.nowMs).toISOString());
    await service.tick();
    assert.equal(state.closeCalls, 0);

    state.nowMs = Date.parse('2026-12-08T09:00:00.000Z');
    state.exchangeOpen = true;
    await service.tick();
    assert.equal(state.closeCalls, 1);
    assert.deepEqual(loopStore.pendingEarlyExits(), []);
  });
});

test('Spec early exit: a close eToro never received keeps the exit pending, and the next tick sends it again', async () => {
  const state = { nowMs: Date.parse('2026-12-07T10:00:00.000Z'), exchangeOpen: true, closeCalls: 0, refuseNextClose: true };
  await withService({ nowMs: () => state.nowMs, broker: vodBroker(state), stocks: [{ symbol: 'VOD.L', market: 'UK' }], gbpUsd: () => 1.25 }, async ({ service, loopStore, journal }) => {
    loopStore.addPendingEarlyExit('2026-12-07', 'VOD.L', 9001, new Date(state.nowMs).toISOString());
    await service.tick();
    assert.equal(state.closeCalls, 1);
    assert.equal(journal.recent(5)[0].state, 'refused');
    assert.deepEqual(loopStore.pendingEarlyExits(), [{ symbol: 'VOD.L', positionId: 9001 }]);

    state.nowMs += 60_000;
    await service.tick();
    assert.equal(state.closeCalls, 2);
    assert.deepEqual(loopStore.pendingEarlyExits(), []);
  });
});

test('Spec drawdown halt: a halt already in force closes the held position even while the pound rate is missing', async () => {
  const state = { nowMs: Date.parse('2026-12-07T10:00:00.000Z'), exchangeOpen: true, closeCalls: 0, refuseNextClose: false };
  await withService({ nowMs: () => state.nowMs, broker: vodBroker(state), stocks: [{ symbol: 'VOD.L', market: 'UK' }], gbpUsd: () => null }, async ({ service, riskStore, loopStore }) => {
    // US$10,000.00 then US$8,800.00 is a 12% drawdown, past the 10% halt.
    service.riskEngine.markEquity({ at: '2026-12-07T08:00:00.000Z', equityCents: 1_000_000, cashCents: 1_000_000, heldOrders: [], positions: [] });
    service.riskEngine.markEquity({ at: '2026-12-07T09:00:00.000Z', equityCents: 880_000, cashCents: 880_000, heldOrders: [], positions: [] });
    assert.equal(riskStore.lossHalted(), true);

    await service.tick();
    assert.ok(loopStore.events(10).some(e => e.summary.startsWith('Incomplete position valuation')));
    assert.equal(state.closeCalls, 1);
  });
});

test('Spec escalation: a second escalating item while the US re-plan it started still runs takes no slot', async () => {
  const nowMs = Date.parse('2026-12-07T12:00:00.000Z');
  let releasePlanner: () => void = () => {};
  const plannerRunning = new Promise<void>(resolve => { releasePlanner = resolve; });
  let plannerCalls = 0;
  const finnhub: Finnhub = {
    async companyNews() {
      return [
        { externalId: 'fh-201', headline: 'Apple cuts iPhone build plan', summary: 'Supply chain report', publisher: 'Reuters', source: 'finnhub', url: 'https://example.com/1', publishedAt: '2026-12-07T11:50:00.000Z' },
        { externalId: 'fh-202', headline: 'Apple faces EU fine', summary: 'Regulator decision', publisher: 'Reuters', source: 'finnhub', url: 'https://example.com/2', publishedAt: '2026-12-07T11:55:00.000Z' },
      ];
    },
  };
  const jevScreener = createJevScreener({
    client: {
      async systemOne() {
        return {
          model: 'jev-latest',
          answers: {
            ticker_forward: { type: 'choice', choice: 'AAPL', confidence: 0.9, probabilities: {} },
            ticker_reversed: { type: 'choice', choice: 'AAPL', confidence: 0.9, probabilities: {} },
            material: { type: 'noul', noul: 0.9 },
            direction: { type: 'choice', choice: 'negative', confidence: 0.8, probabilities: {} },
            contradicts: { type: 'noul', noul: 0.2 },
            promo: { type: 'noul', noul: 0.05 },
            escalate: { type: 'noul', noul: 0.95 },
          } as any,
          usage: { input_tokens: 400, output_tokens: 10 },
        };
      },
    },
  });
  const broker: BrokerAdapter = {
    ...vodBroker({ nowMs, exchangeOpen: true, closeCalls: 0, refuseNextClose: false }),
    async portfolio() { return { cashCents: 1_000_000, heldOrders: [], positions: [] }; },
    async search() { return [{ instrumentId: 1001, symbol: 'AAPL', displayName: 'Apple Inc', exchangeId: 4, isOpen: false, isExchangeOpen: false, currentRate: 205 }]; },
    async instruments() { return [{ instrumentId: 1001, symbol: 'AAPL' }]; },
    async rates() { return [{ instrumentId: 1001, ask: 205, bid: 204.9, lastExecution: 205, date: new Date(nowMs - 5_000).toISOString() }]; },
  };
  await withService({
    nowMs: () => nowMs, broker, stocks: [{ symbol: 'AAPL', market: 'US', cik: 320193 }], gbpUsd: () => 1.25,
    extra: {
      finnhub, jevScreener,
      runPlanner: (async () => { plannerCalls++; await plannerRunning; throw new Error('released'); }) as any,
    },
  }, async ({ service, plannerStore, loopStore }) => {
    await service.tick();
    assert.equal(plannerCalls, 1);
    assert.equal(plannerStore.escalationsOn('2026-12-07'), 1);
    assert.ok(loopStore.events(20).some(e => e.summary === 'Re-plan already running; no escalation slot used'));
    releasePlanner();
    await service.flush();
  });
});

// Intent: the Phase 0 brief - FLATTEN cancels the app's resting orders and closes its positions
// while leaving the data/HALT freeze-all in force: with a halt file present nothing is written.
test('Spec flatten: a halt file freezes flatten; without it the resting buy is cancelled and the position closed once, and AI stays paused', async () => {
  const state = { nowMs: Date.parse('2026-12-07T10:00:00.000Z'), exchangeOpen: true, closeCalls: 0, refuseNextClose: false, cancelCalls: 0 };
  let plannerRuns = 0;
  const runPlanner = (async () => { plannerRuns++; throw new Error('the planner is not called under flatten'); }) as unknown as TradingServiceOptions['runPlanner'];
  await withService({ nowMs: () => state.nowMs, broker: vodBroker(state), stocks: [{ symbol: 'VOD.L', market: 'UK' }], gbpUsd: () => 1.25, extra: { runPlanner } },
    async ({ service, journal, riskStore, loopStore, haltFile }) => {
      // A Vodafone buy eToro holds as WaitingForMarket (status 11).
      const resting = await journal.submitOpen({ open: async () => ({ orderId: 55501 }) }, { symbol: 'VOD.L', instrument: etoroKey(7078), units: 10, limitRate: 68.2, stopLossRate: 66.84, takeProfitRate: 70.93 });
      await journal.reconcile({ lookupOpen: async () => ({ state: 'pending', waitingForMarket: true }), lookupClose: async () => ({ state: 'pending' }),
        portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [] }), closedPositions: async () => [] });
      assert.equal(journal.get(resting.id)!.state, 'pending');

      service.setFlatten(true, 'the dashboard');
      writeFileSync(haltFile, '');
      await service.tick();
      assert.deepEqual([state.cancelCalls, state.closeCalls], [0, 0]);
      assert.deepEqual(journal.unresolved().map(intent => intent.id), [resting.id]);
      assert.ok(riskStore.events(5).some(event => event.kind === 'block' && event.gate === 1 && /^Kill switch on: halt file/.test(event.limit)));

      rmSync(haltFile);
      state.nowMs += 60_000;
      await service.tick();
      assert.deepEqual([state.cancelCalls, state.closeCalls], [1, 1]);
      const close = journal.recent(5).find(intent => intent.kind === 'close')!;
      assert.equal(journal.attributionOf(close.id)!.exitReason, 'flatten');
      assert.deepEqual(journal.unresolved().map(intent => intent.subject).sort(), ['instrument:etoro:7078', 'order:55501', 'position:9001']);

      state.nowMs += 60_000;
      await service.tick();
      assert.deepEqual([state.cancelCalls, state.closeCalls], [1, 1]);
      assert.equal(plannerRuns, 0);
      assert.equal(service.getState().aiPausedFor, 'flatten on');
      assert.deepEqual(loopStore.events(40).filter(event => event.kind === 'ai-paused').map(event => event.summary), ['Planner and Jev paused: flatten on', `Planner and Jev paused: kill switch on (halt file ${haltFile} exists)`]);
    });
});