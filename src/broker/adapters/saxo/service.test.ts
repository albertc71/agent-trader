// Intent: src/loop/service.ts runs on Saxo OpenAPI against local stand-in.ts with saxo-sim
// stores (data-saxo-sim, port 3004), poller/ops venue tags, and zero Saxo data reaching models.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimStores, EnvironmentMismatchError, ForeignStoreOwnerError, storeOwner } from '../../../environment.ts';
import { openJevStore } from '../../../jev/store.ts';
import { createJevScreener } from '../../../jev/client.ts';
import { openMarketStore, isCodeOnlyMarketStore } from '../../../market/store.ts';
import { buildSnapshot, isCodeOnlySnapshot } from '../../../market/snapshot.ts';
import { openJournal } from '../../../orders/journal.ts';
import { loadPlannerConfig, DEFAULT_PLANNER_CONFIG_PATH } from '../../../planner/config.ts';
import { openPlannerStore } from '../../../planner/store.ts';
import type { SessionPlan } from '../../../planner/schema.ts';
import { loadRiskConfig, DEFAULT_CONFIG_PATH } from '../../../risk/config.ts';
import { openRiskStore } from '../../../risk/store.ts';
import { chartQuestion, createTradingService } from '../../../loop/service.ts';
import { buildRecordedBars } from '../../../loop/test-fixtures.ts';
import { openLoopStore } from '../../../loop/store.ts';
import { parseOpsConfig } from '../../../ops/monitor.ts';
import { readOps } from '../../../ops/readings.ts';
import { createSaxoBroker } from './broker.ts';
import { createSaxoStandIn } from './stand-in.ts';
import { createSaxoTransport, SAXO_REAL_WRITES_ENABLED } from './transport.ts';
import { SAXO_SIM_DEFAULTS } from './venue.ts';

