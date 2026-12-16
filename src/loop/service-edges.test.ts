// Intent: the Phase 0 runtime-hygiene goal's loop edge cases - an early exit blocked at night is still
// tried after London midnight, a close eToro never received leaves the exit pending, a drawdown
// halt already in force still closes positions while a valuation gap stops equity marking, and a
// news item that arrives while its market's re-plan runs takes no escalation slot. Broker answers
// are shaped as eToro Demo returned them for Vodafone (instrument 7078), Apple (1001) and
// Microsoft (1004).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrokerAdapter, Candle } from '../broker/adapter.ts';
import { ETORO_VENUE, etoroKey } from '../broker/adapters/etoro/venue.ts';
import { saxoVenue } from '../broker/adapters/saxo/venue.ts';
import { DEFAULT_REAL_CONFIG_PATH, loadRealRiskConfig } from '../real/config.ts';
import { openRealStore } from '../real/store.ts';
import { NotSentError } from '../broker/errors.ts';
import { createJevScreener } from '../jev/client.ts';
import { openJevStore } from '../jev/store.ts';
import { tradingHours } from '../market/calendar.ts';
import { openMarketStore, type MarketStore } from '../market/store.ts';
import type { Finnhub } from '../news/finnhub.ts';
import { openJournal } from '../orders/journal.ts';
import { runSessionPlan } from '../planner/agents.ts';
import { DEFAULT_PLANNER_CONFIG_PATH, loadPlannerConfig } from '../planner/config.ts';
import type { SessionPlan } from '../planner/schema.ts';
import { seedScheduledPlan } from '../planner/test-plans.ts';
import { openPlannerStore } from '../planner/store.ts';
import { DEFAULT_CONFIG_PATH, loadRiskConfig } from '../risk/config.ts';
import { openRiskStore } from '../risk/store.ts';
import type { RiskStore } from '../risk/store.ts';
import { random } from '../risk/test-inputs.ts';
import type { WatchedStock } from '../watchlist.ts';
import { DEFAULT_SCHEDULE } from '../schedule/config.ts';
import { createTradingService } from './service.ts';
import type { TradingServiceOptions } from './service.ts';
import { openLoopStore } from './store.ts';

const VOD_POSITION = { positionId: 9001, instrument: etoroKey(7078), units: 100, openRate: 68, stopLossRate: 64, takeProfitRate: 74 };

