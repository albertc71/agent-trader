// Integration and safety checks for AGT-259 Part 2 (ibkr-loop-adapter): running src/loop/service.ts
// over IBKR's paper adapter and stand-in Gateway with real poller, risk engine, order journal, and
// recorded lots, while sharing one 10 req/s pacer per Gateway and keeping stores isolated under ibkr-recorded.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NotSentError } from '../../errors.ts';
import { storeOwner } from '../../../environment.ts';
import { createPoller } from '../../../market/poller.ts';
import { loadPlannerConfig } from '../../../planner/config.ts';
import { loadRiskConfig } from '../../../risk/config.ts';
import type { WatchedStock } from '../../../watchlist.ts';
import { createGatewayStandIn } from './gateway-stand-in.ts';
import type { IbContract, IbHistoricalBar, IbQuote } from './gateway.ts';
import { createIbkrPacing } from './pacing.ts';
import { createPaperIbkrBroker, MAX_UNITS_PER_ORDER } from './paper-broker.ts';
import { createIbkrPaperLoop } from './paper-loop.ts';
import { createPaperSession } from './paper-session.ts';
import { asLotLedger, openRecordedJournal } from './recorded-stores.ts';
import { ibkrKey } from './venue.ts';

const ACCOUNT = 'DU1234567';
const AAPL: IbContract = { conId: 265598, symbol: 'AAPL', currency: 'USD', exchange: 'SMART', primaryExch: 'NASDAQ', longName: 'Apple Inc', secType: 'STK', orderTypes: 'LMT,STP,MKT' };
const SHEL_L: IbContract = { conId: 39341214, symbol: 'SHEL', currency: 'GBP', exchange: 'SMART', primaryExch: 'LSE', longName: 'SHELL PLC', priceMagnifier: 100, secType: 'STK', orderTypes: 'LMT,STP,MKT' };
const GBPUSD: IbContract = { conId: 12087792, symbol: 'GBP', currency: 'USD', exchange: 'IDEALPRO', longName: 'GBP.USD', secType: 'CASH', orderTypes: 'LMT,MKT' };
const STOCK_ACCOUNT_VALUES = [{ tag: 'TradingType-S', value: 'STKNOPT', currency: '' }];

function makeDailyBars(count: number, endUtcMs: number, basePrice: number): IbHistoricalBar[] {
  const bars: IbHistoricalBar[] = [];
  let cursor = new Date(endUtcMs - count * 2 * 86_400_000);
  while (bars.length < count) {
    const day = cursor.getUTCDay();
    if (day !== 0 && day !== 6) {
      const ymd = cursor.toISOString().slice(0, 10).replaceAll('-', '');
      const close = Number((basePrice + bars.length * 0.05).toFixed(2));
      bars.push({ time: ymd, open: Number((close - 0.5).toFixed(2)), high: Number((close + 1).toFixed(2)), low: Number((close - 1).toFixed(2)), close, volume: 1_000_000 });
    }
    cursor = new Date(cursor.getTime() + 86_400_000);
  }
  return bars;
}

function make5mBars(count: number, endUtcMs: number, basePrice: number): IbHistoricalBar[] {
  const bars: IbHistoricalBar[] = [];
  for (let i = count; i >= 1; i -= 1) {
    const t = Math.floor((endUtcMs - i * 300_000) / 1000);
    const close = Number((basePrice + (count - i) * 0.02).toFixed(2));
    bars.push({ time: String(t), open: Number((close - 0.05).toFixed(2)), high: Number((close + 0.1).toFixed(2)), low: Number((close - 0.1).toFixed(2)), close, volume: 50_000 });
  }
  return bars;
}

function fakeClock(startMs = Date.parse('2026-12-04T15:00:00.000Z')) {
  let nowMs = startMs;
  return {
    now: () => nowMs,
    sleep: async (ms: number) => { nowMs += ms; },
    advance: (ms: number) => { nowMs += ms; },
  };
}