test('Spec saxo-sim stores: isolated from Demo, Real, IBKR and legacy ops; defaults match data-saxo-sim and port 3004', () => {
  assert.equal(SAXO_SIM_DEFAULTS.dataDir, 'data-saxo-sim');
  assert.equal(SAXO_SIM_DEFAULTS.port, 3004);
  assert.equal(SAXO_SIM_DEFAULTS.owner, 'saxo-sim');

  const dir = mkdtempSync(join(tmpdir(), 'saxo-sim-stores-'));
  try {
    const simDir = join(dir, SAXO_SIM_DEFAULTS.dataDir);
    mkdirSync(simDir, { recursive: true });
    const files = ['market.sqlite', 'orders.sqlite', 'risk.sqlite', 'loop.sqlite', 'jev.sqlite', 'planner.sqlite'].map(f => join(simDir, f));
    // Claim parent dir and files
    claimStores([join(dir, 'a.sqlite')], 'saxo-sim');
    assert.equal(storeOwner(join(dir, 'a.sqlite')), 'saxo-sim');
    for (const other of ['demo', 'real', 'real-recorded', 'ibkr-recorded'] as const) {
      assert.throws(() => claimStores([join(dir, 'a.sqlite')], other), EnvironmentMismatchError);
    }

    const market = openMarketStore(join(dir, 'market.sqlite'), 'saxo-sim');
    assert.equal(isCodeOnlyMarketStore(market), true);
    market.log('saxo', 'rates AAPL', false, 'HTTP 503', '2026-12-07T14:40:00.000Z');
    market.log('saxo', 'rates AAPL', false, 'HTTP 503', '2026-12-07T14:42:00.000Z');
    market.close();

    // Legacy Demo/Real ops refuses saxo-sim store; saxo-sim ops detects failed saxo fetch_log reads.
    const opsConfig = parseOpsConfig(JSON.parse(readFileSync('config/ops.json', 'utf8')));
    assert.throws(() => readOps(dir, opsConfig, new Date('2026-12-07T14:45:00.000Z')), ForeignStoreOwnerError);
    const failing = readOps(dir, opsConfig, new Date('2026-12-07T14:45:00.000Z'), { owner: 'saxo-sim' });
    assert.equal(failing.length, 1);
    assert.equal(failing[0].check, 'market-data');

    claimStores(files, 'saxo-sim');
    assert.ok(files.every(f => storeOwner(f) === 'saxo-sim'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Spec saxo e2e: src/loop/service.ts runs on Saxo OpenAPI against stand-in.ts from poll through IOC buy, reconcile, and safe close with zero model calls', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'saxo-service-e2e-'));
  let nowMs = Date.parse('2026-12-07T14:45:00.000Z');
  const clock = {
    now: () => nowMs,
    sleep: async (ms: number) => { nowMs += ms; },
  };

  const dailyBars = [
    { Time: '2026-12-07T00:00:00.000Z', Open: 39, High: 41, Low: 38.5, Close: 40, Volume: 100_000 },
    { Time: '2026-12-04T00:00:00.000Z', Open: 37, High: 39, Low: 36.5, Close: 38.5, Volume: 100_000 },
  ];
  const fiveMinBars = buildRecordedBars(nowMs, 20, 5 * 60_000, 40).map(bar => ({
    Time: bar.fromDate,
    Open: bar.open,
    High: bar.high,
    Low: bar.low,
    Close: bar.close,
    Volume: bar.volume ?? 1_000,
  }));

  const standIn = createSaxoStandIn({
    cashBalance: 100_000,
    quotes: { 211: { ask: 40, bid: 39.95, lastTraded: 40, delayedByMinutes: 0 } },
    candles: { 211: { 1440: dailyBars, 5: fiveMinBars } },
    now: () => nowMs,
  });
  const origin = await standIn.start();
  t.after(() => standIn.close());

  const broker = createSaxoBroker({
    send: createSaxoTransport({ standInOrigin: origin, environment: 'sim', clock }),
    vault: {
      read: async () => ({ accessToken: 'saxo-sim-token' }),
      write: async () => ({ accessToken: 'saxo-sim-token' }),
    },
    environment: 'sim',
    now: () => nowMs,
  });

  const dataDir = join(dir, SAXO_SIM_DEFAULTS.dataDir);
  mkdirSync(dataDir, { recursive: true });
  const paths = ['risk.sqlite', 'market.sqlite', 'orders.sqlite', 'jev.sqlite', 'planner.sqlite', 'loop.sqlite'].map(f => join(dataDir, f));
  const riskStore = openRiskStore(paths[0], 'saxo-sim');
  const marketStore = openMarketStore(paths[1], 'saxo-sim');
  const journal = openJournal(paths[2], () => new Date(nowMs), { owner: 'saxo-sim', recoverOwnBook: true });
  const jevStore = openJevStore(paths[3], null, 'saxo-sim');
  const plannerStore = openPlannerStore(paths[4], undefined, null, 'saxo-sim');
  const loopStore = openLoopStore(paths[5], 'saxo-sim');

  t.after(() => {
    for (const store of [loopStore, plannerStore, jevStore, journal, marketStore, riskStore]) store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // The stand-in supplies a matching plan and chart verdict without sending Saxo data to a model.
  const plan: SessionPlan = {
    version: 'tradingagents-v0.7.1',
    date: '2026-12-07',
    market: 'us',
    generatedAt: '2026-12-07T14:00:00.000Z',
    trigger: 'scheduled',
    mode: 'jev-only',
    marketView: 'Code-only test plan',
    noTradeReasons: [],
    stocks: {
      AAPL: {
        symbol: 'AAPL',
        rating: 'Buy',
        conviction: 0.9,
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
  jevStore.recordChartScreen({
    symbol: 'AAPL',
    question: chartQuestion(plan.stocks.AAPL),
    at: new Date(nowMs - 60_000),
    result: { entryMatch: 0.92, invalidated: 0.05, model: 'jev-latest', inputTokens: 100, outputTokens: 5, costMicros: 4 },
  });

  let plannerCalls = 0;
  let jevModelCalls = 0;
  const spyJev = createJevScreener({
    client: {
      async systemOne() {
        jevModelCalls++;
        throw new Error('Model call should never happen for Saxo');
      },
    },
  });

  const service = createTradingService({
    broker,
    journal,
    riskStore,
    riskConfig: loadRiskConfig(DEFAULT_CONFIG_PATH),
    marketStore,
    jevStore,
    plannerStore,
    plannerConfig: { ...loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH), mode: 'providers' },
    loopStore,
    finnhub: null,
    edgar: null,
    jevScreener: spyJev,
    stocks: [{ symbol: 'AAPL', market: 'US', cik: 320193 }],
    haltFile: join(dataDir, 'HALT'),
    clock,
    tickIntervalMs: 60_000,
    reconcileIntervalMs: 60_000,
    runPlanner: async () => { plannerCalls++; throw new Error('Planner model call forbidden on Saxo'); },
  });

  try {
    service.riskEngine.markEquity({ at: '2026-12-07T08:00:00.000Z', equityCents: 10_000_000, cashCents: 10_000_000, heldOrders: [], positions: [] });
    await service.tick();
    await service.flush();

    assert.equal(plannerCalls, 0);
    assert.equal(jevModelCalls, 0);

    // Poller logged fetch_log rows under source 'saxo'
    const sources = (marketStore.db.prepare("SELECT DISTINCT source FROM fetch_log WHERE source = 'saxo'").all() as { source: string }[]).map(r => r.source);
    assert.deepEqual(sources, ['saxo']);

    // Snapshot built from Saxo store is marked code-only
    const snap = buildSnapshot(marketStore, { symbol: 'AAPL', market: 'US', cik: 320193 }, new Date(nowMs));
    assert.equal(isCodeOnlySnapshot(snap), true);

    // Order was placed with whole shares, ManualOrder: false, 3-order IOC bracket
    const opens = journal.recent(10).filter(i => i.kind === 'open');
    assert.equal(opens.length, 1);
    assert.equal(opens[0].subject, 'instrument:saxo:211');
    assert.equal(opens[0].state, 'accepted');

    await service.reconcile();
    const afterReconcile = journal.get(opens[0].id)!;
    assert.equal(afterReconcile.state, 'filled');
    assert.ok(afterReconcile.positionId !== null);

    // Verify all completion signals: precheck -> ManualOrder: false IOC entry with 2 GTC legs -> audit reconcile -> DELETE >= 1s before Sell -> 0 real-network writes
    const precheckReq = standIn.state.requests.find(r => r.method === 'POST' && r.path === '/trade/v2/orders/precheck');
    const buyWire = standIn.state.requests.find(r => r.method === 'POST' && r.path === '/trade/v2/orders' && (r.body as any).BuySell === 'Buy')!;
    assert.ok(precheckReq && buyWire);
    assert.ok(precheckReq.receivedAt <= buyWire.receivedAt);
    assert.deepEqual((precheckReq.body as any).FieldGroups, ['Costs']);
    assert.equal((precheckReq.body as any).ManualOrder, false);
    assert.equal((buyWire.body as any).OrderDuration?.DurationType, 'ImmediateOrCancel');
    assert.equal((buyWire.body as any).ExternalReference, opens[0].id);
    assert.equal(buyWire.headers['x-request-id'], opens[0].id);
    assert.equal((buyWire.body as any).ManualOrder, false);
    assert.equal((buyWire.body as any).Orders.length, 2);
    assert.equal((buyWire.body as any).Orders[0].OrderType, 'Stop');
    assert.equal((buyWire.body as any).Orders[0].OrderDuration?.DurationType, 'GoodTillCancel');
    assert.equal((buyWire.body as any).Orders[0].ManualOrder, false);
    assert.equal((buyWire.body as any).Orders[1].OrderType, 'Limit');
    assert.equal((buyWire.body as any).Orders[1].OrderDuration?.DurationType, 'GoodTillCancel');
    assert.equal((buyWire.body as any).Orders[1].ManualOrder, false);
    assert.equal(Number.isSafeInteger((buyWire.body as any).Amount), true);
    assert.ok(standIn.state.requests.some(r => r.path === '/port/v1/orders/me'));
    assert.ok(standIn.state.requests.some(r => r.path === '/cs/v1/audit/orderactivities'));

    // Advance past churn-brake 60 min gap and flatten -> safe close cancels working stops then sells >= 1 s later
    nowMs += 65 * 60_000;
    service.setFlatten(true, 'e2e-close-test');
    await service.tick();
    await service.flush();
    await service.reconcile();

    const closes = journal.recent(10).filter(i => i.kind === 'close');
    assert.equal(closes.length, 1);
    assert.equal(closes[0].state, 'closed');
    const deleteReq = standIn.state.requests.find(r => r.method === 'DELETE' && r.path.startsWith('/trade/v2/orders/'));
    const sellWire = standIn.state.requests.find(r => r.method === 'POST' && r.path === '/trade/v2/orders' && (r.body as any).BuySell === 'Sell');
    assert.ok(deleteReq && sellWire);
    assert.ok(sellWire.receivedAt - deleteReq.receivedAt >= 1_000);
    assert.equal((sellWire.body as any).ManualOrder, false);
    assert.equal(standIn.state.positions.length, 0);
    assert.equal(standIn.state.openOrders.length, 0);
    assert.equal(SAXO_REAL_WRITES_ENABLED, false);
    assert.ok(standIn.state.requests.every(r => r.environment === 'sim'));
    assert.equal(plannerCalls, 0);
    assert.equal(jevModelCalls, 0);
  } finally {
    await service.stop();
  }
});