function vodBroker(state: { nowMs: number; exchangeOpen: boolean; closeCalls: number; refuseNextClose: boolean; cancelCalls?: number }): BrokerAdapter {
  return {
    ...ETORO_VENUE,
    async portfolio() {
      return { cashCents: 500_000, heldOrders: [], positions: [VOD_POSITION] };
    },
    async eligibility(symbols) {
      return symbols.map(symbol => ({
        symbol, instrument: etoroKey(7078), canOpen: true, canClose: true, allowOpenPosition: true, allowEntryOrders: true,
        fractionalUnits: true, maxUnits: 10000, minimumCents: 1000, allowedOrderQuantityType: 'All', unitsQuantityType: 'Fractional',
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
      return [{ instrumentId: 7078, symbol: 'VOD.L', displayName: 'Vodafone', exchangeId: 7, isCurrentlyTradable: state.exchangeOpen, currentRate: 68 }];
    },
    async instruments() { return [{ instrumentId: 7078, symbol: 'VOD.L' }]; },
    async rates() { return [{ instrumentId: 7078, ask: 68.2, bid: 68.0, lastExecution: 68.1, date: new Date(state.nowMs - 5_000).toISOString() }]; },
    async candles() { return { bars: [], rejected: 0 }; },
  };
}

// Apple on eToro Demo with an empty book, its rate read 5 s before the clock. onPortfolio runs as the tick's
// portfolio read is answered, which comes before planning in a tick.
function aaplBroker(state: { nowMs: number; exchangeOpen: boolean; closeCalls: number; refuseNextClose: boolean }, onPortfolio = () => {}): BrokerAdapter {
  return {
    ...vodBroker(state),
    async portfolio() { onPortfolio(); return { cashCents: 1_000_000, heldOrders: [], positions: [] }; },
    async search() { return [{ instrumentId: 1001, symbol: 'AAPL', displayName: 'Apple Inc', exchangeId: 4, isCurrentlyTradable: false, currentRate: 205 }]; },
    async instruments() { return [{ instrumentId: 1001, symbol: 'AAPL' }]; },
    async rates() { return [{ instrumentId: 1001, ask: 205, bid: 204.9, lastExecution: 205, date: new Date(state.nowMs - 5_000).toISOString() }]; },
  };
}

// Stands in for slow market-store reads while a scheduled plan's snapshots are built: once arm() is called
// from the broker's portfolio read, the next market-store read moves the clock to builtAt.
function slowSnapshots(state: { nowMs: number }) {
  let armed = false;
  const slow = {
    builtAt: 0,
    // Runs as the clock moves to builtAt, standing for something that happens while snapshots are built.
    onBuilt: undefined as (() => void) | undefined,
    arm: () => { armed = true; },
    install(marketStore: MarketStore) {
      const observations = marketStore.observations.bind(marketStore);
      marketStore.observations = (...args) => {
        if (armed) { state.nowMs = slow.builtAt; armed = false; slow.onBuilt?.(); }
        return observations(...args);
      };
    },
  };
  return slow;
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

// reading, when given, stands between the loop and its risk store, as a database that is slow to answer.
async function withService(
  setup: { nowMs: () => number; broker: BrokerAdapter; stocks: WatchedStock[]; gbpUsd: () => number | null; extra?: Partial<TradingServiceOptions>; reading?: (store: RiskStore) => RiskStore },
  run: (ctx: ReturnType<typeof openStores> & { service: ReturnType<typeof createTradingService>; haltFile: string }) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-edges-'));
  const stores = openStores(dir, setup.nowMs);
  const service = createTradingService({
    broker: setup.broker,
    ...stores,
    riskStore: setup.reading ? setup.reading(stores.riskStore) : stores.riskStore,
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
    runPlanner: runSessionPlan,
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
    async search() { return [{ instrumentId: 1001, symbol: 'AAPL', displayName: 'Apple Inc', exchangeId: 4, isCurrentlyTradable: false, currentRate: 205 }]; },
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
    seedScheduledPlan(plannerStore, 'uk', '2026-12-07');
    await service.tick();
    assert.equal(plannerCalls, 1);
    assert.equal(plannerStore.escalationsOn('2026-12-07'), 1);
    assert.ok(loopStore.events(20).some(e => e.summary === 'Re-plan already running; no escalation slot used'));
    releasePlanner();
    await service.flush();
  });
});

// Intent (the Windows restart of 9 Dec 2026): the engine came back at 14:42 London, 12 minutes after
// the US window closed, and that day had no plan. A stopped engine that starts after its planning window
// builds each market's scheduled plan once, and names the window it missed.
test('Spec catch-up: an engine restarted at 14:42 London on 9 Dec 2026 builds the day\'s US and UK plans once each', async () => {
  const state = { nowMs: Date.parse('2026-12-09T14:42:00.000Z'), exchangeOpen: true, closeCalls: 0, refuseNextClose: false };
  await withService({ nowMs: () => state.nowMs, broker: aaplBroker(state), stocks: [{ symbol: 'AAPL', market: 'US', cik: 320193 }], gbpUsd: () => 1.25 }, async ({ service, plannerStore, loopStore }) => {
    for (let check = 0; check < 4; check++) {
      await service.tick();
      await service.flush();
      state.nowMs += 30_000;
    }
    for (const market of ['uk', 'us'] as const) {
      assert.equal(plannerStore.plansForDay('2026-12-09').filter(plan => plan.market === market).length, 1, market);
      assert.equal(plannerStore.latestPlan('2026-12-09', market)?.trigger, 'scheduled');
    }
    const caught = loopStore.events(50).filter(event => event.summary.startsWith('Catching up the US plan'));
    assert.equal(caught.length, 1);
    assert.match(caught[0].summary, /window starting 2026-12-09T14:00:00\.000Z was missed/);
  });
});

// Intent: a catch-up run that saves no plan is tried again no sooner than 5 minutes later.
test('Spec catch-up: a catch-up run that saves no plan is retried no sooner than 5 minutes later', async () => {
  const state = { nowMs: Date.parse('2026-12-09T14:42:00.000Z'), exchangeOpen: true, closeCalls: 0, refuseNextClose: false };
  let usRuns = 0;
  // Each run takes 6 simulated minutes before it fails, so a cooldown counted from the start would already
  // be over when it ends.
  const runPlanner = (async (options: { market: 'uk' | 'us' }) => {
    if (options.market === 'us') { usRuns++; state.nowMs += 6 * 60_000; }
    throw new Error('planner unavailable');
  }) as any;
  await withService({ nowMs: () => state.nowMs, broker: aaplBroker(state), stocks: [{ symbol: 'AAPL', market: 'US', cik: 320193 }], gbpUsd: () => 1.25, extra: { runPlanner } }, async ({ service }) => {
    const checkAt = async (iso: string) => { state.nowMs = Date.parse(iso); await service.tick(); await service.flush(); };
    await checkAt('2026-12-09T14:42:00.000Z');
    assert.equal(usRuns, 1);
    // The run ended at 14:48:00 on its own clock; 14:52:59 is 4 minutes 59 seconds later.
    await checkAt('2026-12-09T14:48:30.000Z');
    await checkAt('2026-12-09T14:52:59.000Z');
    assert.equal(usRuns, 1);
    await checkAt('2026-12-09T14:53:00.000Z');
    assert.equal(usRuns, 2);
  });
});

test('Overview shows a plan being written, its five-minute retry and the next window past the catch-up cutoff', async () => {
  const state = { nowMs: Date.parse('2026-12-09T16:10:00Z'), exchangeOpen: true, closeCalls: 0, refuseNextClose: false };
  let finish!: () => void;
  const writing = new Promise<void>(resolve => { finish = resolve; });
  await withService({
    nowMs: () => state.nowMs, broker: aaplBroker(state), stocks: [{ symbol: 'AAPL', market: 'US' }], gbpUsd: () => 1.25,
    extra: { runPlanner: async () => { await writing; throw new Error('No plan saved'); } },
  }, async ({ service }) => {
    await service.tick();
    try {
      assert.deepEqual(service.getState().plans.next, { market: 'us', at: null, status: 'writing' });
    } finally {
      state.nowMs = Date.parse('2026-12-09T16:11:00Z');
      finish();
      await service.flush();
    }
    assert.deepEqual(service.getState().plans.next, { market: 'us', at: '2026-12-09T16:16:00.000Z' });
    state.nowMs = Date.parse('2026-12-09T20:28:00Z');
    await service.tick();
    await service.flush();
    assert.deepEqual(service.getState().plans.next, { market: 'uk', at: '2026-12-10T07:30:00.000Z' });
  });
});

test('Overview shows the US window before a later UK catch-up retry', async () => {
  const state = { nowMs: Date.parse('2026-12-09T13:58:00Z'), exchangeOpen: false, closeCalls: 0, refuseNextClose: false };
  await withService({
    nowMs: () => state.nowMs, broker: vodBroker(state), stocks: [{ symbol: 'VOD.L', market: 'UK' }], gbpUsd: () => 1.25,
    extra: { runPlanner: async () => { throw new Error('No plan saved'); } },
  }, async ({ service }) => {
    await service.tick();
    await service.flush();
    assert.deepEqual(service.getState().plans.next, { market: 'us', at: '2026-12-09T14:00:00.000Z' });
  });
});

// Intent: a plan is admitted at the moment the planner would start, not the tick's earlier moment; a check
// that began 30 seconds before the cutoff and spent a minute on the broker starts no catch-up.
test('Spec catch-up: a check begun before the 20:30 London cutoff that reaches planning after it starts no US catch-up', async () => {
  const state = { nowMs: Date.parse('2026-12-09T20:29:30.000Z'), exchangeOpen: true, closeCalls: 0, refuseNextClose: false };
  const broker = aaplBroker(state);
  const slow: BrokerAdapter = { ...broker, async portfolio() { state.nowMs += 60_000; return broker.portfolio(); } };
  let usRuns = 0;
  const runPlanner = (async (options: { market: 'uk' | 'us' }) => { if (options.market === 'us') usRuns++; throw new Error('not reached'); }) as any;
  await withService({ nowMs: () => state.nowMs, broker: slow, stocks: [{ symbol: 'AAPL', market: 'US', cik: 320193 }], gbpUsd: () => 1.25, extra: { runPlanner } }, async ({ service }) => {
    await service.tick();
    await service.flush();
    assert.equal(usRuns, 0);
  });
});

// Intent (the missed-plan fix, cron rule): under a cron decision schedule the engine starts a catch-up only
// while a decision fire is still ahead of the moment it admits the plan, not of the tick's earlier moment.
// The schedule decides at 20:00 London (15:00 New York) and a slow portfolio read moves the clock 30 seconds.
test('Spec catch-up: under a cron decision schedule a US catch-up starts while a fire is ahead, and not once the fire is the current moment', async () => {
  const usRunsFrom = async (startIso: string) => {
    const state = { nowMs: Date.parse(startIso), exchangeOpen: true, closeCalls: 0, refuseNextClose: false };
    const broker = aaplBroker(state);
    const slow: BrokerAdapter = { ...broker, async portfolio() { state.nowMs += 30_000; return broker.portfolio(); } };
    let usRuns = 0;
    const runPlanner = (async (options: { market: 'uk' | 'us' }) => { if (options.market === 'us') usRuns++; throw new Error('not saved'); }) as any;
    await withService({ nowMs: () => state.nowMs, broker: slow, stocks: [{ symbol: 'AAPL', market: 'US', cik: 320193 }], gbpUsd: () => 1.25,
      extra: { runPlanner, schedule: { mode: 'cron', cron: '0 20 * * 1-5', timeZone: 'Europe/London' } } }, async ({ service }) => {
      await service.tick();
      await service.flush();
      assert.deepEqual(service.getState().plans.next, { market: 'uk', at: '2026-12-10T07:30:00.000Z' }, 'Overview skips a retry after the last decision');
    });
    return usRuns;
  };
  // Admitted at 19:59:00, a minute before the fire.
  assert.equal(await usRunsFrom('2026-12-09T19:58:30.000Z'), 1);
  // Admitted at 20:00:00, the fire itself, which is no longer ahead.
  assert.equal(await usRunsFrom('2026-12-09T19:59:30.000Z'), 0);
});

// Intent (the missed-plan fix, cron rule, read as the planner starts): a catch-up admitted a moment before
// the schedule's last decision, whose snapshots finish at that decision, starts no plan, though the session
// cutoff (20:30 London) is still ahead; admitted the same way with snapshots finishing 15 seconds before the
// same 20:00 fire, it starts.
test('Spec catch-up: under a cron decision schedule a US catch-up admitted before the last fire starts no plan when its snapshots reach that fire', async () => {
  const usRunsFrom = async (builtAt: string) => {
    const state = { nowMs: Date.parse('2026-12-09T19:59:30.000Z'), exchangeOpen: true, closeCalls: 0, refuseNextClose: false };
    const slow = slowSnapshots(state);
    slow.builtAt = Date.parse(builtAt);
    let usRuns = 0;
    const runPlanner = (async (options: { market: 'uk' | 'us' }) => { if (options.market === 'us') usRuns++; throw new Error('not saved'); }) as any;
    let ended = 0;
    await withService({ nowMs: () => state.nowMs, broker: aaplBroker(state, slow.arm), stocks: [{ symbol: 'AAPL', market: 'US', cik: 320193 }], gbpUsd: () => 1.25,
      extra: { runPlanner, schedule: { mode: 'cron', cron: '0 20 * * 1-5', timeZone: 'Europe/London' } } }, async ({ service, plannerStore, marketStore, loopStore }) => {
      seedScheduledPlan(plannerStore, 'uk', '2026-12-09');
      slow.install(marketStore);
      await service.tick();
      await service.flush();
      ended = loopStore.events(50).filter(event => event.summary === 'US plan not started: past its catch-up cutoff or last decision').length;
    });
    return { usRuns, ended };
  };
  assert.deepEqual(await usRunsFrom('2026-12-09T20:00:00.000Z'), { usRuns: 0, ended: 1 });
  assert.deepEqual(await usRunsFrom('2026-12-09T19:59:45.000Z'), { usRuns: 1, ended: 0 });
});

// Intent: a window missed while the kill switch held the AI paused is planned once the pause lifts.
test('Spec catch-up: a US window missed during a kill switch is planned once, after it is switched off', async () => {
  const state = { nowMs: Date.parse('2026-12-09T14:05:00.000Z'), exchangeOpen: true, closeCalls: 0, refuseNextClose: false };
  await withService({ nowMs: () => state.nowMs, broker: aaplBroker(state), stocks: [{ symbol: 'AAPL', market: 'US', cik: 320193 }], gbpUsd: () => 1.25 }, async ({ service, plannerStore }) => {
    service.setKillSwitch(true, 'catch-up-test');
    await service.tick();
    state.nowMs = Date.parse('2026-12-09T15:10:00.000Z');
    await service.tick();
    await service.flush();
    assert.equal(plannerStore.hasScheduledPlan('2026-12-09', 'us'), false);
    service.setKillSwitch(false, 'catch-up-test-clear');
    for (let check = 0; check < 3; check++) { state.nowMs += 30_000; await service.tick(); await service.flush(); }
    assert.equal(plannerStore.plansForDay('2026-12-09').filter(plan => plan.market === 'us').length, 1);
  });
});

// Intent: no scheduled US plan is written for a day the New York Stock Exchange is closed. A US window set
// at 18:45 New York runs 23:45 to 00:15 London in December, so it admits 24 Dec, an early close, at 23:59:50
// London; its snapshots take until 00:00:10 on Christmas Day, still inside the window, and the planner it
// starts then still writes 24 Dec's plan rather than one for Christmas, when NYSE is closed.
test('Spec schedule: a US plan admitted just before London midnight on 24 Dec and started after it is written for 24 Dec, not Christmas', async () => {
  const state = { nowMs: Date.parse('2026-12-24T23:59:50.000Z'), exchangeOpen: false, closeCalls: 0, refuseNextClose: false };
  const shipped = loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH);
  const plannerConfig = { ...shipped, mode: 'jev-only' as const, schedule: { ...shipped.schedule, usTime: '18:45', timeZone: 'America/New_York' } };
  const slow = slowSnapshots(state);
  slow.builtAt = Date.parse('2026-12-25T00:00:10.000Z');
  let plannerRuns = 0;
  const runPlanner: TradingServiceOptions['runPlanner'] = async options => { plannerRuns++; return runSessionPlan(options); };
  await withService({
    nowMs: () => state.nowMs, broker: aaplBroker(state, slow.arm), stocks: [{ symbol: 'AAPL', market: 'US', cik: 320193 }], gbpUsd: () => 1.25,
    extra: { plannerConfig, runPlanner },
  }, async ({ service, plannerStore, marketStore }) => {
    slow.install(marketStore);
    await service.tick();
    await service.flush();
    assert.equal(plannerRuns, 1);
    assert.equal(plannerStore.latestPlan('2026-12-24', 'us')?.generatedAt, '2026-12-25T00:00:10.000Z');
    assert.equal(plannerStore.latestPlan('2026-12-25', 'us'), null);
  });
});

// Intent (README: before London and New York open, AI analysts write the day's plan): the US plan starts
// before New York opens, also on 15 March 2027, when New York is on daylight time and London is not, so the
// 09:00 to 09:30 New York window is 13:00 to 13:30 London. A check that begins inside the window but whose
// broker read returns after the 13:30 open still starts the day's plan, as a catch-up at that moment, as does
// one whose read returns before it. Its dashboard state names the window in New York time. The UK plan is
// saved first, so the runs counted are the US plan's.
test('Spec schedule: a check whose broker read crosses the 13:30 London open on 15 Mar 2027 catches the US plan up, and one that returns before it starts it in the window', async () => {
  const state = { nowMs: 0, exchangeOpen: false, closeCalls: 0, refuseNextClose: false };
  // The moment the portfolio read returns, standing for a slow answer from the broker.
  let portfolioReturnsAt = 0;
  let plannerRuns = 0;
  const runPlanner: TradingServiceOptions['runPlanner'] = async options => { plannerRuns++; return runSessionPlan(options); };
  const broker = aaplBroker(state, () => { state.nowMs = portfolioReturnsAt; });
  await withService({
    nowMs: () => state.nowMs, broker, stocks: [{ symbol: 'AAPL', market: 'US', cik: 320193 }], gbpUsd: () => 1.25,
    extra: { runPlanner },
  }, async ({ service, plannerStore }) => {
    seedScheduledPlan(plannerStore, 'uk', '2027-03-15');
    state.nowMs = Date.parse('2027-03-15T13:29:45.000Z');
    portfolioReturnsAt = Date.parse('2027-03-15T13:30:05.000Z');
    await service.tick();
    await service.flush();
    assert.equal(plannerRuns, 1);
    assert.equal(plannerStore.latestPlan('2027-03-15', 'us')?.generatedAt, '2027-03-15T13:30:05.000Z');
    assert.deepEqual(service.getState().plans.times, { uk: '07:30 London', us: '09:00 New York' });
  });
  await withService({
    nowMs: () => state.nowMs, broker, stocks: [{ symbol: 'AAPL', market: 'US', cik: 320193 }], gbpUsd: () => 1.25,
    extra: { runPlanner },
  }, async ({ service, plannerStore }) => {
    seedScheduledPlan(plannerStore, 'uk', '2027-03-15');
    state.nowMs = Date.parse('2027-03-15T13:29:30.000Z');
    portfolioReturnsAt = Date.parse('2027-03-15T13:29:50.000Z');
    await service.tick();
    await service.flush();
    assert.equal(plannerRuns, 2);
    assert.equal(plannerStore.latestPlan('2027-03-15', 'us')?.generatedAt, '2027-03-15T13:29:50.000Z');
  });
});

// Intent (README: before London and New York open, AI analysts write the day's plan; the missed-plan fix:
// a missed plan is caught up until 30 minutes before the close): the plan's span is read again as the
// planner starts, after its market snapshots are built. On 15 March 2027 a check admitted at 13:29:50
// London whose snapshots finish after the 13:30 open still starts the plan, as a catch-up that names the
// missed window; one whose snapshots finish at 13:29:59 starts it in the window with no catch-up logged. A
// check admitted at 19:29:50, a minute-scale moment before the 19:30 London cutoff (15:30 New York), whose
// snapshots finish at 19:30:01 starts no plan, as does one admitted in the window while a kill switch is
// switched on as the snapshots finish.
test('Spec schedule: a US plan is read again as the planner starts: caught up past the open, refused past the catch-up cutoff or once the AI pause is on', async () => {
  const state = { nowMs: 0, exchangeOpen: false, closeCalls: 0, refuseNextClose: false };
  const slow = slowSnapshots(state);
  let plannerRuns = 0;
  const runPlanner: TradingServiceOptions['runPlanner'] = async options => { plannerRuns++; return runSessionPlan(options); };
  const cases = [
    { admittedAt: '2027-03-15T13:29:50.000Z', builtAt: '2027-03-15T13:30:01.000Z', pause: false, runs: 1, catchUp: true },
    { admittedAt: '2027-03-15T13:29:50.000Z', builtAt: '2027-03-15T13:29:59.000Z', pause: false, runs: 1, catchUp: false },
    { admittedAt: '2027-03-15T19:29:50.000Z', builtAt: '2027-03-15T19:30:01.000Z', pause: false, runs: 0, catchUp: false },
    { admittedAt: '2027-03-15T13:29:50.000Z', builtAt: '2027-03-15T13:29:59.000Z', pause: true, runs: 0, catchUp: false },
  ] as const;
  for (const { admittedAt, builtAt, pause, runs, catchUp } of cases) {
    await withService({
      nowMs: () => state.nowMs, broker: aaplBroker(state, slow.arm), stocks: [{ symbol: 'AAPL', market: 'US', cik: 320193 }], gbpUsd: () => 1.25,
      extra: { runPlanner },
    }, async ({ service, plannerStore, marketStore, loopStore }) => {
      seedScheduledPlan(plannerStore, 'uk', '2027-03-15');
      slow.install(marketStore);
      slow.onBuilt = pause ? () => service.setKillSwitch(true, 'while snapshots build') : undefined;
      plannerRuns = 0;
      state.nowMs = Date.parse(admittedAt);
      slow.builtAt = Date.parse(builtAt);
      await service.tick();
      await service.flush();
      const label = `${admittedAt} built ${builtAt}${pause ? ' paused' : ''}`;
      assert.equal(state.nowMs, Date.parse(builtAt), `${label}: the snapshots were built`);
      assert.equal(plannerRuns, runs, label);
      const summaries = loopStore.events(50).map(event => event.summary);
      assert.equal(plannerStore.latestPlan('2027-03-15', 'us')?.generatedAt ?? null, runs ? builtAt : null, label);
      assert.deepEqual(summaries.filter(summary => summary.startsWith('Catching up the US plan')).length, catchUp ? 1 : 0, label);
      assert.deepEqual(summaries.filter(summary => summary === 'US plan not started: past its catch-up cutoff or last decision').length, !pause && !runs ? 1 : 0, label);
      assert.deepEqual(summaries.filter(summary => summary.startsWith('US plan not started: planner paused')).length, pause ? 1 : 0, label);
    });
  }
  slow.onBuilt = undefined;
});

// Intent (README: before London and New York open, AI analysts write the day's plan): a US plan is stamped
// with the moment its window was last checked, as the planner starts, never later. On 15 March 2027 a plan
// checked in its window at 13:29:59 London whose planner first reads the clock after the 13:30 open is still
// stamped 13:29:59, and the planner's later reads of the clock stay live.
test('Spec schedule: a US plan checked in its window at 13:29:59 on 15 Mar 2027 is stamped then, though its planner reads the clock after the 13:30 open', async () => {
  const state = { nowMs: Date.parse('2027-03-15T13:29:59.000Z'), exchangeOpen: false, closeCalls: 0, refuseNextClose: false };
  let laterRead: string | null = null;
  const runPlanner: TradingServiceOptions['runPlanner'] = async options => {
    // A planner that reaches its first read of the clock after the open, as a slow start would.
    state.nowMs = Date.parse('2027-03-15T13:30:01.000Z');
    const plan = await runSessionPlan(options);
    laterRead = options.now!().toISOString();
    return plan;
  };
  await withService({
    nowMs: () => state.nowMs, broker: aaplBroker(state), stocks: [{ symbol: 'AAPL', market: 'US', cik: 320193 }], gbpUsd: () => 1.25,
    extra: { runPlanner },
  }, async ({ service, plannerStore }) => {
    seedScheduledPlan(plannerStore, 'uk', '2027-03-15');
    await service.tick();
    await service.flush();
    assert.equal(plannerStore.latestPlan('2027-03-15', 'us')?.generatedAt, '2027-03-15T13:29:59.000Z');
    assert.equal(laterRead, '2027-03-15T13:30:01.000Z');
  });
});

// Intent: each scheduled UK plan is written for the London session it was started for, so the scheduler,
// which looks plans up under that date, never takes it for another session's. A UK window set at 22:45
// Azores time runs 23:45 to 00:15 London in December, so it admits Tuesday 8 Dec at 23:59:50; its snapshots
// take until 00:00:10, still inside the window, and the planner it starts then still writes 8 Dec's plan,
// so Wednesday's window still starts Wednesday's plan.
test('Spec schedule: a UK plan admitted just before London midnight and started after it is written for that date, and the next day still gets its own', async () => {
  const state = { nowMs: Date.parse('2026-12-08T23:59:50.000Z'), exchangeOpen: false, closeCalls: 0, refuseNextClose: false };
  const shipped = loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH);
  const plannerConfig = { ...shipped, mode: 'jev-only' as const, schedule: { ...shipped.schedule, ukTime: '22:45', timeZone: 'Atlantic/Azores' } };
  const slow = slowSnapshots(state);
  slow.builtAt = Date.parse('2026-12-09T00:00:10.000Z');
  let plannerRuns = 0;
  const runPlanner: TradingServiceOptions['runPlanner'] = async options => { plannerRuns++; return runSessionPlan(options); };
  const broker: BrokerAdapter = { ...vodBroker(state), async portfolio() { slow.arm(); return { cashCents: 1_000_000, heldOrders: [], positions: [] }; } };
  await withService({
    nowMs: () => state.nowMs, broker, stocks: [{ symbol: 'VOD.L', market: 'UK' }], gbpUsd: () => 1.25,
    extra: { plannerConfig, runPlanner },
  }, async ({ service, plannerStore, marketStore }) => {
    slow.install(marketStore);
    await service.tick();
    await service.flush();
    assert.equal(plannerRuns, 1);
    assert.equal(plannerStore.latestPlan('2026-12-08', 'uk')?.generatedAt, '2026-12-09T00:00:10.000Z');
    assert.equal(plannerStore.latestPlan('2026-12-09', 'uk'), null);

    state.nowMs = Date.parse('2026-12-09T23:50:00.000Z');
    slow.builtAt = state.nowMs;
    await service.tick();
    await service.flush();
    assert.equal(plannerRuns, 2);
    assert.equal(plannerStore.latestPlan('2026-12-09', 'uk')?.generatedAt, '2026-12-09T23:50:00.000Z');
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

// Intent: the fix for a tick that decided on the previous tick's market data. The poller stamps each
// row with the moment its answer arrived and the store reads only rows stamped by the moment asked
// for, so a tick must decide at a moment that reads what its own poll stored.
const AFTER_EVERY_ROW = '9999-12-31T23:59:59.999Z';
const LISTED: Record<string, { instrumentId: number; displayName: string; exchangeId: number }> = {
  AAPL: { instrumentId: 1001, displayName: 'Apple Inc', exchangeId: 4 },
  MSFT: { instrumentId: 1004, displayName: 'Microsoft', exchangeId: 4 },
  'VOD.L': { instrumentId: 7078, displayName: 'Vodafone', exchangeId: 7 },
};

// A broker whose market reads, portfolio, eligibility and orders answer delay() ms after their request
// on the test's clock. Its daily bars are the prior weekday's, topping out at priorHigh, and today's;
// its 5-minute bars are the twenty that ended by the read.
function timedBroker(market: {
  clock: { nowMs: number };
  delay: () => number;
  ask: (instrumentId: number) => number;
  isOpen: (instrumentId: number) => boolean;
  priorHigh: (instrumentId: number) => number;
  orders: { limitRate: number }[];
}): BrokerAdapter {
  const answerLater = () => { market.clock.nowMs += market.delay(); };
  const symbolOf = (instrumentId: number) => Object.keys(LISTED).find(symbol => LISTED[symbol].instrumentId === instrumentId) ?? null;
  const day = (ms: number) => `${new Date(ms).toISOString().slice(0, 10)}T00:00:00.000Z`;
  return {
    ...ETORO_VENUE,
    async portfolio() {
      answerLater();
      return { cashCents: 1_000_000, heldOrders: [], positions: [] };
    },
    async eligibility(symbols) {
      answerLater();
      return symbols.map(symbol => ({
        symbol, instrument: etoroKey(LISTED[symbol].instrumentId), canOpen: true, canClose: true, allowOpenPosition: true, allowEntryOrders: true,
        fractionalUnits: true, maxUnits: 1000, minimumCents: 1000, allowedOrderQuantityType: 'All', unitsQuantityType: 'Fractional',
      }));
    },
    async open(order, _requestId, guard) {
      guard?.();
      answerLater();
      market.orders.push(order);
      return { orderId: 77001 };
    },
    async lookupOpen() { return { state: 'unknown' }; },
    async close() { return { orderId: 77002 }; },
    async lookupClose() { return { state: 'pending' }; },
    async closedPositions() { return []; },
    async cancel() { return { accepted: true }; },
    async editStops() { return { accepted: true }; },
    async search(symbol) {
      answerLater();
      const item = LISTED[symbol];
      if (!item) return [];
      const open = market.isOpen(item.instrumentId);
      return [{ ...item, symbol, isCurrentlyTradable: open, currentRate: market.ask(item.instrumentId) }];
    },
    async instruments(ids) {
      answerLater();
      return ids.map(id => ({ instrumentId: id, symbol: symbolOf(id) }));
    },
    async rates(ids) {
      answerLater();
      const quoted = new Date(market.clock.nowMs).toISOString();
      return ids.map(id => {
        const ask = market.ask(id);
        return { instrumentId: id, ask, bid: Number((ask - 0.1).toFixed(2)), lastExecution: Number((ask - 0.05).toFixed(2)), date: quoted };
      });
    },
    async candles(id, interval) {
      const readMs = market.clock.nowMs;
      answerLater();
      const price = market.ask(id);
      if (interval === 'OneDay') {
        let priorMs = Date.parse(day(readMs)) - 86_400_000;
        while ([0, 6].includes(new Date(priorMs).getUTCDay())) priorMs -= 86_400_000;
        const high = market.priorHigh(id);
        return { bars: [
          { instrumentId: id, fromDate: day(priorMs), open: high - 4, high, low: high - 5, close: high - 2, volume: 41_000_000 },
          { instrumentId: id, fromDate: day(readMs), open: high - 1, high: high - 0.1, low: high - 2.5, close: price, volume: 18_000_000 },
        ], rejected: 0 };
      }
      const ended = Math.floor(readMs / 300_000) * 300_000;
      return { bars: Array.from({ length: 20 }, (_, i) => ({
        instrumentId: id, fromDate: new Date(ended - (i + 1) * 300_000).toISOString(), open: price - 0.4, high: price + 0.3, low: price - 0.6, close: price - 0.5, volume: 210_000,
      })), rejected: 0 };
    },
  };
}

const AAPL_BREAKOUT_PLAN: SessionPlan = {
  version: 'tradingagents-v0.7.1', date: '2026-12-07', market: 'us', generatedAt: '2026-12-07T14:00:00.000Z', trigger: 'scheduled', mode: 'jev-only',
  marketView: 'US tech leadership', noTradeReasons: [],
  stocks: { AAPL: { symbol: 'AAPL', rating: 'Buy', conviction: 0.8, thesis: 'Breakout above prior-day high', entryCondition: 'breakout_above_prior_high', invalidation: 'Break below prior-day low', positionSharePct: 4 } },
  ratings: { AAPL: 'Buy' },
  usage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0, calls: 0 },
};

const chartJev = (sent: { state: { buckets: { quote: string } } }[] = []) => createJevScreener({
  client: {
    async systemOne(request: any) {
      sent.push(request);
      return {
        model: 'jev-latest',
        answers: { entry_match: { type: 'noul', noul: 0.9 }, invalidated: { type: 'noul', noul: 0.05 } } as any,
        usage: { input_tokens: 80, output_tokens: 5 },
      };
    },
  },
});

// A replan must not inherit either score for a different chart question. At 10:00 New York the
// opening gap still holds and the price is above Friday's high, so either entry can reach Jev.
test('Plan-only chart cache: every pair of two entries and two invalidations one minute apart', async () => {
  const questions = (['breakout_above_prior_high', 'gap_holding_after_30_minutes'] as const).flatMap(entry =>
    ['Break below prior-day low', 'Close below the opening price'].map(invalidation => ({ entry, invalidation })));
  const history: Candle[] = [];
  for (let day = Date.parse('2026-11-10'); day < Date.parse('2026-12-04'); day += 86_400_000) {
    const fromDate = new Date(day).toISOString();
    if (tradingHours('US', fromDate.slice(0, 10))) history.push({ fromDate, open: 199, high: 202, low: 197, close: 200, volume: 41_000_000 });
  }
  for (const first of questions) for (const next of questions) {
    const clock = { nowMs: Date.parse('2026-12-07T15:00:00.000Z') };
    const orders: { limitRate: number }[] = [];
    const broker = timedBroker({ clock, delay: () => 0, ask: () => 205, isOpen: () => true, priorHigh: () => 202, orders });
    const asked: { entry: string; invalidation: string }[] = [];
    const jevScreener = chartJev();
    jevScreener.screenChart = async ({ entry, invalidation }) => {
      asked.push({ entry, invalidation });
      const scores = asked.length === 1 ? { entryMatch: 0.1, invalidated: 0.95 } : { entryMatch: 0.9, invalidated: 0.05 };
      return { ...scores, model: 'jev-latest', inputTokens: 80, outputTokens: 5, costMicros: 4 };
    };
    await withService({ nowMs: () => clock.nowMs, broker, stocks: [{ symbol: 'AAPL', market: 'US', cik: 320193 }], gbpUsd: () => null,
      extra: { jevScreener } }, async ({ service, plannerStore, marketStore }) => {
      marketStore.putCandles(1001, 'OneDay', history, AAPL_BREAKOUT_PLAN.generatedAt);
      for (const [i, question] of [first, next].entries()) {
        const stock = { ...AAPL_BREAKOUT_PLAN.stocks.AAPL, entryCondition: question.entry, invalidation: question.invalidation };
        plannerStore.savePlan({ ...AAPL_BREAKOUT_PLAN, stocks: { AAPL: stock }, generatedAt: new Date(clock.nowMs).toISOString(),
          trigger: i === 0 ? 'scheduled' : 'manual' });
        await service.tick();
        clock.nowMs += 60_000;
      }
      const same = first === next;
      assert.deepEqual(asked, same ? [first] : [first, next]);
      assert.equal(orders.length, same ? 0 : 1, JSON.stringify({ first, next }));
    });
  }
});

// A failed re-screen cannot fall back to a favourable verdict for the old veto or a legacy row.
test('Plan-only chart cache: a failed replan screen blocks the buy until the matching question returns', async () => {
  const clock = { nowMs: Date.parse('2026-12-07T15:00:00.000Z') };
  const orders: { limitRate: number }[] = [];
  const broker = timedBroker({ clock, delay: () => 0, ask: () => 205, isOpen: () => true, priorHigh: () => 202, orders });
  const jevScreener = chartJev();
  await withService({ nowMs: () => clock.nowMs, broker, stocks: [{ symbol: 'AAPL', market: 'US', cik: 320193 }], gbpUsd: () => null,
    extra: { jevScreener } }, async ({ service, plannerStore, jevStore, loopStore }) => {
    jevStore.recordChartScreen({ symbol: 'AAPL', at: new Date(clock.nowMs - 60_000),
      result: { entryMatch: 0.99, invalidated: 0.01, model: 'jev-latest', inputTokens: 80, outputTokens: 5, costMicros: 4 } });
    // The first plan allocates nothing, so the passing screen doesn't already open a position.
    const stock = AAPL_BREAKOUT_PLAN.stocks.AAPL;
    plannerStore.savePlan({ ...AAPL_BREAKOUT_PLAN, stocks: { AAPL: { ...stock, positionSharePct: 0 } } });
    await service.tick();
    assert.equal(jevStore.recentChartScreens().length, 2);
    assert.equal(orders.length, 0);

    jevScreener.screenChart = async () => { throw new Error('chart unavailable'); };
    clock.nowMs += 60_000;
    plannerStore.savePlan({ ...AAPL_BREAKOUT_PLAN, trigger: 'manual', generatedAt: new Date(clock.nowMs).toISOString(),
      stocks: { AAPL: { ...stock, invalidation: 'Close below the opening price' } } });
    await service.tick();
    assert.ok(loopStore.events(20).some(event => event.detail === 'chart unavailable'));
    assert.equal(orders.length, 0);

    clock.nowMs += 60_000;
    plannerStore.savePlan({ ...AAPL_BREAKOUT_PLAN, trigger: 'manual', generatedAt: new Date(clock.nowMs).toISOString() });
    await service.tick();
    assert.equal(orders.length, 1);
  });
});

test('Spec tick moment: a breakout first seen by a tick\'s own poll is bought in that tick, at the ask that poll read', async () => {
  // Every eToro answer arrives 250 ms after its request, as the clock moves during a real poll.
  const clock = { nowMs: Date.parse('2026-12-07T15:00:00.000Z') };
  const quote = { ask: 201.5 };
  const orders: { limitRate: number }[] = [];
  const broker = timedBroker({ clock, delay: () => 250, ask: () => quote.ask, isOpen: () => true, priorHigh: () => 202, orders });
  await withService({ nowMs: () => clock.nowMs, broker, stocks: [{ symbol: 'AAPL', market: 'US', cik: 320193 }], gbpUsd: () => null, extra: { jevScreener: chartJev() } },
    async ({ service, plannerStore }) => {
      plannerStore.savePlan(AAPL_BREAKOUT_PLAN);
      // 201.50 is under the 202.00 prior-day high: no breakout yet.
      await service.tick();
      assert.deepEqual(orders.map(order => order.limitRate), []);

      // A minute later, when the 30-second quote job is due again, the poll reads 205.40, above the high.
      clock.nowMs = Date.parse('2026-12-07T15:01:00.000Z');
      quote.ask = 205.4;
      await service.tick();
      assert.deepEqual(orders.map(order => order.limitRate), [205.4]);
    });
});

// Intent: every trading-loop tick that falls 30 s after the previous quote read finds the quote job due,
// so each tick decides on a quote its own poll just read.
test('Spec quote timing: on a first start, the tick 30 s after the first reads quotes and buys the breakout at the ask its own poll read', async () => {
  // The first tick's quotes wait for the open-flag search. Every eToro answer arrives a second after it
  // is asked, about as long as the search round for a ten-stock watchlist takes.
  const clock = { nowMs: Date.parse('2026-12-07T15:00:00.000Z') };
  const quote = { ask: 201.5 };
  const orders: { limitRate: number }[] = [];
  const broker = timedBroker({ clock, delay: () => 1_000, ask: () => quote.ask, isOpen: () => true, priorHigh: () => 202, orders });
  await withService({ nowMs: () => clock.nowMs, broker, stocks: [{ symbol: 'AAPL', market: 'US', cik: 320193 }], gbpUsd: () => null, extra: { jevScreener: chartJev() } },
    async ({ service, plannerStore }) => {
      plannerStore.savePlan(AAPL_BREAKOUT_PLAN);
      await service.tick();
      assert.deepEqual(orders.map(order => order.limitRate), []);

      clock.nowMs = Date.parse('2026-12-07T15:00:30.000Z');
      quote.ask = 205.4;
      await service.tick();
      assert.deepEqual(orders.map(order => order.limitRate), [205.4]);
    });
});

// Intent: the captain's ask that buys are decided on a schedule the user sets (twice a day by
// default) on closed candles, while every 30-second check still polls and reconciles. Under the
// default schedule, AAPL's breakout is decided at 11:00 New York (16:00 UTC on 7 Dec 2026) and not
// before or after; the decision is noted once, on the 5-minute candle that closed at the fire.
test('Spec decision schedule: a breakout is bought only at a scheduled fire, decided once, on the candle closed at the fire', async () => {
  const clock = { nowMs: Date.parse('2026-12-07T15:30:00.000Z') };
  const orders: { limitRate: number }[] = [];
  // Each Jev chart screen sends eToro-derived chart buckets to a model, so they are sent only at fires.
  const sent: { state: { buckets: { quote: string } } }[] = [];
  const broker = timedBroker({ clock, delay: () => 250, ask: () => 205.4, isOpen: () => true, priorHigh: () => 202, orders });
  await withService({ nowMs: () => clock.nowMs, broker, stocks: [{ symbol: 'AAPL', market: 'US', cik: 320193 }], gbpUsd: () => null,
    extra: { jevScreener: chartJev(sent), schedule: DEFAULT_SCHEDULE } },
  async ({ service, plannerStore, loopStore }) => {
    plannerStore.savePlan(AAPL_BREAKOUT_PLAN);
    const decisions = () => loopStore.events(50).filter(event => event.kind === 'decision').map(event => event.summary);
    // 10:30 New York: the price is above the prior-day high, but no fire is due.
    await service.tick();
    assert.deepEqual([orders.length, decisions(), sent.length], [0, [], 0]);

    // 11:00:30 New York: the fire is due and the candle 10:55 to 11:00 was read after it closed.
    clock.nowMs = Date.parse('2026-12-07T16:00:30.000Z');
    await service.tick();
    assert.deepEqual(orders.map(order => order.limitRate), [205.4]);
    assert.deepEqual(decisions(), ['Scheduled decision for the 2026-12-07T16:00:00.000Z run, on the 5-minute bar closed at 2026-12-07T16:00:00.000Z']);
    assert.equal(loopStore.lastDecision('AAPL')?.fireAt, '2026-12-07T16:00:00.000Z');

    // Later checks inside the same fire's window decide nothing more.
    for (const at of ['2026-12-07T16:01:00.000Z', '2026-12-07T16:10:00.000Z', '2026-12-07T16:30:00.000Z']) {
      clock.nowMs = Date.parse(at);
      await service.tick();
    }
    assert.equal(decisions().length, 1);
    assert.equal(orders.length, 1);
    assert.equal(sent.length, 1);
  });
});

// Intent: the chart buckets Jev reads at a scheduled decision call the price fresh when the read that
// saw its closed bar is fresh. The loop is started 3.5 minutes after the 11:00 New York fire, so the bar
// that closed at 11:00 is first read then: it is 3.5 minutes past its end but seconds old as news.
test('Spec decision freshness: a decision 3.5 minutes after the fire sends Jev the closed bar as quote fresh', async () => {
  const clock = { nowMs: Date.parse('2026-12-07T16:03:30.000Z') };
  const orders: { limitRate: number }[] = [];
  const sent: { state: { buckets: { quote: string } } }[] = [];
  const broker = timedBroker({ clock, delay: () => 250, ask: () => 205.4, isOpen: () => true, priorHigh: () => 202, orders });
  await withService({ nowMs: () => clock.nowMs, broker, stocks: [{ symbol: 'AAPL', market: 'US', cik: 320193 }], gbpUsd: () => null,
    extra: { jevScreener: chartJev(sent), schedule: DEFAULT_SCHEDULE } },
  async ({ service, plannerStore, loopStore }) => {
    plannerStore.savePlan(AAPL_BREAKOUT_PLAN);
    await service.tick();
    assert.equal(loopStore.lastDecision('AAPL')?.fireAt, '2026-12-07T16:00:00.000Z');
    assert.deepEqual(sent.map(request => request.state.buckets.quote), ['quote fresh']);
    assert.deepEqual(orders.map(order => order.limitRate), [205.4]);
  });
});

// Intent: a Jev chart screen is not spent on a stock the churn brakes hold, since no buy of it could pass
// gate 9. A close of AAPL approved at 13:30 UTC holds re-entry until 17:30, past the 16:00 fire.
test('Spec brake hold: at a fire inside the 4-hour wait after a close, the stock is decided without a Jev chart screen or an order', async () => {
  const clock = { nowMs: Date.parse('2026-12-07T16:00:30.000Z') };
  const orders: { limitRate: number }[] = [];
  const sent: { state: { buckets: { quote: string } } }[] = [];
  const broker = timedBroker({ clock, delay: () => 250, ask: () => 205.4, isOpen: () => true, priorHigh: () => 202, orders });
  await withService({ nowMs: () => clock.nowMs, broker, stocks: [{ symbol: 'AAPL', market: 'US', cik: 320193 }], gbpUsd: () => null,
    extra: { jevScreener: chartJev(sent), schedule: DEFAULT_SCHEDULE } },
  async ({ service, plannerStore, loopStore, riskStore }) => {
    plannerStore.savePlan(AAPL_BREAKOUT_PLAN);
    riskStore.logEvent(new Date('2026-12-07T13:30:00.000Z'), { kind: 'approve', gate: 8, gateName: 'order shape', limit: 'close', symbol: 'AAPL', beforeCents: 0, afterCents: 0, detail: null });
    await service.tick();
    assert.equal(loopStore.lastDecision('AAPL')?.fireAt, '2026-12-07T16:00:00.000Z');
    assert.deepEqual([sent.length, orders.length], [0, 0]);
  });
});

// Intent: on New York exchange holidays and early-close days no US buy goes out outside that day's actual
// trading hours. eToro calls AAPL tradable throughout, as its live search did after New York's close on
// 7 Dec 2026; NYSE closes at 13:00 on Thursday 24 Dec 2026 and all day on Friday 25 Dec.
test('Spec trading hours: a breakout is bought at 12:45 New York on the 24 Dec early close, but not at 13:15 nor on 25 Dec', async () => {
  const bought = async (at: string) => {
    const clock = { nowMs: Date.parse(at) };
    const orders: { limitRate: number }[] = [];
    const broker = timedBroker({ clock, delay: () => 250, ask: () => 205.4, isOpen: () => true, priorHigh: () => 202, orders });
    await withService({ nowMs: () => clock.nowMs, broker, stocks: [{ symbol: 'AAPL', market: 'US', cik: 320193 }], gbpUsd: () => null, extra: { jevScreener: chartJev() } },
      async ({ service, plannerStore }) => {
        plannerStore.savePlan({ ...AAPL_BREAKOUT_PLAN, date: at.slice(0, 10) });
        await service.tick();
      });
    return orders.map(order => order.limitRate);
  };
  assert.deepEqual(await bought('2026-12-24T17:45:00.000Z'), [205.4]);
  assert.deepEqual(await bought('2026-12-24T18:15:00.000Z'), []);
  assert.deepEqual(await bought('2026-12-25T16:00:00.000Z'), []);
});

// Intent: on London Stock Exchange holidays and half days no London buy goes out outside that day's actual
// trading hours. eToro calls VOD.L tradable throughout, since what it answers on those days has not been
// seen; LSE's closing process starts at 12:30 on Thursday 24 Dec 2026, and LSE is shut on Monday 28 Dec.
test('Spec trading hours: a London breakout is bought at 12:15 on the 24 Dec half day, but not at 12:45 nor on 28 Dec', async () => {
  const plan: SessionPlan = { ...AAPL_BREAKOUT_PLAN, market: 'uk', stocks: { 'VOD.L': { ...AAPL_BREAKOUT_PLAN.stocks.AAPL, symbol: 'VOD.L' } }, ratings: { 'VOD.L': 'Buy' } };
  const bought = async (at: string) => {
    const clock = { nowMs: Date.parse(at) };
    const orders: { limitRate: number }[] = [];
    const broker = timedBroker({ clock, delay: () => 250, ask: () => 70.4, isOpen: () => true, priorHigh: () => 70, orders });
    await withService({ nowMs: () => clock.nowMs, broker, stocks: [{ symbol: 'VOD.L', market: 'UK' }], gbpUsd: () => 1.25, extra: { jevScreener: chartJev() } },
      async ({ service, plannerStore }) => {
        plannerStore.savePlan({ ...plan, date: at.slice(0, 10) });
        await service.tick();
      });
    return orders.map(order => order.limitRate);
  };
  // London is on GMT, so these are 12:15 and 12:45 on 24 Dec and 10:00 on 28 Dec in London.
  assert.deepEqual(await bought('2026-12-24T12:15:00.000Z'), [70.4]);
  assert.deepEqual(await bought('2026-12-24T12:45:00.000Z'), []);
  assert.deepEqual(await bought('2026-12-28T10:00:00.000Z'), []);
});

// Intent: no London order goes out after LSE's 12:30 close on a half day, even one the loop decided on from
// inputs read just before it. The tick reads its inputs for the moment its poll ended, 12:29:30 in London
// here, then waits 40 s either for the account reading, before gate 2 checks the order, or for the write.
// Each run gives the limits sent, gate 2's blocks and the reasons the journal records for orders not sent.
test('Spec trading hours: a London buy read at 12:29:30 on the 24 Dec half day is not sent once a wait carries it past 12:30', async () => {
  const plan: SessionPlan = { ...AAPL_BREAKOUT_PLAN, market: 'uk', stocks: { 'VOD.L': { ...AAPL_BREAKOUT_PLAN.stocks.AAPL, symbol: 'VOD.L' } }, ratings: { 'VOD.L': 'Buy' } };
  const bought = async (at: string, slow: 'portfolio' | 'write') => {
    const clock = { nowMs: Date.parse(at) };
    const orders: { limitRate: number }[] = [];
    const timed = timedBroker({ clock, delay: () => 250, ask: () => 70.4, isOpen: () => true, priorHigh: () => 70, orders });
    const broker: BrokerAdapter = {
      ...timed,
      async portfolio() { if (slow === 'portfolio') clock.nowMs += 40_000; return timed.portfolio(); },
      async open(order, requestId, guard) { if (slow === 'write') clock.nowMs += 40_000; return timed.open(order, requestId, guard); },
    };
    let blocked: string[] = [];
    let notSent: (string | null)[] = [];
    await withService({ nowMs: () => clock.nowMs, broker, stocks: [{ symbol: 'VOD.L', market: 'UK' }], gbpUsd: () => 1.25, extra: { jevScreener: chartJev() } },
      async ({ service, plannerStore, riskStore, journal }) => {
        plannerStore.savePlan({ ...plan, date: at.slice(0, 10) });
        await service.tick();
        blocked = riskStore.events(20).filter(event => event.kind === 'block' && event.gate === 2).map(event => event.limit);
        notSent = journal.recent(5).filter(intent => intent.state === 'refused').map(intent => intent.detail);
      });
    return { sent: orders.map(order => order.limitRate), blocked, notSent };
  };
  // London is on GMT. Twenty minutes earlier the same waits end inside the hours, and the buy goes.
  assert.deepEqual(await bought('2026-12-24T12:09:30.000Z', 'portfolio'), { sent: [70.4], blocked: [], notSent: [] });
  assert.deepEqual(await bought('2026-12-24T12:09:30.000Z', 'write'), { sent: [70.4], blocked: [], notSent: [] });
  assert.deepEqual(await bought('2026-12-24T12:29:30.000Z', 'portfolio'), { sent: [], blocked: ['Exchange closed'], notSent: [] });
  assert.deepEqual(await bought('2026-12-24T12:29:30.000Z', 'write'), { sent: [], blocked: [], notSent: ['Exchange closed at the write'] });
});

// Intent: as for a buy, no London close goes out after LSE's 12:30 close on a half day. A pending early exit
// is retried from a snapshot read at 12:29:30 in London; the account reading or the write then waits 40 s.
// Each run gives the closes sent, gate 2's blocks and the reasons the journal records for closes not sent.
test('Spec trading hours: a London close read at 12:29:30 on the 24 Dec half day is not sent once a wait carries it past 12:30', async () => {
  const closes = async (at: string, slow: 'portfolio' | 'write') => {
    const state = { nowMs: Date.parse(at), exchangeOpen: true, closeCalls: 0, refuseNextClose: false };
    const vod = vodBroker(state);
    const broker: BrokerAdapter = {
      ...vod,
      async portfolio() { if (slow === 'portfolio') state.nowMs += 40_000; return vod.portfolio(); },
      async close(positionId, instrument, requestId, guard) { if (slow === 'write') state.nowMs += 40_000; return vod.close(positionId, instrument, requestId, guard); },
    };
    let blocked: string[] = [];
    let notSent: (string | null)[] = [];
    await withService({ nowMs: () => state.nowMs, broker, stocks: [{ symbol: 'VOD.L', market: 'UK' }], gbpUsd: () => 1.25 }, async ({ service, loopStore, riskStore, journal }) => {
      loopStore.addPendingEarlyExit('2026-12-24', 'VOD.L', 9001, at);
      await service.tick();
      blocked = riskStore.events(20).filter(event => event.kind === 'block' && event.gate === 2).map(event => event.limit);
      notSent = journal.recent(5).filter(intent => intent.state === 'refused').map(intent => intent.detail);
    });
    return { sent: state.closeCalls, blocked, notSent };
  };
  assert.deepEqual(await closes('2026-12-24T12:09:30.000Z', 'portfolio'), { sent: 1, blocked: [], notSent: [] });
  assert.deepEqual(await closes('2026-12-24T12:09:30.000Z', 'write'), { sent: 1, blocked: [], notSent: [] });
  assert.deepEqual(await closes('2026-12-24T12:29:30.000Z', 'portfolio'), { sent: 0, blocked: ['Exchange closed'], notSent: [] });
  assert.deepEqual(await closes('2026-12-24T12:29:30.000Z', 'write'), { sent: 0, blocked: [], notSent: ['Exchange closed at the write'] });
});

// Spec check replays. Rule they cover: no London buy or close is written at or after LSE's close, and a
// check whose gate 2 runs after the close is blocked there. A written spec of the cutoff (the steps of a
// buy and of an ordinary, forced and flatten close: each saved-state read of the check, gate 2, the
// approval, the waits for the key and the request budget, each read of the last check, its hours read
// and the write) was explored over every place the close can fall. With gate 2 reading the clock of the
// check's start, or the last check reading the hours before its saved-state reads, it found the orders
// below; these replay them on the real loop, engine, stores and journal from 12:29:30 London on the
// Thursday 24 Dec 2026 half day, the close falling during the named saved-state read. The spec takes a
// step that only reads the clock or the calendar as taking no time, and ends at the write.
const CLOSE_AT = Date.parse('2026-12-24T12:30:00.000Z');
type Replay = { order: 'buy' | 'forced close' | 'flatten close'; during: string; expected: { sent: number; blocked: string[]; notSent: (string | null)[] } };
const CUTOFF_REPLAYS: Replay[] = [
  { order: 'buy', during: 'none', expected: { sent: 1, blocked: [], notSent: [] } },
  { order: 'buy', during: 'the check\'s count of the day\'s orders', expected: { sent: 0, blocked: ['Exchange closed'], notSent: [] } },
  { order: 'buy', during: 'the last check\'s loss state read', expected: { sent: 0, blocked: [], notSent: ['Exchange closed at the write'] } },
  { order: 'forced close', during: 'none', expected: { sent: 1, blocked: [], notSent: [] } },
  { order: 'forced close', during: 'the check\'s kill switch read', expected: { sent: 0, blocked: ['Exchange closed'], notSent: [] } },
  { order: 'forced close', during: 'the last check\'s halt read', expected: { sent: 0, blocked: [], notSent: ['Exchange closed at the write'] } },
  { order: 'flatten close', during: 'none', expected: { sent: 1, blocked: [], notSent: [] } },
  { order: 'flatten close', during: 'the last check\'s flatten read', expected: { sent: 0, blocked: [], notSent: ['Exchange closed at the write'] } },
];

for (const { order, during, expected } of CUTOFF_REPLAYS) {
  const outcome = expected.sent ? 'is sent' : expected.blocked.length > 0 ? 'is blocked by gate 2' : 'is not sent';
  test(`Spec check replay: a London ${order} on the 24 Dec half day ${during === 'none' ? 'with no close during its checks' : `with the close during ${during}`} ${outcome}`, async () => {
    const clock = { nowMs: Date.parse('2026-12-24T12:29:30.000Z') };
    const close = () => { clock.nowMs = Math.max(clock.nowMs, CLOSE_AT); };
    // A write's last check runs inside the broker's open or close; the switch read a close's own check
    // starts with follows the loop's lookup of the position's instrument id.
    let writing = false, closing = false;
    const reading = (store: RiskStore): RiskStore => ({
      ...store,
      ordersApprovedOn: day => { if (during === 'the check\'s count of the day\'s orders') close(); return store.ordersApprovedOn(day); },
      lossState: () => { if (writing && during === 'the last check\'s loss state read') close(); return store.lossState(); },
      lossHalted: () => { if (writing && during === 'the last check\'s halt read') close(); return store.lossHalted(); },
      get: key => {
        if (key === 'killSwitch' && closing && during === 'the check\'s kill switch read') { closing = false; close(); }
        if (key === 'flatten' && writing && during === 'the last check\'s flatten read') close();
        return store.get(key);
      },
    });
    let sent = 0;
    let blocked: string[] = [];
    let notSent: (string | null)[] = [];
    const read = (riskStore: RiskStore, journal: ReturnType<typeof openJournal>) => {
      blocked = riskStore.events(20).filter(event => event.kind === 'block' && event.gate === 2).map(event => event.limit);
      notSent = journal.recent(5).filter(intent => intent.state === 'refused').map(intent => intent.detail);
    };
    if (order === 'buy') {
      const plan: SessionPlan = { ...AAPL_BREAKOUT_PLAN, date: '2026-12-24', market: 'uk', stocks: { 'VOD.L': { ...AAPL_BREAKOUT_PLAN.stocks.AAPL, symbol: 'VOD.L' } }, ratings: { 'VOD.L': 'Buy' } };
      const orders: { limitRate: number }[] = [];
      const timed = timedBroker({ clock, delay: () => 250, ask: () => 70.4, isOpen: () => true, priorHigh: () => 70, orders });
      const broker: BrokerAdapter = { ...timed, async open(item, requestId, guard) { writing = true; return timed.open(item, requestId, guard); } };
      await withService({ nowMs: () => clock.nowMs, broker, stocks: [{ symbol: 'VOD.L', market: 'UK' }], gbpUsd: () => 1.25, extra: { jevScreener: chartJev() }, reading },
        async ({ service, plannerStore, riskStore, journal }) => {
          plannerStore.savePlan(plan);
          await service.tick();
          read(riskStore, journal);
        });
      sent = orders.length;
    } else {
      const state = { get nowMs() { return clock.nowMs; }, exchangeOpen: true, closeCalls: 0, refuseNextClose: false };
      const vod = vodBroker(state);
      const broker: BrokerAdapter = {
        ...vod,
        native: instrument => { closing = true; return vod.native(instrument); },
        async close(positionId, instrument, requestId, guard) { writing = true; return vod.close(positionId, instrument, requestId, guard); },
      };
      // A forced close runs while the drawdown halt is in force and the pound rate is missing, as in the
      // drawdown halt edge case above; a flatten close runs under flatten.
      await withService({ nowMs: () => clock.nowMs, broker, stocks: [{ symbol: 'VOD.L', market: 'UK' }], gbpUsd: () => order === 'forced close' ? null : 1.25, reading },
        async ({ service, riskStore, journal }) => {
          if (order === 'forced close') {
            service.riskEngine.markEquity({ at: '2026-12-24T08:00:00.000Z', equityCents: 1_000_000, cashCents: 1_000_000, heldOrders: [], positions: [] });
            service.riskEngine.markEquity({ at: '2026-12-24T09:00:00.000Z', equityCents: 880_000, cashCents: 880_000, heldOrders: [], positions: [] });
          } else service.setFlatten(true, 'the dashboard');
          closing = false;
          await service.tick();
          read(riskStore, journal);
        });
      sent = state.closeCalls;
    }
    assert.deepEqual({ sent, blocked, notSent }, expected);
  });
}

// Rule: whatever time each answer of a tick's poll takes, the moment that tick decides at reads every
// instrument, quote, bar and open flag its own poll stored.
test('Formal tick moment: a tick decides at a moment that reads every row its own poll stored, across answer delays, stocks and tick spacings', async () => {
  const next = random(20261207);
  const pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)];
  const CASES = 30;
  let ticks = 0;
  let quotedTicks = 0;
  for (let n = 0; n < CASES; n++) {
    // A weekday from 7 to 11 Dec 2026, between 07:00 and 21:00 UTC, to the millisecond.
    const clock = { nowMs: Date.parse('2026-12-07T07:00:00.000Z') + Math.floor(next() * 5) * 86_400_000 + Math.floor(next() * 14 * 3_600_000) };
    const watched: WatchedStock[] = [{ symbol: 'AAPL', market: 'US', cik: 320193 }, { symbol: 'MSFT', market: 'US', cik: 789019 }, { symbol: 'VOD.L', market: 'UK' }];
    const stocks = watched.filter(() => next() < 0.7);
    if (stocks.length === 0) stocks.push(watched[0]);
    // From answers at once to answers that take seconds, as after a wait for the rate budget.
    const delays = pick([[0], [1], [250], [0, 120, 480], [40, 250, 1_500], [250, 4_000, 9_000]]);
    const asks = new Map<number, number>();
    const askOf = (id: number) => {
      if (!asks.has(id)) asks.set(id, Number((50 + next() * 400).toFixed(2)));
      return asks.get(id)!;
    };
    const broker = timedBroker({ clock, delay: () => pick(delays), ask: askOf, isOpen: () => next() < 0.8, priorHigh: id => Math.ceil(askOf(id)) + 1, orders: [] });
    const runPlanner = (async () => { throw new Error('no plan is made in this check'); }) as unknown as TradingServiceOptions['runPlanner'];
    await withService({ nowMs: () => clock.nowMs, broker, stocks, gbpUsd: () => 1.27, extra: { runPlanner } }, async ({ service, marketStore }) => {
      for (let tick = 0, count = 1 + Math.floor(next() * 3); tick < count; tick++) {
        if (tick > 0) clock.nowMs += pick([30_000, 31_000, 60_000, 300_000, 1_800_000]);
        for (const id of asks.keys()) asks.set(id, Number((asks.get(id)! + (next() - 0.5) * 2).toFixed(2)));
        await service.tick();
        const at = service.getState().status.lastTickAt!;
        const where = `case ${n}, tick ${tick + 1}, decided at ${at}`;
        let quoted = false;
        for (const stock of stocks) {
          const id = marketStore.instrumentId(stock.symbol);
          assert.equal(marketStore.instrumentId(stock.symbol, at), id, `${where}: ${stock.symbol}'s instrument`);
          if (id === null) continue;
          const read = marketStore.latestRate(id, at);
          assert.deepEqual(read, marketStore.latestRate(id, AFTER_EVERY_ROW), `${where}: ${stock.symbol}'s quote`);
          quoted ||= read !== null;
          for (const interval of ['OneDay', 'FiveMinutes'] as const) {
            assert.deepEqual(marketStore.candles(id, interval, at), marketStore.candles(id, interval, AFTER_EVERY_ROW), `${where}: ${stock.symbol}'s ${interval} bars`);
          }
          assert.deepEqual(marketStore.sessionFlag(id, at), marketStore.sessionFlag(id, AFTER_EVERY_ROW), `${where}: ${stock.symbol}'s open flag`);
        }
        ticks++;
        if (quoted) quotedTicks++;
      }
    });
  }
  // Most ticks read a quote, so the rule is checked on stores the poll filled, not on empty ones.
  assert.ok(quotedTicks * 2 >= ticks, `${quotedTicks} of ${ticks} ticks read a quote`);
});
test('approved reversible feed switch rescreens legacy news and SEC filings at the trading loop', async () => {
  const nowMs = Date.parse('2026-12-07T14:35:00.000Z');
  let calls = 0;
  const jevScreener = createJevScreener({ client: { async systemOne() {
    calls++;
    return { model: 'jev-latest', answers: {
      ticker_forward: { type: 'choice', choice: 'AAPL', confidence: 0.9, probabilities: {} },
      ticker_reversed: { type: 'choice', choice: 'AAPL', confidence: 0.9, probabilities: {} },
      material: { type: 'noul', noul: 0.9 }, direction: { type: 'choice', choice: 'negative', confidence: 0.8, probabilities: {} },
      contradicts: { type: 'noul', noul: 0.1 }, promo: { type: 'noul', noul: 0.1 }, escalate: { type: 'noul', noul: 0.1 },
    } as any, usage: { input_tokens: 400, output_tokens: 10 } };
  } } });
  const broker = { ...vodBroker({ nowMs, exchangeOpen: true, closeCalls: 0, refuseNextClose: false }),
    async portfolio() { return { cashCents: 1_000_000, heldOrders: [], positions: [] }; } };
  await withService({ nowMs: () => nowMs, broker, stocks: [{ symbol: 'AAPL', market: 'US', cik: 320193 }], gbpUsd: () => 1.25,
    extra: { jevScreener, feedPolicy: { source: 'legacy', generation: 'new-generation' } } }, async ({ service, loopStore, marketStore }) => {
    const at = '2026-12-07T14:30:00.000Z';
    const news = marketStore.putNews({ source: 'finnhub', externalId: 'generated-1', headline: 'Apple cuts production forecast', summary: 'Generated report', url: null, publisher: 'Example', publishedAt: at }, 'AAPL', at);
    marketStore.putFiling({ accession: '0000320193-26-000001', cik: 320193, symbol: 'AAPL', form: '8-K', filedOn: '2026-12-07', acceptedAt: at, description: 'Generated filing', url: 'https://example.com/filing' }, at);
    loopStore.markNewsScreened(news.id, 'AAPL', at);
    loopStore.markFilingScreened('0000320193-26-000001', 'AAPL', at);
    loopStore.addPendingEarlyExit('2026-12-07', 'AAPL', 42, at);
    await service.tick();
    assert.equal(calls, 2);
    assert.equal(loopStore.isNewsScreened(news.id, 'AAPL', 'new-generation'), true);
    assert.equal(loopStore.isFilingScreened('0000320193-26-000001', 'AAPL', 'new-generation'), true);
  });
});

// Intent (AGT-176, from AGT-163; review finding on late tags): one saved news story is screened by Jev
// once per feed generation however its stock tags arrive, with the full watchlist, and its policy is
// applied once. A failed attempt marks nothing and is retried by the next pass only.
function newsStandIn(failFirst = 0) {
  const requests: string[][] = [];
  const jevScreener = createJevScreener({ client: { async systemOne(request: unknown) {
    const watchlist = JSON.parse(/"watchlist":(\[[^\]]*\])/.exec(JSON.stringify(request))![1]) as string[];
    requests.push(watchlist);
    if (requests.length <= failFirst) throw new Error('stand-in outage');
    return { model: 'jev-latest', answers: {
      ticker_forward: { type: 'choice', choice: 'AAPL', confidence: 0.9, probabilities: {} },
      ticker_reversed: { type: 'choice', choice: 'AAPL', confidence: 0.9, probabilities: {} },
      material: { type: 'noul', noul: 0.9 }, direction: { type: 'choice', choice: 'negative', confidence: 0.8, probabilities: {} },
      contradicts: { type: 'noul', noul: 0.1 }, promo: { type: 'noul', noul: 0.1 }, escalate: { type: 'noul', noul: 0.1 },
    } as any, usage: { input_tokens: 400, output_tokens: 10 } };
  } } });
  return { requests, jevScreener };
}
// GOOGL is watched but never tagged to the story, so a request that names only the tagged stocks fails.
const watched: WatchedStock[] = [
  { symbol: 'AAPL', market: 'US', cik: 320193 }, { symbol: 'MSFT', market: 'US', cik: 789019 }, { symbol: 'NVDA', market: 'US', cik: 1045810 },
  { symbol: 'GOOGL', market: 'US', cik: 1652044 },
];
const watchedSymbols = watched.map(stock => stock.symbol);
const tags = ['AAPL', 'MSFT', 'NVDA'];
const permutations = <T,>(items: T[]): T[][] => items.length <= 1 ? [items] : items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(rest => [item, ...rest]));

