import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrokerAdapter } from '../broker/adapter.ts';
import { ETORO_VENUE, etoroKey } from '../broker/adapters/etoro/venue.ts';
import { openJevStore } from '../jev/store.ts';
import { openMarketStore } from './store.ts';
import { openTiingoStore } from './tiingo-store.ts';
import { makeDeploymentBindingRecord, verifyDeploymentBinding } from './deployment-binding.ts';
import { openJournal } from '../orders/journal.ts';
import { openPlannerStore } from '../planner/store.ts';
import { loadPlannerConfig } from '../planner/config.ts';
import { loadRiskConfig } from '../risk/config.ts';
import { openRiskStore } from '../risk/store.ts';
import { createTradingService } from '../loop/service.ts';
import { openLoopStore } from '../loop/store.ts';

test('approved licensed-feed plan: an unready engine retries a pending close, blocks calls and buys, and shows the wait and retry in Overview', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'feed-safety-'));
  let now = Date.parse('2026-12-08T14:35:00Z');
  const instrument = etoroKey(7078);
  let opens = 0, closes = 0, plans = 0, polls = 0;
  const broker: BrokerAdapter = {
    ...ETORO_VENUE,
    async portfolio() { return { cashCents: 500_000, heldOrders: [], positions: [{ positionId: 9001, instrument, units: 100, openRate: 68, stopLossRate: 64, takeProfitRate: 74 }] }; },
    async eligibility(symbols) { return symbols.map(symbol => ({ symbol, instrument, canOpen: true, canClose: true, allowOpenPosition: true, allowEntryOrders: true, fractionalUnits: true, maxUnits: 10000, minimumCents: 1000, allowedOrderQuantityType: 'All', unitsQuantityType: 'Fractional' })); },
    async open() { opens++; return { orderId: 1 }; },
    async lookupOpen() { return { state: 'unknown' }; },
    async close(_id, _instrument, _request, guard) { guard?.(); closes++; return { orderId: 9901 }; },
    async lookupClose() { return { state: 'pending' }; },
    async closedPositions() { return []; },
    async cancel() { return { accepted: true }; },
    async editStops() { return { accepted: true }; },
    async search() { return [{ instrumentId: 7078, symbol: 'VOD.L', displayName: 'Generated', exchangeId: 7, isCurrentlyTradable: true, currentRate: 68 }]; },
    async instruments() { return [{ instrumentId: 7078, symbol: 'VOD.L' }]; },
    async rates() { return [{ instrumentId: 7078, ask: 68.2, bid: 68, lastExecution: 68.1, date: new Date(now - 5_000).toISOString() }]; },
    async candles() { return { bars: [], rejected: 0 }; },
  };
  const riskStore = openRiskStore(join(dir, 'risk.sqlite'));
  const marketStore = openMarketStore(join(dir, 'market.sqlite'));
  const journal = openJournal(join(dir, 'orders.sqlite'), () => new Date(now));
  const jevStore = openJevStore(join(dir, 'jev.sqlite'));
  const plannerStore = openPlannerStore(join(dir, 'planner.sqlite'));
  const loopStore = openLoopStore(join(dir, 'loop.sqlite'));
  const feedStore = openTiingoStore(':memory:');
  const binding = verifyDeploymentBinding(makeDeploymentBindingRecord('anthropic-api', 'personal', 'stand-in-key', 'Generated account proof'), 'stand-in-key');
  const service = createTradingService({ broker, riskStore, marketStore, journal, jevStore, plannerStore, loopStore,
    riskConfig: loadRiskConfig(), plannerConfig: { ...loadPlannerConfig(), mode: 'jev-only' },
    finnhub: null, edgar: null, jevScreener: null, stocks: [{ symbol: 'VOD.L', market: 'UK' }, { symbol: 'ACME', market: 'US' }],
    haltFile: join(dir, 'HALT'), clock: { now: () => now, sleep: async () => {} }, readGbpUsdRate: async () => 1.25,
    feedPolicy: { source: 'tiingo', generation: 'test-generation' },
    feedPlanning: { store: feedStore, plans: plannerStore, binding },
    feedScheduler: { runDue: async () => { assert.equal(closes, 1); polls++; }, drain: async () => {} },
    runPlanner: async () => { plans++; throw new Error('unexpected planner call'); },
  });
  try {
    assert.deepEqual(service.getState().plans.next, { market: 'us', at: null });
    let reads = 0;
    const priceAt = feedStore.priceAt;
    feedStore.priceAt = (symbol, at) => { assert.equal(closes, 1); reads++; return priceAt(symbol, at); };
    loopStore.addPendingEarlyExit('2026-12-08', 'VOD.L', 9001, new Date(now).toISOString());
    await service.tick();
    await service.flush();
    assert.equal(opens, 0);
    assert.equal(plans, 0);
    assert.equal(closes, 1);
    assert.equal(polls, 1);
    assert.deepEqual(loopStore.pendingEarlyExits(), []);
    jevStore.recordChartScreen({ symbol: 'ACME', at: new Date(now),
      result: { entryMatch: 0.9, invalidated: 0.05, model: 'recorded', inputTokens: 80, outputTokens: 5, costMicros: 3 } });
    assert.equal(jevStore.recentChartScreens(40).length, 1);
    assert.deepEqual(service.chartData().chartScreens, []);
    const before = reads;
    const dashboard = service.getState();
    assert.equal(reads, before, 'no feed snapshots while the catch-up retry is held');
    assert.deepEqual(dashboard.plans.next, { market: 'us', at: '2026-12-08T14:40:00.000Z' });
    assert.equal(dashboard.plans.uk, null);
    assert.deepEqual(dashboard.jev.chartScreens, []);
    now = Date.parse('2026-12-08T14:40:00Z');
    assert.deepEqual(service.getState().plans.next, { market: 'us', at: null, status: 'waiting' });

    // The in-window delay runs from the attempt, even if the feed read takes a minute.
    now = Date.parse('2026-12-09T14:10:00Z');
    assert.deepEqual(service.getState().plans.next, { market: 'us', at: null });
    feedStore.priceAt = (symbol, at) => { now = Date.parse('2026-12-09T14:11:00Z'); return priceAt(symbol, at); };
    await service.tick();
    await service.flush();
    feedStore.priceAt = priceAt;
    assert.deepEqual(service.getState().plans.next, { market: 'us', at: '2026-12-09T14:15:00.000Z' });
    now = Date.parse('2026-12-09T14:15:00Z');
    assert.deepEqual(service.getState().plans.next, { market: 'us', at: null, status: 'waiting' });

    await t.test('Desktop polling and control replies must not read Tiingo bars while a plan waits for data', async () => {
      const waiting = { market: 'us', at: null, status: 'waiting' } as const;
      let barReads = 0;
      const snapshotBars = feedStore.snapshotBars;
      feedStore.snapshotBars = (...args) => { barReads++; return snapshotBars(...args); };
      for (let i = 0; i < 3; i++) assert.deepEqual(service.getState().plans.next, waiting);
      assert.equal(barReads, 0);

      feedStore.snapshotBars = () => { barReads++; throw new Error('Feed history unavailable'); };
      assert.deepEqual(service.getState().plans.next, waiting);
      assert.equal(barReads, 0);
      now = Date.parse('2026-12-10T14:10:00Z');
      await service.tick();
      await service.flush();
      assert.equal(barReads, 1);
      now = Date.parse('2026-12-10T14:15:00Z');
      assert.deepEqual(service.getState().plans.next, waiting);
      assert.equal(barReads, 1);
    });
  } finally {
    await service.stop();
    for (const store of [feedStore, loopStore, plannerStore, jevStore, journal, marketStore, riskStore]) store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
