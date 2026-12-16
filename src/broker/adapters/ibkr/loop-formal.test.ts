// Formal verification checks for AGT-259 Part 2 (ibkr-loop-adapter).
// Each rule is stated in plain English from VISION.md and AGT-257 and checked against the real modules.

import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JevScreener } from '../../../jev/client.ts';
import type { WatchedStock } from '../../../watchlist.ts';
import { createGatewayStandIn } from './gateway-stand-in.ts';
import type { IbContract } from './gateway.ts';
import { reconcileGateway } from './own-orders.ts';
import { paceGateway } from './pacing.ts';
import { createPaperIbkrBroker, MAX_UNITS_PER_ORDER } from './paper-broker.ts';
import { createPaperSession } from './paper-session.ts';
import { asLotLedger, openRecordedJournal } from './recorded-stores.ts';
import { ibkrKey } from './venue.ts';

// Register stand-in cleared deployment entries in this test process only so the licensed Tiingo
// path of createIbkrPaperLoop / service.ts can be exercised end-to-end without editing repo clearance config.
const TIINGO_MAP = {
  'five-minute-bars': 'tiingo-24x5-consolidated',
  'daily-bars': 'tiingo-eod-composite',
  'latest-price': 'tiingo-24x5-consolidated',
  'company-news': 'tiingo-news',
};
const CLEARANCES = Object.entries(TIINGO_MAP).flatMap(([dataset, product]) =>
  ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'].map(model => ({
    dataset,
    product,
    provider: 'anthropic-api',
    endpoint: 'https://api.anthropic.com/v1/messages',
    accountType: 'personal',
    model,
    accountEvidence: 'Fixture account proof',
    evidence: 'Fixture clearance',
  })),
);
const hook = registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (!url.endsWith('/market/clearance.ts')) return result;
    const source = typeof result.source === 'string' ? result.source : Buffer.from(result.source as ArrayBuffer).toString('utf8');
    const target = 'export const CLEARED_DEPLOYMENTS: readonly Clearance[] = Object.freeze([]);';
    if (!source.includes(target)) throw new Error('CLEARED_DEPLOYMENTS marker missing');
    return { ...result, source: source.replace(target, `export const CLEARED_DEPLOYMENTS: readonly Clearance[] = Object.freeze(${JSON.stringify(CLEARANCES)});`) };
  },
});

const [
  { tradingHours },
  { makeDeploymentBindingRecord, verifyDeploymentBinding },
  { openTiingoStore },
  { runSessionPlan },
  { loadPlannerConfig },
  { openPlannerStore },
  { createRiskEngine },
  { loadRiskConfig },
  { openRiskStore },
  { openJournal },
  { createIbkrPaperLoop },
] = await Promise.all([
  import('../../../market/calendar.ts'),
  import('../../../market/deployment-binding.ts'),
  import('../../../market/tiingo-store.ts'),
  import('../../../planner/agents.ts'),
  import('../../../planner/config.ts'),
  import('../../../planner/store.ts'),
  import('../../../risk/engine.ts'),
  import('../../../risk/config.ts'),
  import('../../../risk/store.ts'),
  import('../../../orders/journal.ts'),
  import('./paper-loop.ts'),
]);
hook.deregister();

const ACCOUNT = 'DU1234567';
const AAPL: IbContract = { conId: 265598, symbol: 'AAPL', currency: 'USD', exchange: 'SMART', primaryExch: 'NASDAQ', longName: 'Apple Inc', secType: 'STK' };
const SHEL_L: IbContract = { conId: 39341214, symbol: 'SHEL', currency: 'GBP', exchange: 'SMART', primaryExch: 'LSE', longName: 'SHELL PLC', priceMagnifier: 100, secType: 'STK' };
const STOCK_ACCOUNT_VALUES = [{ tag: 'TradingType-S', value: 'STKNOPT', currency: '' }];

function clockAt(iso = '2026-12-04T15:00:00.000Z') {
  let nowMs = Date.parse(iso);
  return { now: () => nowMs, sleep: async (ms: number) => { nowMs += ms; }, advance: (ms: number) => { nowMs += ms; } };
}