// Replays one ordering through the real loop: tags arrive in `order`, with a pass after the first
// `passesAfter` arrivals, and a last pass at the end. `failFirst` Jev attempts throw.
async function replayStory(order: string[], passesAfter: number, failFirst: number, externalId: string, generation?: string) {
  const nowMs = Date.parse('2026-12-07T14:35:00.000Z');
  const { requests, jevScreener } = newsStandIn(failFirst);
  const broker = { ...vodBroker({ nowMs, exchangeOpen: true, closeCalls: 0, refuseNextClose: false }),
    async portfolio() { return { cashCents: 1_000_000, heldOrders: [], positions: [] }; } };
  let outcome: { requests: string[][]; screens: number; successEvents: number; errorEvents: number; marked: boolean[] } | null = null;
  await withService({ nowMs: () => nowMs, broker, stocks: watched, gbpUsd: () => 1.25, extra: { jevScreener, ...(generation ? { feedPolicy: { source: 'legacy', generation } } : {}) } }, async ({ service, loopStore, marketStore, jevStore }) => {
    const at = '2026-12-07T14:30:00.000Z';
    const item = { source: 'finnhub', externalId, headline: 'Chip export rules tighten', summary: 'Generated report', url: null, publisher: 'Example', publishedAt: at };
    let id = 0;
    for (const [index, symbol] of order.entries()) {
      id = marketStore.putNews(item, symbol, at).id;
      if (index + 1 === passesAfter) await service.tick();
    }
    await service.tick();
    const events = loopStore.events(200);
    outcome = { requests, screens: jevStore.recentNewsScreens().length,
      successEvents: events.filter(event => event.kind === 'jev-news' && event.summary.startsWith('Screened')).length,
      errorEvents: events.filter(event => event.kind === 'error' && event.summary === 'Jev news screen failed').length,
      marked: order.map(symbol => loopStore.isNewsScreened(id, symbol, generation)) };
  });
  return outcome!;
}