test('IBKR loop adapter (AGT-259): end-to-end service.ts journey across poller, portfolio, eligibility, riskEngine.placeBuy, editStops, close/closedPositions, quoteCosts, and restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ibkr-loop-e2e-'));
  const dataDir = join(root, 'data-ibkr');
  try {
    const clock = fakeClock();
    const dailyAapl = makeDailyBars(65, clock.now(), 230);
    const fiveMinAapl = make5mBars(24, clock.now(), 238);
    const dailyShel = makeDailyBars(65, clock.now(), 2500);
    const fiveMinShel = make5mBars(24, clock.now(), 2550);
    const quotes: Record<number, IbQuote> = {
      [AAPL.conId]: { conId: AAPL.conId, ask: 238.5, bid: 238.48, last: 238.49, marketDataType: 1, tickType: 2, sourceTimeMs: null },
      [SHEL_L.conId]: { conId: SHEL_L.conId, ask: 2560, bid: 2558, last: 2559, marketDataType: 1, tickType: 2, sourceTimeMs: null },
      [GBPUSD.conId]: { conId: GBPUSD.conId, ask: 1.2702, bid: 1.2698, last: 1.27, marketDataType: 1, tickType: 2, sourceTimeMs: null },
    };
    const standIn = createGatewayStandIn({
      contracts: [AAPL, SHEL_L, GBPUSD],
      quotes,
      bars: {
        [`${AAPL.conId}:1 day`]: dailyAapl,
        [`${AAPL.conId}:5 mins`]: fiveMinAapl,
        [`${SHEL_L.conId}:1 day`]: dailyShel,
        [`${SHEL_L.conId}:5 mins`]: fiveMinShel,
      },
      summary: [
        { tag: 'TotalCashValue', value: '50000', currency: 'USD' },
        { tag: 'NetLiquidation', value: '50000', currency: 'USD' },
      ],
      accountValues: STOCK_ACCOUNT_VALUES,
      whatIf: { commission: 1.25, commissionCurrency: 'USD' },
    });

    const stocks: WatchedStock[] = [
      { symbol: 'AAPL', market: 'US' },
      { symbol: 'SHEL.L', market: 'UK' },
    ];
    const riskConfig = loadRiskConfig();
    const plannerConfig = { ...loadPlannerConfig(), mode: 'jev-only' as const, fallbackToJev: true, jevFallbackCanPermitBuys: true };

    const loop1 = createIbkrPaperLoop({
      dataDir,
      gateway: standIn.gateway,
      account: ACCOUNT,
      clientId: 3,
      protection: 'verified',
      clock,
      stocks,
      riskConfig,
      plannerConfig,
      tickIntervalMs: 60_000,
      reconcileIntervalMs: 10_000,
    });
    standIn.managedAccounts(ACCOUNT);

    // 1. Poll market through the IBKR broker adapter (search, live level-1 rates, 1d + 5m candles).
    const poller = createPoller({ broker: loop1.broker, store: loop1.marketStore, stocks, finnhub: null, edgar: null, clock });
    await poller.refreshSessions();
    await poller.runDue();
    assert.equal(loop1.marketStore.instrumentId('AAPL'), AAPL.conId);
    assert.equal(loop1.marketStore.instrumentId('SHEL.L'), SHEL_L.conId);
    assert.equal(loop1.marketStore.latestRate(AAPL.conId, new Date(clock.now()).toISOString())?.ask, 238.5);
    assert.equal(loop1.marketStore.candles(AAPL.conId, 'OneDay', new Date(clock.now()).toISOString(), 100).length, 65);
    assert.equal(loop1.marketStore.candles(AAPL.conId, 'FiveMinutes', new Date(clock.now()).toISOString(), 50).length, 24);

    // 2. Service tick runs portfolio, eligibility, GBPUSD conversion, equity mark, code-only plan,
    //    and proposes zero unattended buys while Jev chart screening is off on unlicensed IBKR.
    await loop1.service.tick();
    const stateAfterTick = loop1.service.getState();
    assert.equal(stateAfterTick.account.cashCents, 5_000_000);
    assert.equal(stateAfterTick.account.equityCents, 5_000_000);
    assert.equal(stateAfterTick.status.lastError, null);
    assert.equal(stateAfterTick.plans.us?.mode, 'jev-only');
    assert.equal(standIn.placed.length, 0);

    // Without Jev chart scores (code-only IBKR leaves Jev screening off), Gate 5 blocks a proposed Buy with nothing placed.
    const gate5Block = await loop1.service.riskEngine.placeBuy(
      loop1.journal,
      loop1.broker,
      { side: 'buy', symbol: 'AAPL', instrument: ibkrKey(AAPL.conId), notionalCents: 100_000, limitRate: 238.5 },
      {
        account: { at: new Date(clock.now()).toISOString(), equityCents: 5_000_000, cashCents: 5_000_000, heldOrders: [], positions: [] },
        stock: {
          symbol: 'AAPL',
          instrument: ibkrKey(AAPL.conId),
          exchangeOpen: true,
          currentlyTradable: true,
          quote: { instrument: ibkrKey(AAPL.conId), ask: 238.5, bid: 238.48, at: new Date(clock.now()).toISOString() },
          usdPerQuoteUnit: 1,
          eligibility: { instrument: ibkrKey(AAPL.conId), minimumCents: 0, maxUnits: MAX_UNITS_PER_ORDER, fractionalUnits: false },
          chartCondition: true,
          entryMatch: null,
          invalidated: null,
          chartScreenedAt: null,
          news: [],
        },
        plan: { date: '2026-12-04', market: 'us', ratings: { AAPL: 'Buy' } },
      },
    );
    assert.equal(gate5Block.verdict.approved, false);
    assert.equal(gate5Block.verdict.gate, 5);
    assert.equal(standIn.placed.length, 0);

    // 3. quoteCosts converts SHEL.L pence via priceMagnifier=100 into GBP before computing FX (0.03%) and SDRT (0.5%).
    const ukCosts = await loop1.broker.quoteCosts!({ symbol: 'SHEL.L', instrument: ibkrKey(SHEL_L.conId), units: 10, limitRate: 2560, stopLossRate: 2500, takeProfitRate: 2680 });
    assert.deepEqual(ukCosts.charges.map(c => c.kind).sort(), ['commission', 'fx', 'sdrt']);
    assert.equal(ukCosts.charges.find(c => c.kind === 'fx')?.amount, Number(((10 * 2560 / 100) * 3 / 10_000).toFixed(10)));
    assert.equal(ukCosts.charges.find(c => c.kind === 'sdrt')?.amount, (10 * 2560 / 100) * 0.005);

    // 4. Non-live quotes (frozen=2, delayed=3) are rejected from broker.rates().
    quotes[AAPL.conId] = { conId: AAPL.conId, ask: 240, bid: 239.9, last: 240, marketDataType: 3, tickType: 67, sourceTimeMs: null };
    assert.deepEqual(await loop1.broker.rates([AAPL.conId]), []);
    quotes[AAPL.conId] = { conId: AAPL.conId, ask: 238.5, bid: 238.48, last: 238.49, marketDataType: 1, tickType: 2, sourceTimeMs: null };

    // 5. Place IOC bracket buy through the real service riskEngine -> journal -> IBKR broker -> stand-in,
    //    and verify MAX_UNITS_PER_ORDER and off-tick limits are refused before reaching Gateway.
    await assert.rejects(() => loop1.broker.open({ symbol: 'AAPL', instrument: ibkrKey(AAPL.conId), units: MAX_UNITS_PER_ORDER + 1, limitRate: 238.5, stopLossRate: 233.74, takeProfitRate: 248.05 }, 'over-units'), NotSentError);
    await assert.rejects(() => loop1.broker.open({ symbol: 'AAPL', instrument: ibkrKey(AAPL.conId), units: 4, limitRate: 238.504, stopLossRate: 233.74, takeProfitRate: 248.05 }, 'off-tick'), NotSentError);

    const buyResult = await loop1.service.riskEngine.placeBuy(
      loop1.journal,
      loop1.broker,
      { side: 'buy', symbol: 'AAPL', instrument: ibkrKey(AAPL.conId), notionalCents: 100_000, limitRate: 238.5 },
      {
        account: { at: new Date(clock.now()).toISOString(), equityCents: 5_000_000, cashCents: 5_000_000, heldOrders: [], positions: [] },
        stock: {
          symbol: 'AAPL',
          instrument: ibkrKey(AAPL.conId),
          exchangeOpen: true,
          currentlyTradable: true,
          quote: { instrument: ibkrKey(AAPL.conId), ask: 238.5, bid: 238.48, at: new Date(clock.now()).toISOString() },
          usdPerQuoteUnit: 1,
          eligibility: { instrument: ibkrKey(AAPL.conId), minimumCents: 0, maxUnits: MAX_UNITS_PER_ORDER, fractionalUnits: false },
          chartCondition: true,
          entryMatch: 0.9,
          invalidated: 0.05,
          chartScreenedAt: new Date(clock.now()).toISOString(),
          news: [],
        },
        plan: { date: '2026-12-04', market: 'us', ratings: { AAPL: 'Buy' } },
      },
    );
    assert.equal(buyResult.verdict.approved, true);
    assert.equal(buyResult.intent?.state, 'accepted');
    assert.equal(standIn.placed.length, 1);
    const parentOrder = standIn.placed[0].orders;
    assert.deepEqual(parentOrder.map(o => [o.orderType, o.tif, o.transmit]), [
      ['LMT', 'IOC', false],
      ['STP', 'GTC', false],
      ['LMT', 'GTC', true],
    ]);

    const filledUnits = parentOrder[0].totalQuantity;
    standIn.state.statuses.push(
      { orderId: 100, permId: 7100, status: 'Filled', filled: filledUnits, remaining: 0, avgFillPrice: 238.5, clientId: 3, conId: AAPL.conId, account: ACCOUNT, action: 'BUY', lmtPrice: 238.5 },
      { orderId: 101, permId: 7101, status: 'Submitted', filled: 0, remaining: filledUnits, avgFillPrice: 0, clientId: 3, conId: AAPL.conId, account: ACCOUNT, action: 'SELL', auxPrice: parentOrder[1].auxPrice },
      { orderId: 102, permId: 7102, status: 'Submitted', filled: 0, remaining: filledUnits, avgFillPrice: 0, clientId: 3, conId: AAPL.conId, account: ACCOUNT, action: 'SELL', lmtPrice: parentOrder[2].lmtPrice },
    );
    standIn.state.executions.push({
      execId: '0000e0d5.65a100.01.01', orderId: 100, permId: 7100, clientId: 3, conId: AAPL.conId, account: ACCOUNT,
      side: 'BOT', shares: filledUnits, price: 238.5, at: new Date(clock.now()).toISOString(), commission: 1.25, commissionCurrency: 'USD',
    });

    clock.advance(20_000);
    await loop1.service.reconcile();
    await loop1.service.tick();
    assert.equal(loop1.journal.get(buyResult.intent!.id)?.state, 'filled');
    const portAfterFill = await loop1.broker.portfolio();
    assert.equal(portAfterFill.positions.length, 1);
    assert.deepEqual(portAfterFill.positions[0], {
      positionId: 100,
      instrument: ibkrKey(AAPL.conId),
      units: filledUnits,
      openRate: null,
      stopLossRate: parentOrder[1].auxPrice,
      takeProfitRate: parentOrder[2].lmtPrice,
    });

    // 6. Off-tick editStops is refused before placing and leaves no durable sale reservation blocking close;
    //    on-tick editStops updates both stops and settles cleanly.
    await assert.rejects(() => loop1.broker.editStops(100, { stopLossRate: 235.104 }, 'bad-edit'), /not on a tick/);
    const editIntent = await loop1.journal.submitEdit(loop1.broker, 100, { stopLossRate: 235.1, takeProfitRate: 249.5 }, 'AAPL');
    assert.equal(editIntent.state, 'accepted');
    clock.advance(20_000);
    await loop1.service.reconcile();
    await loop1.service.tick();
    const afterEdit = await loop1.broker.portfolio();
    assert.equal(afterEdit.positions[0].stopLossRate, 235.1);
    assert.equal(afterEdit.positions[0].takeProfitRate, 249.5);
    assert.equal(loop1.journal.get(editIntent.id)?.state, 'done');

    // 7. Restart loop against the same dataDir: stores carry ibkr-recorded ownership and state persists.
    await loop1.close();
    for (const file of ['orders.sqlite', 'risk.sqlite', 'lots.sqlite', 'market.sqlite', 'loop.sqlite', 'planner.sqlite', 'jev.sqlite']) {
      assert.equal(storeOwner(join(dataDir, file)), 'ibkr-recorded', `${file} stamped ibkr-recorded`);
    }
    const loop2 = createIbkrPaperLoop({
      dataDir,
      gateway: standIn.gateway,
      account: ACCOUNT,
      clientId: 3,
      protection: 'verified',
      clock,
      stocks,
      riskConfig,
      plannerConfig,
      tickIntervalMs: 60_000,
      reconcileIntervalMs: 10_000,
    });
    standIn.managedAccounts(ACCOUNT);

    // 8. Close position through journal and verify protective orders cancel first and close settles.
    const closeIntent = await loop2.journal.submitClose(loop2.broker, 100, ibkrKey(AAPL.conId), 'AAPL');
    assert.equal(closeIntent.state, 'accepted');
    assert.ok(standIn.cancelled.includes(101) && standIn.cancelled.includes(102));
    const closeOrder = standIn.placed.at(-1)!.orders[0];
    standIn.state.statuses.push({ orderId: closeOrder.orderId, permId: 7103, status: 'Filled', filled: filledUnits, remaining: 0, avgFillPrice: 241.0, clientId: 3, conId: AAPL.conId, account: ACCOUNT, action: 'SELL' });
    standIn.state.executions.push({
      execId: '0000e0d5.65a103.01.01', orderId: closeOrder.orderId, permId: 7103, clientId: 3, conId: AAPL.conId, account: ACCOUNT,
      side: 'SLD', shares: filledUnits, price: 241.0, at: new Date(clock.now() + 1000).toISOString(), commission: 1.25, commissionCurrency: 'USD',
    });
    clock.advance(20_000);
    await loop2.service.reconcile();
    await loop2.service.tick();
    assert.equal(loop2.journal.get(closeIntent.id)?.state, 'closed');
    assert.equal((await loop2.broker.portfolio()).positions.length, 0);

    // 9. A protective stop exit (not initiated by submitClose) is reported by closedPositions and reconciled by journal.
    const buy2 = await loop2.journal.submitOpen(loop2.broker, { symbol: 'AAPL', instrument: ibkrKey(AAPL.conId), units: 2, limitRate: 238.5, stopLossRate: 233.74, takeProfitRate: 248.05 });
    const stopOrderId = buy2.orderId! + 1;
    standIn.state.statuses.push(
      { orderId: buy2.orderId!, permId: 7200, status: 'Filled', filled: 2, remaining: 0, avgFillPrice: 238.5, clientId: 3, conId: AAPL.conId, account: ACCOUNT, action: 'BUY', lmtPrice: 238.5 },
      { orderId: stopOrderId, permId: 7201, status: 'Filled', filled: 2, remaining: 0, avgFillPrice: 233.74, clientId: 3, conId: AAPL.conId, account: ACCOUNT, action: 'SELL', auxPrice: 233.74 },
      { orderId: buy2.orderId! + 2, permId: 7202, status: 'Cancelled', filled: 0, remaining: 2, avgFillPrice: 0, clientId: 3, conId: AAPL.conId, account: ACCOUNT, action: 'SELL', lmtPrice: 248.05 },
    );
    standIn.state.executions.push(
      { execId: '0000e0d5.65a200.01.01', orderId: buy2.orderId!, permId: 7200, clientId: 3, conId: AAPL.conId, account: ACCOUNT, side: 'BOT', shares: 2, price: 238.5, at: new Date(clock.now() + 2000).toISOString(), commission: 1.0, commissionCurrency: 'USD' },
      { execId: '0000e0d5.65a201.01.01', orderId: stopOrderId, permId: 7201, clientId: 3, conId: AAPL.conId, account: ACCOUNT, side: 'SLD', shares: 2, price: 233.74, at: new Date(clock.now() + 3000).toISOString(), commission: 1.0, commissionCurrency: 'USD' },
    );
    clock.advance(20_000);
    await loop2.service.reconcile();
    const closed = await loop2.broker.closedPositions('2026-12-01');
    assert.equal(closed.length, 1);
    assert.equal(closed[0].positionId, buy2.orderId);
    assert.equal(closed[0].exit, 'stop-loss');
    assert.equal(closed[0].netProfitUsd, (233.74 - 238.5) * 2 - 2.0);

    await loop2.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('IBKR loop adapter (AGT-259): eligibility fails closed when TradingType-S is absent while keeping canClose available for found contracts', async () => {
  const clock = fakeClock();
  const missingPermStandIn = createGatewayStandIn({
    contracts: [AAPL, { ...SHEL_L, ineligibilityReasons: ['Market subscription required'] }],
    summary: [{ tag: 'TotalCashValue', value: '10000', currency: 'USD' }],
    // Omit accountValues (TradingType-S missing) -> buys must fail closed!
  });
  const session = createPaperSession(ACCOUNT);
  missingPermStandIn.gateway.onManagedAccounts(a => session.onManagedAccounts(a));
  const lots = openRecordedJournal(':memory:');
  const ledger = asLotLedger(lots);

  const broker = createPaperIbkrBroker({ gateway: missingPermStandIn.gateway, session, ledger, clientId: 3, baseCurrency: 'USD', protection: 'verified', clock });
  missingPermStandIn.managedAccounts(ACCOUNT);
  const res = await broker.eligibility(['AAPL', 'SHEL.L']);
  assert.deepEqual([res[0].canOpen, res[0].canClose, res[0].fractionalUnits, res[0].unitsQuantityType], [false, true, false, 'shares']);
  assert.deepEqual([res[1].canOpen, res[1].canClose], [false, true]);

  // Explicit TradingType-S without stock permission also blocks buys while leaving closes allowed.
  const deniedStandIn = createGatewayStandIn({
    contracts: [AAPL],
    accountValues: [{ tag: 'TradingType-S', value: 'NONE', currency: '' }],
  });
  const deniedSession = createPaperSession(ACCOUNT);
  deniedStandIn.gateway.onManagedAccounts(a => deniedSession.onManagedAccounts(a));
  const deniedBroker = createPaperIbkrBroker({ gateway: deniedStandIn.gateway, session: deniedSession, ledger, clientId: 3, baseCurrency: 'USD', protection: 'verified', clock });
  deniedStandIn.managedAccounts(ACCOUNT);
  const denied = await deniedBroker.eligibility(['AAPL']);
  assert.deepEqual([denied[0].canOpen, denied[0].canClose], [false, true]);

  // An LSE contract quoted in pounds (priceMagnifier !== 100) is refused for buys while keeping closes allowed.
  const lsePoundsStandIn = createGatewayStandIn({
    contracts: [AAPL, { ...SHEL_L, priceMagnifier: 1 }],
    accountValues: STOCK_ACCOUNT_VALUES,
  });
  const lsePoundsSession = createPaperSession(ACCOUNT);
  lsePoundsStandIn.gateway.onManagedAccounts(a => lsePoundsSession.onManagedAccounts(a));
  const lsePoundsBroker = createPaperIbkrBroker({ gateway: lsePoundsStandIn.gateway, session: lsePoundsSession, ledger, clientId: 3, baseCurrency: 'USD', protection: 'verified', clock });
  lsePoundsStandIn.managedAccounts(ACCOUNT);
  const lsePounds = await lsePoundsBroker.eligibility(['AAPL', 'SHEL.L']);
  assert.deepEqual([lsePounds[0].canOpen, lsePounds[0].canClose], [true, true]);
  assert.deepEqual([lsePounds[1].canOpen, lsePounds[1].canClose], [false, true]);

  // Foreign Demo store in data-ibkr refuses startup.
  const root = mkdtempSync(join(tmpdir(), 'ibkr-readonly-'));
  try {
    const foreignDb = new DatabaseSync(join(root, 'notes.sqlite'));
    foreignDb.exec('CREATE TABLE demo_note (x INTEGER);');
    foreignDb.close();
    assert.throws(() => createIbkrPaperLoop({ dataDir: root, gateway: deniedStandIn.gateway, account: ACCOUNT, clientId: 3, clock }), /belongs to a Demo engine/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  lots.close();
});

test('IBKR loop adapter (AGT-259): single shared paceGateway holds <= 10/s across loop reconciler and broker reads, <= 5 historical/2s & <= 60/10m, and fails closed on frozen clock', async () => {
  const clock = fakeClock(1_000_000);
  const pacing = createIbkrPacing(clock);
  const histTimes: number[] = [];
  for (let i = 0; i < 65; i += 1) {
    await pacing.runHistorical(async () => { histTimes.push(clock.now()); });
  }
  for (let i = 0; i < histTimes.length; i += 1) {
    const in2s = histTimes.filter(t => t > histTimes[i] - 2_000 && t <= histTimes[i]);
    const in10m = histTimes.filter(t => t > histTimes[i] - 600_000 && t <= histTimes[i]);
    assert.ok(in2s.length <= 5, `expected <= 5 historical requests in 2s window, got ${in2s.length}`);
    assert.ok(in10m.length <= 60, `expected <= 60 historical requests in 10m window, got ${in10m.length}`);
  }

  // Verify reconcileGateway + paper-broker share ONE paced Gateway budget (<= 10 req/s combined at Gateway).
  const root = mkdtempSync(join(tmpdir(), 'ibkr-shared-pace-'));
  try {
    const sharedClock = fakeClock(2_000_000);
    const gatewayTimes: number[] = [];
    const standIn = createGatewayStandIn({
      contracts: [AAPL],
      summary: [{ tag: 'TotalCashValue', value: '10000', currency: 'USD' }, { tag: 'NetLiquidation', value: '10000', currency: 'USD' }],
      accountValues: STOCK_ACCOUNT_VALUES,
      afterCall: () => { gatewayTimes.push(sharedClock.now()); },
    });
    const loop = createIbkrPaperLoop({
      dataDir: root,
      gateway: standIn.gateway,
      account: ACCOUNT,
      clientId: 3,
      protection: 'verified',
      clock: sharedClock,
      stocks: [{ symbol: 'AAPL', market: 'US' }],
    });
    standIn.managedAccounts(ACCOUNT);
    // Run multiple overlapping calls concurrently without outer pacing: createIbkrPaperLoop shares one 10/s budget internally.
    await Promise.all([
      loop.broker.portfolio(),
      loop.broker.reconcileNow(),
      loop.broker.eligibility(['AAPL']),
      loop.broker.eligibility(['AAPL']),
      loop.broker.search('AAPL'),
      loop.broker.instruments([AAPL.conId]),
    ]);
    for (let i = 0; i < gatewayTimes.length; i += 1) {
      const in1s = gatewayTimes.filter(t => t > gatewayTimes[i] - 1_000 && t <= gatewayTimes[i]);
      assert.ok(in1s.length <= 10, `expected <= 10 gateway requests in 1s window across shared pacer, got ${in1s.length}`);
    }
    await loop.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  // Frozen clock fails closed with NotSentError instead of spinning.
  const frozenPacing = createIbkrPacing({ now: () => 5000, sleep: async () => {} });
  for (let i = 0; i < 10; i += 1) await frozenPacing.run(async () => {});
  await assert.rejects(() => frozenPacing.run(async () => {}), error => error instanceof NotSentError && /advance clock/.test(error.message));
});