// Rule 1:
// When running the trading loop on IBKR without a licensed Tiingo feed, zero IBKR market quote, bar,
// account figure, position, or plan summary derived from IBKR data reaches any model request across
// planner modes, triggers, and Jev screener entry points; when licensed Tiingo is active in createIbkrPaperLoop,
// model requests carry only Tiingo feed data and never IBKR market data.
test('Formal rule 1 (bounded check): no IBKR value reaches any model request without a licensed feed, and Tiingo-backed loop sends only Tiingo data', async () => {
  const sentinelPrice = 918.27;
  const sentinelCash = '76543.21';
  const modes = ['claude-cli', 'claude-api', 'providers', 'jev-only'] as const;
  const triggers = ['scheduled', 'jev-escalation', 'manual'] as const;

  for (const mode of modes) {
    for (const trigger of triggers) {
      const root = mkdtempSync(join(tmpdir(), 'ibkr-fv1-'));
      const dataDir = join(root, 'data-ibkr');
      try {
        const clock = clockAt('2026-12-04T15:00:00.000Z');
        const modelPayloads: string[] = [];
        const jevScreener: JevScreener = {
          async screenNewsItem(input) { modelPayloads.push(JSON.stringify(input)); throw new Error('Jev news model called'); },
          async screenChart(input) { modelPayloads.push(JSON.stringify(input)); throw new Error('Jev chart model called'); },
        };
        const spyPlanner: typeof runSessionPlan = async (opts) => {
          return runSessionPlan({
            ...opts,
            sendCli: async (_prog, spec) => { modelPayloads.push(JSON.stringify(spec)); throw new Error('CLI model called'); },
            sendApi: async (spec) => { modelPayloads.push(JSON.stringify(spec)); throw new Error('API model called'); },
            sendPlanCli: async (_p, _prog, spec) => { modelPayloads.push(JSON.stringify(spec)); throw new Error('Plan CLI called'); },
          });
        };

        const standIn = createGatewayStandIn({
          contracts: [AAPL],
          quotes: { [AAPL.conId]: { conId: AAPL.conId, ask: sentinelPrice, bid: sentinelPrice - 0.1, last: sentinelPrice, marketDataType: 1, tickType: 2, sourceTimeMs: null } },
          summary: [
            { tag: 'TotalCashValue', value: sentinelCash, currency: 'USD' },
            { tag: 'NetLiquidation', value: sentinelCash, currency: 'USD' },
          ],
          accountValues: STOCK_ACCOUNT_VALUES,
        });
        const stocks: WatchedStock[] = [{ symbol: 'AAPL', market: 'US' }];
        const plannerConfig = {
          ...loadPlannerConfig(),
          mode,
          fallbackToJev: true,
          jevFallbackCanPermitBuys: true,
          schedule: { ukTime: '00:00', usTime: '15:00', timeZone: 'Europe/London', windowMinutes: 60 },
        };

        const loop = createIbkrPaperLoop({
          dataDir,
          gateway: standIn.gateway,
          account: ACCOUNT,
          clientId: 3,
          protection: 'verified',
          clock,
          stocks,
          plannerConfig,
          jevScreener,
          anthropicApiKey: 'sk-ant-test',
          runPlanner: spyPlanner,
        });
        standIn.managedAccounts(ACCOUNT);
        loop.marketStore.putInstrument('AAPL', AAPL.conId, 'Apple Inc', new Date(clock.now()).toISOString());
        loop.marketStore.putRates([{ instrumentId: AAPL.conId, ask: sentinelPrice, bid: sentinelPrice - 0.1, lastExecution: sentinelPrice, date: null }], new Date(clock.now()).toISOString());
        loop.marketStore.putNews({ source: 'finnhub', externalId: `ext-${mode}-${trigger}`, headline: 'Apple announces update', summary: null, url: null, publisher: 'Reuters', publishedAt: new Date(clock.now() - 60_000).toISOString() }, 'AAPL', new Date(clock.now()).toISOString());

        await loop.service.tick();
        await new Promise(resolve => setTimeout(resolve, 10));

        const snapshot = {
          symbol: 'AAPL', market: 'US' as const, at: new Date(clock.now()).toISOString(), instrumentId: AAPL.conId,
          session: 'open' as const, indicators: null, buckets: null, news: [], filings: [],
        };
        const directPlan = await spyPlanner({
          config: plannerConfig,
          market: 'us',
          trigger,
          snapshots: [snapshot],
          now: () => new Date(clock.now()),
          venue: 'ibkr',
          apiKey: 'sk-ant-test',
        });
        assert.equal(directPlan.mode, 'jev-only');
        assert.deepEqual(modelPayloads, [], `expected 0 model payloads for mode=${mode}, trigger=${trigger}`);
        await loop.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  }

  // Exercise createIbkrPaperLoop with licensed Tiingo feedPolicy + feedPlanning while IBKR Gateway holds sentinel values:
  // service.ts runs the model planner on Tiingo data and ZERO IBKR sentinel prices reach outbound HTTP calls.
  const root = mkdtempSync(join(tmpdir(), 'ibkr-fv1-tiingo-'));
  const dataDir = join(root, 'data-ibkr');
  const tiingoStore = openTiingoStore(':memory:');
  const feedPlans = openPlannerStore(join(root, 'feed-plans.sqlite'));
  const originalFetch = globalThis.fetch;
  try {
    const clock = clockAt('2026-12-07T14:35:10.000Z');
    const tiingoPrice = 241.1;
    const atIso = '2026-12-07T14:35:00.000Z';
    const daily: { fromDate: string; open: number; high: number; low: number; close: number; volume: number }[] = [];
    for (let day = Date.parse('2026-12-04T00:00:00Z'); daily.length < 300; day -= 86_400_000) {
      const date = new Date(day).toISOString().slice(0, 10);
      if (tradingHours('US', date)) daily.push({ fromDate: `${date}T00:00:00.000Z`, open: 239, high: 242, low: 238, close: 240, volume: 5000 });
    }
    const bars: { fromDate: string; open: number; high: number; low: number; close: number; volume: number }[] = [];
    let sessions = 0;
    for (let day = Date.parse('2026-12-04T00:00:00Z'); sessions < 20; day -= 86_400_000) {
      const hours = tradingHours('US', new Date(day).toISOString().slice(0, 10));
      if (!hours) continue;
      sessions += 1;
      for (let minute = hours.open; minute < hours.close; minute += 5) {
        bars.push({ fromDate: new Date(day + (minute + 300) * 60_000).toISOString(), open: 240, high: 242, low: 239.5, close: tiingoPrice, volume: 500 });
      }
    }
    bars.push({ fromDate: '2026-12-07T14:30:00.000Z', open: 240, high: 242, low: 239.5, close: tiingoPrice, volume: 500 });
    tiingoStore.putBars({ symbol: 'AAPL', interval: 'daily', source: 'tiingo', askedAt: atIso, bars: daily }, atIso);
    tiingoStore.putBars({ symbol: 'AAPL', interval: '5min', source: 'tiingo', askedAt: atIso, bars }, atIso);
    tiingoStore.putPrice({ symbol: 'AAPL', source: 'tiingo', at: atIso, price: tiingoPrice }, atIso);
    tiingoStore.putNews('AAPL', [], atIso);

    const binding = verifyDeploymentBinding({ ...makeDeploymentBindingRecord('anthropic-api', 'personal', 'sk-ant-test', 'Fixture account proof'), generation: 'gen-1' }, 'sk-ant-test');
    const payloads: string[] = [];
    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const body = await req.text();
      payloads.push(body);
      const parsed = JSON.parse(body);
      const isFinal = !!parsed.output_config?.format?.schema?.properties?.stocks;
      const text = isFinal
        ? { marketView: 'Steady', noTradeReasons: [], stocks: { AAPL: { rating: 'Buy', conviction: 0.8, thesis: 'Strong momentum', entryCondition: 'breakout_above_prior_high', invalidation: 'none', positionSharePct: 5 } } }
        : { summary: 'ok', keyPoints: [] };
      return new Response(JSON.stringify({ id: 'msg-1', type: 'message', role: 'assistant', model: parsed.model, content: [{ type: 'text', text: JSON.stringify(text) }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 10 } }), { headers: { 'content-type': 'application/json' } });
    };

    const standIn = createGatewayStandIn({
      contracts: [AAPL],
      quotes: { [AAPL.conId]: { conId: AAPL.conId, ask: sentinelPrice, bid: sentinelPrice - 0.1, last: sentinelPrice, marketDataType: 1, tickType: 2, sourceTimeMs: null } },
      summary: [
        { tag: 'TotalCashValue', value: sentinelCash, currency: 'USD' },
        { tag: 'NetLiquidation', value: sentinelCash, currency: 'USD' },
      ],
      accountValues: STOCK_ACCOUNT_VALUES,
    });
    const plannerConfig = {
      ...loadPlannerConfig(),
      mode: 'claude-api' as const,
      fallbackToJev: false,
      schedule: { ukTime: '00:00', usTime: '14:30', timeZone: 'UTC', windowMinutes: 60 },
    };

    const loop = createIbkrPaperLoop({
      dataDir,
      gateway: standIn.gateway,
      account: ACCOUNT,
      clientId: 3,
      protection: 'verified',
      clock,
      stocks: [{ symbol: 'AAPL', market: 'US' }],
      plannerConfig,
      anthropicApiKey: 'sk-ant-test',
      feedPolicy: { source: 'tiingo', generation: 'gen-1' },
      feedPlanning: { store: tiingoStore, plans: feedPlans, binding },
    });
    standIn.managedAccounts(ACCOUNT);
    loop.marketStore.putInstrument('AAPL', AAPL.conId, 'Apple Inc', atIso);
    loop.marketStore.putRates([{ instrumentId: AAPL.conId, ask: sentinelPrice, bid: sentinelPrice - 0.1, lastExecution: sentinelPrice, date: null }], atIso);

    await loop.service.tick();
    await new Promise(resolve => setTimeout(resolve, 40));

    assert.ok(payloads.length > 0, 'expected licensed Tiingo path in service.ts to invoke model planner');
    assert.ok(payloads.every(p => !p.includes(String(sentinelPrice)) && !p.includes(sentinelCash)), 'IBKR sentinel leaked into licensed Tiingo payload');
    await loop.close();
  } finally {
    globalThis.fetch = originalFetch;
    feedPlans.close();
    tiingoStore.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// Rule 2:
// No IBKR buy order submitted through the risk engine and real IBKR paper adapter ever passes the
// configured per-stock, gross, max-positions, whole-share, minimum-order, limit-band, tick-alignment,
// stop-loss/take-profit ordering, daily-order-count, or buy-brake limits under either US dollar or
// UK pence/GBP conversion.
function makePrng(seedText: string) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seedText.length; i += 1) {
    h ^= seedText.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return () => {
    h ^= h << 13; h >>>= 0;
    h ^= h >>> 17; h >>>= 0;
    h ^= h << 5; h >>>= 0;
    return h / 4294967296;
  };
}

test('Formal rule 2 (property test, seed=agt-259-ibkr-caps-v1): no IBKR order sent via real paper broker passes the caps', async () => {
  const rand = makePrng('agt-259-ibkr-caps-v1');
  const riskConfig = loadRiskConfig();
  const cases = 200;
  const nowIso = '2026-12-04T15:00:00.000Z';
  const nowMs = Date.parse(nowIso);
  let approvedCount = 0;
  let refusedCount = 0;
  let dailyRefusedCount = 0;
  let brakeRefusedCount = 0;
  let bandRefusedCount = 0;
  let minRefusedCount = 0;

  for (let i = 0; i < cases; i += 1) {
    const riskStore = openRiskStore(':memory:');
    const journal = openJournal(':memory:', () => new Date(nowMs), { recoverOwnBook: true });
    const lots = openRecordedJournal(':memory:');
    const ledger = asLotLedger(lots);
    const engine = createRiskEngine({ config: riskConfig, store: riskStore, haltFile: join(tmpdir(), 'nonexistent-halt-file-ibkr'), now: () => new Date(nowMs) });

    const isUk = i % 2 === 1;
    const contract = isUk ? SHEL_L : AAPL;
    const increments = i % 4 === 0 ? [{ lowEdge: 0, increment: 0.05 }] : [{ lowEdge: 0, increment: 0.01 }];
    const step = increments[0].increment;
    const isOnTick = (price: number) => Math.abs(Math.round(price / step) * step - price) <= 1e-6;
    const equityCents = Math.floor((5_000 + rand() * 195_000) * 100);
    const heldCount = Math.floor(rand() * 10);
    const heldValueCents = heldCount === 0 ? 0 : Math.floor(rand() * equityCents * 0.55);
    const heldPositions = Array.from({ length: heldCount }, (_, idx) => ({
      positionId: idx + 1,
      instrument: ibkrKey(1000 + idx),
      symbol: `H${idx}`,
      valueCents: Math.floor(heldValueCents / heldCount),
    }));
    const actualHeldCents = heldPositions.reduce((sum, p) => sum + p.valueCents, 0);
    const cashCents = Math.max(0, equityCents - actualHeldCents);

    const rawAsk = isUk ? (50 + rand() * 3500) : (10 + rand() * 400);
    const ask = Number((Math.round(rawAsk / step) * step).toFixed(2));
    const bid = Number((ask * (0.995 - rand() * 0.01)).toFixed(2));
    const gbpUsd = 1.15 + rand() * 0.3;
    const usdPerQuoteUnit = isUk ? Number((gbpUsd / 100).toFixed(10)) : 1;
    const seedFullDay = rand() < 0.12;
    const seedStopExit = !seedFullDay && !isUk && rand() < 0.14;
    const maxUnits = (seedFullDay || seedStopExit) ? 500 : (rand() < 0.1 ? 0 : Math.floor(1 + rand() * 500));
    const minimumCents = (seedFullDay || seedStopExit) ? 0 : (rand() < 0.1 ? 25_000 : 0);
    const outOfBand = !seedFullDay && !seedStopExit && rand() < 0.1;
    const limitRate = outOfBand ? Number((ask * 1.15).toFixed(2)) : ask;

    if (seedFullDay) {
      for (let k = 0; k < riskConfig.maxOrdersPerDay; k += 1) {
        riskStore.logEvent(new Date(nowMs), { kind: 'approve', gate: 8, gateName: 'order-shape', limit: 'buy', symbol: 'PRIOR', beforeCents: 100, afterCents: 100, detail: '{}' });
      }
    }
    let clockMs = nowMs;
    const clock = { now: () => clockMs, sleep: async (ms: number) => { clockMs += ms; } };
    const standIn = createGatewayStandIn({
      contracts: [contract],
      increments,
      summary: [
        { tag: 'TotalCashValue', value: String((cashCents / 100).toFixed(2)), currency: 'USD' },
        { tag: 'NetLiquidation', value: String((equityCents / 100).toFixed(2)), currency: 'USD' },
      ],
      accountValues: STOCK_ACCOUNT_VALUES,
    });
    const paced = paceGateway(standIn.gateway, clock);
    const session = createPaperSession(ACCOUNT);
    paced.onManagedAccounts(a => session.onManagedAccounts(a));
    const broker = createPaperIbkrBroker({ gateway: paced, session, ledger, clientId: 3, baseCurrency: 'USD', protection: 'verified', clock });
    standIn.managedAccounts(ACCOUNT);

    let baselinePlaced = 0;
    if (seedStopExit) {
      const priorStop = Number((Math.max(step, Math.floor((ask * 0.98) / step) * step)).toFixed(2));
      const priorTarget = Number((Math.ceil((ask * 1.04) / step) * step).toFixed(2));
      const prior = await journal.submitOpen(broker, { symbol: 'AAPL', instrument: ibkrKey(AAPL.conId), units: 1, limitRate: ask, stopLossRate: priorStop, takeProfitRate: priorTarget });
      assert.equal(prior.state, 'accepted');
      const openOid = prior.orderId!;
      const stopOid = openOid + 1;
      const targetOid = openOid + 2;
      const exitIso = new Date(nowMs - 30 * 60_000).toISOString();
      standIn.state.statuses.push(
        { orderId: openOid, permId: 8100, status: 'Filled', filled: 1, remaining: 0, avgFillPrice: ask, clientId: 3, conId: AAPL.conId, account: ACCOUNT, action: 'BUY', lmtPrice: ask },
        { orderId: stopOid, permId: 8101, status: 'Submitted', filled: 0, remaining: 1, avgFillPrice: 0, clientId: 3, conId: AAPL.conId, account: ACCOUNT, action: 'SELL', auxPrice: priorStop },
        { orderId: targetOid, permId: 8102, status: 'Submitted', filled: 0, remaining: 1, avgFillPrice: 0, clientId: 3, conId: AAPL.conId, account: ACCOUNT, action: 'SELL', lmtPrice: priorTarget },
      );
      standIn.state.executions.push(
        { execId: `0000e0d5.seed${i}.01.01`, orderId: openOid, permId: 8100, clientId: 3, conId: AAPL.conId, account: ACCOUNT, side: 'BOT', shares: 1, price: ask, at: new Date(nowMs - 90 * 60_000).toISOString(), commission: 1, commissionCurrency: 'USD' },
      );
      await reconcileGateway(paced, session, ledger);
      await journal.reconcile(broker);
      standIn.state.statuses = [
        { orderId: openOid, permId: 8100, status: 'Filled', filled: 1, remaining: 0, avgFillPrice: ask, clientId: 3, conId: AAPL.conId, account: ACCOUNT, action: 'BUY', lmtPrice: ask },
        { orderId: stopOid, permId: 8101, status: 'Filled', filled: 1, remaining: 0, avgFillPrice: priorStop, clientId: 3, conId: AAPL.conId, account: ACCOUNT, action: 'SELL', auxPrice: priorStop },
        { orderId: targetOid, permId: 8102, status: 'Cancelled', filled: 0, remaining: 1, avgFillPrice: 0, clientId: 3, conId: AAPL.conId, account: ACCOUNT, action: 'SELL', lmtPrice: priorTarget },
      ];
      standIn.state.executions.push(
        { execId: `0000e0d5.seed${i}.02.01`, orderId: stopOid, permId: 8101, clientId: 3, conId: AAPL.conId, account: ACCOUNT, side: 'SLD', shares: 1, price: priorStop, at: exitIso, commission: 1, commissionCurrency: 'USD' },
      );
      await reconcileGateway(paced, session, ledger);
      await journal.reconcile(broker);
      const history = journal.tradeHistory(new Date(nowMs - 86_400_000).toISOString());
      assert.ok(history.closes.some(c => c.exit === 'stop-loss' && c.instrument === ibkrKey(AAPL.conId)));
      baselinePlaced = standIn.placed.length;
    }

    const market = isUk ? 'uk' as const : 'us' as const;
    const symbol = isUk ? 'SHEL.L' : 'AAPL';
    const rating = (seedFullDay || seedStopExit) ? 'Buy' : (rand() < 0.1 ? 'Hold' : 'Buy');
    const entryMatch = (seedFullDay || seedStopExit) ? 0.85 : (rand() < 0.1 ? 0.2 : 0.85);
    const instrument = ibkrKey(contract.conId);
    const notionalCents = Math.round(equityCents * 0.1);

    const decision = await engine.placeBuy(
      journal,
      broker,
      { side: 'buy', symbol, instrument, notionalCents, limitRate },
      {
        account: { at: nowIso, equityCents, cashCents, heldOrders: [], positions: heldPositions },
        stock: {
          symbol, instrument, exchangeOpen: true, currentlyTradable: true,
          quote: { instrument, ask, bid, at: new Date(nowMs - Math.floor(rand() * 5000)).toISOString() },
          usdPerQuoteUnit,
          eligibility: { instrument, fractionalUnits: false, maxUnits, minimumCents },
          chartCondition: true, entryMatch, invalidated: 0.1, chartScreenedAt: nowIso, news: [],
        },
        plan: { date: '2026-12-04', market, ratings: { [symbol]: rating } },
      },
    );

    if (!decision.verdict.approved) {
      refusedCount += 1;
      assert.equal(standIn.placed.length, baselinePlaced);
      if (seedFullDay) {
        assert.ok(decision.verdict.gate <= 8);
        if (decision.verdict.gate === 8) dailyRefusedCount += 1;
      }
      if (seedStopExit) {
        assert.ok(decision.verdict.gate <= 9);
        if (decision.verdict.gate === 9) brakeRefusedCount += 1;
      }
      if (outOfBand && decision.verdict.gate === 8) bandRefusedCount += 1;
      if (minimumCents > 0 && decision.verdict.gate === 8) minRefusedCount += 1;
    } else {
      assert.equal(seedFullDay, false, 'full day seed must refuse buy');
      assert.equal(seedStopExit, false, 'stop exit seed must refuse buy under churn brake');
      approvedCount += 1;
      assert.equal(standIn.placed.length, baselinePlaced + 1);
      const sent = standIn.placed[baselinePlaced].orders;
      assert.deepEqual(sent.map(o => [o.action, o.orderType, o.tif, o.transmit]), [
        ['BUY', 'LMT', 'IOC', false],
        ['SELL', 'STP', 'GTC', false],
        ['SELL', 'LMT', 'GTC', true],
      ]);
      const units = sent[0].totalQuantity;
      const orderLimit = sent[0].lmtPrice!;
      const stopPrice = sent[1].auxPrice!;
      const targetPrice = sent[2].lmtPrice!;
      assert.equal(Number.isSafeInteger(units) && units >= 1 && units <= maxUnits, true);
      assert.ok(stopPrice > 0 && stopPrice < orderLimit && orderLimit < targetPrice);
      assert.ok(isOnTick(orderLimit), `limit ${orderLimit} is not aligned to tick ${step}`);
      assert.ok(isOnTick(stopPrice), `stop ${stopPrice} is not aligned to tick ${step}`);
      assert.ok(isOnTick(targetPrice), `target ${targetPrice} is not aligned to tick ${step}`);
      const microUsdPerUnit = BigInt(Math.round(usdPerQuoteUnit * 1e6));
      const microLimit = BigInt(Math.round(orderLimit * 1e6));
      const orderCentsExact = (BigInt(units) * microLimit * microUsdPerUnit) / 10_000_000_000n;
      const equityBig = BigInt(equityCents);
      const maxStockCents = (equityBig * BigInt(Math.round(riskConfig.perStockPct * 100))) / 10_000n;
      const maxGrossCents = (equityBig * BigInt(Math.round(riskConfig.grossPct * 100))) / 10_000n;
      assert.ok(orderCentsExact <= maxStockCents + 1n, `order ${orderCentsExact} exceeds 5% stock cap ${maxStockCents}`);
      assert.ok(BigInt(actualHeldCents) + orderCentsExact <= maxGrossCents + 1n, 'exceeds gross cap');
      assert.ok(orderCentsExact >= BigInt(minimumCents) - 1n, 'below venue minimum');
      assert.ok(orderLimit <= ask * (1 + riskConfig.limitBandPct / 100) + 1e-6);
      assert.ok(heldCount < riskConfig.maxPositions);
      assert.equal(rating, 'Buy');
      assert.ok(entryMatch >= riskConfig.entryMatchMin);
    }
    lots.close();
    journal.close();
    riskStore.close();
  }
  assert.ok(approvedCount >= 35, `expected >= 35 approved orders across property cases, got ${approvedCount}`);
  assert.ok(refusedCount >= 40, `expected >= 40 refused orders across property cases, got ${refusedCount}`);
  assert.ok(dailyRefusedCount >= 5, `expected >= 5 daily-count refusals at gate 8, got ${dailyRefusedCount}`);
  assert.ok(brakeRefusedCount >= 5, `expected >= 5 stop-exit churn-brake refusals at gate 9, got ${brakeRefusedCount}`);
  assert.ok(bandRefusedCount >= 1, `expected >= 1 limit-band refusals, got ${bandRefusedCount}`);
  assert.ok(minRefusedCount >= 1, `expected >= 1 minimum-order refusals, got ${minRefusedCount}`);
});

// Rule 3:
// An order whose outcome at IB Gateway is unknown is never resent to Gateway across any sequence of
// up to three recovery or retry operations (reconcile, tick, restart, buyAgain, closeLot, deliverConfirm).
test('Formal rule 3 (bounded sequence check, depth <= 3): an order of unknown outcome is never resent even on retry buys or closes', async () => {
  const OPS = ['reconcile', 'tick', 'restart', 'buyAgain', 'closeLot', 'deliverConfirm'] as const;
  type Op = typeof OPS[number];
  const sequences: Op[][] = [];
  const collect = (prefix: Op[]) => {
    if (prefix.length > 0) sequences.push(prefix);
    if (prefix.length === 3) return;
    for (const op of OPS) collect([...prefix, op]);
  };
  collect([]);

  for (const seq of sequences) {
    const root = mkdtempSync(join(tmpdir(), 'ibkr-fv3-'));
    const dataDir = join(root, 'data-ibkr');
    try {
      const clock = clockAt('2026-12-04T15:00:00.000Z');
      let failClose = false;
      const standIn = createGatewayStandIn({
        contracts: [AAPL],
        quotes: { [AAPL.conId]: { conId: AAPL.conId, ask: 238.5, bid: 238.48, last: 238.49, marketDataType: 1, tickType: 2, sourceTimeMs: null } },
        summary: [
          { tag: 'TotalCashValue', value: '50000', currency: 'USD' },
          { tag: 'NetLiquidation', value: '50000', currency: 'USD' },
        ],
        accountValues: STOCK_ACCOUNT_VALUES,
        placeFails: new Error('gateway socket reset mid-place'),
      });
      let placeAttempts = 0;
      let closeAttempts = 0;
      const origPlace = standIn.gateway.place;
      standIn.gateway.place = async (contract, orders, expect) => {
        if (orders[0].orderType === 'MKT') {
          closeAttempts += 1;
          if (failClose) throw new Error('gateway reset on close');
        } else {
          placeAttempts += 1;
        }
        return origPlace(contract, orders, expect);
      };

      const stocks: WatchedStock[] = [{ symbol: 'AAPL', market: 'US' }];
      const plannerConfig = { ...loadPlannerConfig(), mode: 'jev-only' as const, fallbackToJev: true, jevFallbackCanPermitBuys: true };
      const openLoop = () => {
        const l = createIbkrPaperLoop({
          dataDir,
          gateway: standIn.gateway,
          account: ACCOUNT,
          clientId: 3,
          protection: 'verified',
          clock,
          stocks,
          plannerConfig,
        });
        standIn.managedAccounts(ACCOUNT);
        return l;
      };

      let loop = openLoop();
      const res = await loop.journal.submitOpen(loop.broker, { symbol: 'AAPL', instrument: ibkrKey(AAPL.conId), units: 4, limitRate: 238.5, stopLossRate: 233.74, takeProfitRate: 248.05 });
      assert.equal(res.state, 'unknown');
      assert.equal(placeAttempts, 1);

      let confirmed = false;
      let settled = false;
      let closeSubmitted = false;
      for (const op of seq) {
        if (op === 'reconcile') {
          await loop.service.reconcile();
          if (confirmed) settled = true;
        } else if (op === 'tick') {
          clock.advance(20_000);
          await loop.service.tick();
        } else if (op === 'restart') {
          await loop.close();
          loop = openLoop();
        } else if (op === 'buyAgain') {
          // Attempt another buy on the same instrument through both journal and risk engine: both refuse while unknown or filled.
          if (!settled) {
            await assert.rejects(
              () => loop.journal.submitOpen(loop.broker, { symbol: 'AAPL', instrument: ibkrKey(AAPL.conId), units: 4, limitRate: 238.5, stopLossRate: 233.74, takeProfitRate: 248.05 }),
              /already covers/,
            );
          }
          const secondBuy = await loop.service.riskEngine.placeBuy(
            loop.journal,
            loop.broker,
            { side: 'buy', symbol: 'AAPL', instrument: ibkrKey(AAPL.conId), notionalCents: 100_000, limitRate: 238.5 },
            {
              account: { at: new Date(clock.now()).toISOString(), equityCents: 5_000_000, cashCents: 5_000_000, heldOrders: [], positions: [] },
              stock: {
                symbol: 'AAPL', instrument: ibkrKey(AAPL.conId), exchangeOpen: true, currentlyTradable: true,
                quote: { instrument: ibkrKey(AAPL.conId), ask: 238.5, bid: 238.48, at: new Date(clock.now()).toISOString() },
                usdPerQuoteUnit: 1, eligibility: { instrument: ibkrKey(AAPL.conId), minimumCents: 0, maxUnits: MAX_UNITS_PER_ORDER, fractionalUnits: false },
                chartCondition: true, entryMatch: 0.9, invalidated: 0.05, chartScreenedAt: new Date(clock.now()).toISOString(), news: [],
              },
              plan: { date: '2026-12-04', market: 'us', ratings: { AAPL: 'Buy' } },
            },
          );
          assert.equal(secondBuy.verdict.approved, false);
        } else if (op === 'closeLot') {
          if (!closeSubmitted) {
            failClose = true;
            const c = await loop.journal.submitClose(loop.broker, 100, ibkrKey(AAPL.conId), 'AAPL');
            if (c.state === 'unknown') {
              closeSubmitted = true;
              assert.equal(closeAttempts, 1);
            } else {
              assert.equal(c.state, 'refused');
              assert.equal(closeAttempts, 0);
            }
          } else {
            await assert.rejects(
              () => loop.journal.submitClose(loop.broker, 100, ibkrKey(AAPL.conId), 'AAPL'),
              /already covers/,
            );
            assert.equal(closeAttempts, 1);
          }
        } else if (op === 'deliverConfirm' && !confirmed) {
          confirmed = true;
          standIn.state.statuses.push(
            { orderId: 100, permId: 7100, status: 'Filled', filled: 4, remaining: 0, avgFillPrice: 238.5, clientId: 3, conId: AAPL.conId, account: ACCOUNT, action: 'BUY', lmtPrice: 238.5 },
            { orderId: 101, permId: 7101, status: 'Submitted', filled: 0, remaining: 4, avgFillPrice: 0, clientId: 3, conId: AAPL.conId, account: ACCOUNT, action: 'SELL', auxPrice: 233.74 },
            { orderId: 102, permId: 7102, status: 'Submitted', filled: 0, remaining: 4, avgFillPrice: 0, clientId: 3, conId: AAPL.conId, account: ACCOUNT, action: 'SELL', lmtPrice: 248.05 },
          );
          standIn.state.executions.push({
            execId: '0000e0d5.65a100.01.01', orderId: 100, permId: 7100, clientId: 3, conId: AAPL.conId, account: ACCOUNT,
            side: 'BOT', shares: 4, price: 238.5, at: new Date(clock.now()).toISOString(), commission: 1.25, commissionCurrency: 'USD',
          });
        }
        assert.equal(placeAttempts, 1, `resent open after ${op} in sequence [${seq.join(', ')}]`);
      }
      await loop.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  // Depth-3 exploration directly from an unknown close over reconcile, tick, restart, closeLot, deliverConfirm.
  const CLOSE_OPS = ['reconcile', 'tick', 'restart', 'closeLot', 'deliverConfirm'] as const;
  type CloseOp = typeof CLOSE_OPS[number];
  const closeSeqs: CloseOp[][] = [];
  const collectClose = (prefix: CloseOp[]) => {
    if (prefix.length > 0) closeSeqs.push(prefix);
    if (prefix.length === 3) return;
    for (const op of CLOSE_OPS) collectClose([...prefix, op]);
  };
  collectClose([]);

  for (const seq of closeSeqs) {
    const closeDir = mkdtempSync(join(tmpdir(), 'ibkr-fv3-close-'));
    try {
      const clock = clockAt('2026-12-04T15:00:00.000Z');
      const lotStandIn = createGatewayStandIn({
        contracts: [AAPL],
        summary: [{ tag: 'TotalCashValue', value: '50000', currency: 'USD' }, { tag: 'NetLiquidation', value: '50000', currency: 'USD' }],
        accountValues: STOCK_ACCOUNT_VALUES,
      });
      const stocks: WatchedStock[] = [{ symbol: 'AAPL', market: 'US' }];
      const plannerConfig = { ...loadPlannerConfig(), mode: 'jev-only' as const, fallbackToJev: true, jevFallbackCanPermitBuys: true };
      const openCloseLoop = () => {
        const l = createIbkrPaperLoop({
          dataDir: closeDir,
          gateway: lotStandIn.gateway,
          account: ACCOUNT,
          clientId: 3,
          protection: 'verified',
          clock,
          stocks,
          plannerConfig,
        });
        lotStandIn.managedAccounts(ACCOUNT);
        return l;
      };
      let closeLoop = openCloseLoop();
      const opened = await closeLoop.journal.submitOpen(closeLoop.broker, { symbol: 'AAPL', instrument: ibkrKey(AAPL.conId), units: 4, limitRate: 238.5, stopLossRate: 233.74, takeProfitRate: 248.05 });
      lotStandIn.state.statuses.push(
        { orderId: opened.orderId!, permId: 7100, status: 'Filled', filled: 4, remaining: 0, avgFillPrice: 238.5, clientId: 3, conId: AAPL.conId, account: ACCOUNT, action: 'BUY', lmtPrice: 238.5 },
        { orderId: opened.orderId! + 1, permId: 7101, status: 'Submitted', filled: 0, remaining: 4, avgFillPrice: 0, clientId: 3, conId: AAPL.conId, account: ACCOUNT, action: 'SELL', auxPrice: 233.74 },
        { orderId: opened.orderId! + 2, permId: 7102, status: 'Submitted', filled: 0, remaining: 4, avgFillPrice: 0, clientId: 3, conId: AAPL.conId, account: ACCOUNT, action: 'SELL', lmtPrice: 248.05 },
      );
      lotStandIn.state.executions.push({
        execId: '0000e0d5.65a100.01.01', orderId: opened.orderId!, permId: 7100, clientId: 3, conId: AAPL.conId, account: ACCOUNT,
        side: 'BOT', shares: 4, price: 238.5, at: new Date(clock.now()).toISOString(), commission: 1.25, commissionCurrency: 'USD',
      });
      await closeLoop.service.reconcile();
      const origPlaceClose = lotStandIn.gateway.place;
      let closeDispatches = 0;
      lotStandIn.gateway.place = async (contract, orders, expect) => {
        closeDispatches += 1;
        if (orders[0].orderType === 'MKT') throw new Error('gateway reset on close');
        return origPlaceClose(contract, orders, expect);
      };
      const closeRes = await closeLoop.journal.submitClose(closeLoop.broker, opened.orderId!, ibkrKey(AAPL.conId), 'AAPL');
      assert.equal(closeRes.state, 'unknown');
      assert.equal(closeDispatches, 1);

      let closeConfirmed = false;
      let closeSettled = false;
      for (const op of seq) {
        if (op === 'reconcile') {
          await closeLoop.service.reconcile();
          if (closeConfirmed) closeSettled = true;
        } else if (op === 'tick') {
          clock.advance(20_000);
          await closeLoop.service.tick();
        } else if (op === 'restart') {
          await closeLoop.close();
          closeLoop = openCloseLoop();
        } else if (op === 'closeLot') {
          if (!closeSettled) {
            await assert.rejects(() => closeLoop.journal.submitClose(closeLoop.broker, opened.orderId!, ibkrKey(AAPL.conId), 'AAPL'), /already covers/);
          } else {
            // The lost close kept its order number, so the lookup settled it; a further close is a recorded refusal, never a resend.
            const again = await closeLoop.journal.submitClose(closeLoop.broker, opened.orderId!, ibkrKey(AAPL.conId), 'AAPL');
            assert.deepEqual([again.state, again.detail], ['refused', 'The lot has nothing left to sell']);
          }
        } else if (op === 'deliverConfirm' && !closeConfirmed) {
          closeConfirmed = true;
          lotStandIn.state.statuses.push({
            orderId: closeRes.orderId!, permId: 7109, status: 'Filled', filled: 4, remaining: 0, avgFillPrice: 239, clientId: 3, conId: AAPL.conId, account: ACCOUNT, action: 'SELL',
          });
          lotStandIn.state.executions.push({
            execId: '0000e0d5.65a109.01.01', orderId: closeRes.orderId!, permId: 7109, clientId: 3, conId: AAPL.conId, account: ACCOUNT,
            side: 'SLD', shares: 4, price: 239, at: new Date(clock.now()).toISOString(), commission: 1.25, commissionCurrency: 'USD',
          });
        }
        assert.equal(closeDispatches, 1, `resent close after ${op} in close sequence [${seq.join(', ')}]`);
      }
      await closeLoop.close();
    } finally {
      rmSync(closeDir, { recursive: true, force: true });
    }
  }
});