test('Spec news: a story tagged to three watchlist stocks gets one Jev request naming the whole watchlist, one policy record and one log line', async () => {
  const result = await replayStory(tags, 3, 0, 'together');
  assert.deepEqual(result.requests, [watchedSymbols]);
  assert.deepEqual([result.screens, result.successEvents, result.errorEvents], [1, 1, 0]);
  assert.deepEqual(result.marked, [true, true, true]);
});

test('Spec news: a tag added after the story was screened is marked without a second Jev request or policy record', async () => {
  const result = await replayStory(['AAPL', 'MSFT'], 1, 0, 'late');
  assert.equal(result.requests.length, 1);
  assert.deepEqual([result.screens, result.successEvents], [1, 1]);
  assert.deepEqual(result.marked, [true, true]);
});

test('Spec news: inside a named feed generation a late tag is marked without a second request or policy record', async () => {
  const result = await replayStory(['AAPL', 'MSFT'], 1, 0, 'late-generation', 'generation-a');
  assert.equal(result.requests.length, 1);
  assert.deepEqual([result.screens, result.successEvents], [1, 1]);
  assert.deepEqual(result.marked, [true, true]);
});

test('Spec news: a story screened under an earlier feed generation is screened afresh under the new one', async () => {
  const nowMs = Date.parse('2026-12-07T14:35:00.000Z');
  const { requests, jevScreener } = newsStandIn();
  const broker = { ...vodBroker({ nowMs, exchangeOpen: true, closeCalls: 0, refuseNextClose: false }),
    async portfolio() { return { cashCents: 1_000_000, heldOrders: [], positions: [] }; } };
  await withService({ nowMs: () => nowMs, broker, stocks: watched, gbpUsd: () => 1.25, extra: { jevScreener, feedPolicy: { source: 'legacy', generation: 'generation-b' } } }, async ({ service, loopStore, marketStore }) => {
    const at = '2026-12-07T14:30:00.000Z';
    const item = { source: 'finnhub', externalId: 'regeneration', headline: 'Chip export rules tighten', summary: 'Generated report', url: null, publisher: 'Example', publishedAt: at };
    const id = marketStore.putNews(item, 'AAPL', at).id;
    loopStore.markNewsScreened(id, 'AAPL', at, 'generation-a');
    await service.tick();
    assert.equal(requests.length, 1);
    assert.equal(loopStore.isNewsScreened(id, 'AAPL', 'generation-b'), true);
  });
});

test('Spec news: a failed marker write for a late tag is logged and does not end the tick', async () => {
  let nowMs = Date.parse('2026-12-07T14:35:00.000Z');
  const { requests, jevScreener } = newsStandIn();
  const broker = { ...vodBroker({ nowMs: Date.parse('2026-12-07T14:35:00.000Z'), exchangeOpen: true, closeCalls: 0, refuseNextClose: false }),
    async portfolio() { return { cashCents: 1_000_000, heldOrders: [], positions: [] }; } };
  await withService({ nowMs: () => nowMs, broker, stocks: watched, gbpUsd: () => 1.25, extra: { jevScreener } }, async ({ service, loopStore, marketStore }) => {
    const at = '2026-12-07T14:30:00.000Z';
    const item = { source: 'finnhub', externalId: 'marker-fails', headline: 'Chip export rules tighten', summary: 'Generated report', url: null, publisher: 'Example', publishedAt: at };
    marketStore.putNews(item, 'AAPL', at);
    await service.tick();
    marketStore.putNews(item, 'MSFT', at);
    const mark = loopStore.markNewsScreened;
    loopStore.markNewsScreened = () => { throw new Error('stand-in disk full'); };
    const before = service.getState().status.lastTickAt;
    nowMs += 60_000;
    try { await service.tick(); } finally { loopStore.markNewsScreened = mark; }
    // The tick ran to its end: a logged error that then aborted the tick would leave lastTickAt behind.
    assert.equal(service.getState().status.lastTickAt, new Date(nowMs).toISOString());
    assert.notEqual(service.getState().status.lastTickAt, before);
    assert.equal(requests.length, 1);
    assert.ok(loopStore.events(200).some(event => event.kind === 'error' && event.summary === 'Jev news marker failed' && event.symbol === 'MSFT'));
  });
});

test('Spec news: a failed screen of a multi-tagged story is tried once per pass, marks nothing and is retried on the next pass', async () => {
  const result = await replayStory(tags, 3, 1, 'failing');
  assert.deepEqual(result.requests, [watchedSymbols, watchedSymbols]);
  assert.deepEqual([result.screens, result.successEvents, result.errorEvents], [1, 1, 1]);
  assert.deepEqual(result.marked, [true, true, true]);
});

test('Spec news: while Jev keeps failing, a multi-tagged story costs one attempt per pass and no stock is marked', async () => {
  const result = await replayStory(tags, 3, 99, 'always-failing');
  assert.deepEqual(result.requests, [watchedSymbols, watchedSymbols]);
  assert.deepEqual([result.screens, result.successEvents, result.errorEvents], [0, 0, 2]);
  assert.deepEqual(result.marked, [false, false, false]);
});

// Bounded check: every arrival order of the three tags, with a pass after the first, second or third
// arrival (and always one at the end), with and without one failed attempt, replayed through the real loop.
test('Formal news: across every tag arrival order and pass position, a story is screened successfully once', async () => {
  for (const order of permutations(tags)) {
    for (const passesAfter of [1, 2, 3]) {
      for (const failFirst of [0, 1]) {
        const label = `${order.join('>')} pass after ${passesAfter} fail ${failFirst}`;
        const result = await replayStory(order, passesAfter, failFirst, `bounded-${order.join('')}-${passesAfter}-${failFirst}`);
        assert.equal(result.screens, 1, label);
        assert.equal(result.successEvents, 1, label);
        assert.equal(result.requests.length, 1 + failFirst, label);
        for (const request of result.requests) assert.deepEqual(request, watchedSymbols, label);
        const named = await replayStory(order, passesAfter, failFirst, `bounded-named-${order.join('')}-${passesAfter}-${failFirst}`, 'generation-a');
        assert.deepEqual([named.screens, named.successEvents, named.requests.length, named.errorEvents], [1, 1, 1 + failFirst, failFirst], label + ' in a named generation');
        assert.ok(named.marked.every(Boolean), label + ' in a named generation');
        assert.equal(result.errorEvents, failFirst, label);
        assert.ok(result.marked.every(Boolean), label);
      }
    }
  }
});


// AGT-257 part 5: the shared Real Saxo composition must not trust the legacy caller's strategy list.
test('Real Saxo uses the shared signed-only admission mode without calling its planner', async t => {
  const nowMs = Date.parse('2026-12-07T16:00:00Z');
  const dir = mkdtempSync(join(tmpdir(), 'saxo-signed-source-'));
  const store = openRealStore(join(dir, 'real.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const standIn = aaplBroker({ nowMs, exchangeOpen: true, closeCalls: 0, refuseNextClose: false });
  const broker: BrokerAdapter = { ...standIn, ...saxoVenue('live') };
  const writes = t.mock.method(broker, 'open');
  let modelCalls = 0;
  let legacyReads = 0;
  await withService({ nowMs: () => nowMs, broker, stocks: [], gbpUsd: () => null, extra: {
    real: { limits: loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH).real, ordersArmed: true, store },
    approvedStrategies: () => { legacyReads++; return { strategies: [], problem: null }; },
    runPlanner: async () => { modelCalls++; throw new Error('Model call on Real Saxo'); },
  } }, async ({ service, plannerStore }) => {
    const savedPlans = t.mock.method(plannerStore, 'latestPlanEntry');
    await service.tick();
    assert.equal(service.getState().status.liveBuySource, 'signed-strategy');
    assert.deepEqual([legacyReads, modelCalls, savedPlans.mock.callCount(), writes.mock.callCount()], [0, 0, 0, 0]);
  });
});
