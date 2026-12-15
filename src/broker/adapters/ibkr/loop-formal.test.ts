// Formal verification checks for AGT-259 Part 2 (ibkr-loop-adapter).
// Each rule is stated in plain English from VISION.md and AGT-257 and checked against the real modules.

import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrokerAdapter, OpenOrder } from '../../adapter.ts';
import type { JevScreener } from '../../../jev/client.ts';
import type { WatchedStock } from '../../../watchlist.ts';
import { createGatewayStandIn } from './gateway-stand-in.ts';
import type { IbContract } from './gateway.ts';
import { ibkrKey } from './venue.ts';

// Register stand-in cleared deployment entries in this test process only so the licensed Tiingo
// path of runSessionPlan can be exercised end-to-end without editing repo clearance config.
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
  { TIINGO_PRODUCTS },
  { tradingHours },
  { makeDeploymentBindingRecord, verifyDeploymentBinding },
  { openTiingoStore },
  { buildFeedSnapshot },
  { runSessionPlan },
  { loadPlannerConfig },
  { openPlannerStore },
  { createRiskEngine },
  { loadRiskConfig },
  { createSpendCap },
  { openRiskStore },
  { openJournal },
  { createIbkrPaperLoop },
] = await Promise.all([
  import('../../../market/clearance.ts'),
  import('../../../market/calendar.ts'),
  import('../../../market/deployment-binding.ts'),
  import('../../../market/tiingo-store.ts'),
  import('../../../market/feed-snapshot.ts'),
  import('../../../planner/agents.ts'),
  import('../../../planner/config.ts'),
  import('../../../planner/store.ts'),
  import('../../../risk/engine.ts'),
  import('../../../risk/config.ts'),
  import('../../../risk/spend.ts'),
  import('../../../risk/store.ts'),
  import('../../../orders/journal.ts'),
  import('./paper-loop.ts'),
]);
hook.deregister();

const ACCOUNT = 'DU1234567';
const AAPL: IbContract = { conId: 265598, symbol: 'AAPL', currency: 'USD', exchange: 'SMART', primaryExch: 'NASDAQ', longName: 'Apple Inc', secType: 'STK' };

function clockAt(iso = '2026-12-04T15:00:00.000Z') {
  let nowMs = Date.parse(iso);
  return { now: () => nowMs, sleep: async (ms: number) => { nowMs += ms; }, advance: (ms: number) => { nowMs += ms; } };
}

// Rule 1:
// When running the trading loop on IBKR without a licensed Tiingo feed, zero IBKR market quote, bar,
// account figure, position, or plan summary derived from IBKR data reaches any model request across
// planner modes, triggers, and Jev screener entry points.
test('Formal rule 1 (bounded check): no IBKR value reaches any model request without a licensed feed', async () => {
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
            { tag: 'TradingType-S', value: 'STKNOPT', currency: 'USD' },
          ],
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

  // Licensed Tiingo path sends only Tiingo feed snapshots and never the IBKR sentinel price.
  const tiingoStore = openTiingoStore(':memory:');
  const plans = openPlannerStore(':memory:');
  const feedRiskStore = openRiskStore(':memory:');
  try {
    const binding = verifyDeploymentBinding({ ...makeDeploymentBindingRecord('anthropic-api', 'personal', 'sk-ant-test', 'Fixture account proof'), generation: 'gen-1' }, 'sk-ant-test');
    const tiingoPrice = 241.1;
    const atIso = '2026-12-07T14:35:00.000Z';
    const now = new Date('2026-12-07T14:35:10.000Z');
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
    const snap = buildFeedSnapshot(tiingoStore, 'AAPL', now, new Date(atIso));
    assert.equal(snap.planningReady, true);
    const payloads: string[] = [];
    const licensedCfg = { ...loadPlannerConfig(), mode: 'claude-api' as const, fallbackToJev: false };
    const spendCap = createSpendCap({ config: loadRiskConfig(), store: feedRiskStore, now: () => now });
    const originalFetch = globalThis.fetch;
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
    try {
      const plan = await runSessionPlan({
        config: licensedCfg,
        store: plans,
        market: 'us',
        trigger: 'scheduled',
        snapshots: [],
        apiKey: 'sk-ant-test',
        spendCap,
        now: () => now,
        venue: 'ibkr',
        licensedFeed: { binding, generation: 'gen-1', datasets: Object.keys(TIINGO_PRODUCTS) as ('five-minute-bars' | 'daily-bars' | 'latest-price' | 'company-news')[], snapshots: [snap] },
      });
      assert.ok(plan.stocks.AAPL);
      assert.ok(payloads.length > 0 && payloads.every(p => !p.includes(String(sentinelPrice)) && !p.includes(sentinelCash)));
    } finally {
      globalThis.fetch = originalFetch;
    }
  } finally {
    feedRiskStore.close();
    plans.close();
    tiingoStore.close();
  }
});

// Rule 2:
// No IBKR buy order submitted through the risk engine ever exceeds the configured per-stock, gross,
// max-positions, whole-share, minimum-order, limit-band, stop-loss, take-profit, daily-order-count,
// or buy-brake limits under either US dollar or UK pence/GBP conversion.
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

test('Formal rule 2 (property test, seed=agt-259-ibkr-caps-v1): no IBKR order passes the caps', async () => {
  const rand = makePrng('agt-259-ibkr-caps-v1');
  const riskConfig = loadRiskConfig();
  const cases = 200;
  const nowIso = '2026-12-04T15:00:00.000Z';
  const nowMs = Date.parse(nowIso);
  let approvedCount = 0;

  for (let i = 0; i < cases; i += 1) {
    const riskStore = openRiskStore(':memory:');
    const journal = openJournal(':memory:', () => new Date(nowMs));
    const engine = createRiskEngine({ config: riskConfig, store: riskStore, haltFile: join(tmpdir(), 'nonexistent-halt-file-ibkr'), now: () => new Date(nowMs) });

    const isUk = i % 2 === 1;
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
    const ask = isUk ? Number((50 + rand() * 4000).toFixed(2)) : Number((5 + rand() * 500).toFixed(2));
    const bid = Number((ask * (0.995 - rand() * 0.01)).toFixed(2));
    const gbpUsd = 1.15 + rand() * 0.3;
    const usdPerQuoteUnit = isUk ? Number((gbpUsd / 100).toFixed(10)) : 1;
    const maxUnits = rand() < 0.15 ? 0 : Math.floor(1 + rand() * 500);

    const sentOrders: OpenOrder[] = [];
    const broker: Pick<BrokerAdapter, 'open'> = {
      async open(order: OpenOrder) {
        sentOrders.push(order);
        return { orderId: 100 };
      },
    };
    const market = isUk ? 'uk' as const : 'us' as const;
    const symbol = isUk ? 'SHEL.L' : 'AAPL';
    const rating = rand() < 0.1 ? 'Hold' : 'Buy';
    const entryMatch = rand() < 0.1 ? 0.2 : 0.85;
    const instrument = ibkrKey(265598);
    const limitRate = ask;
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
          eligibility: { instrument, fractionalUnits: false, maxUnits, minimumCents: 0 },
          chartCondition: true, entryMatch, invalidated: 0.1, chartScreenedAt: nowIso, news: [],
        },
        plan: { date: '2026-12-04', market, ratings: { [symbol]: rating } },
      },
    );

    if (!decision.verdict.approved) assert.equal(sentOrders.length, 0);
    if (decision.verdict.approved) {
      approvedCount += 1;
      assert.equal(sentOrders.length, 1);
      const order = sentOrders[0];
      assert.equal(Number.isSafeInteger(order.units) && order.units >= 1, true, 'whole shares >= 1');
      assert.ok(order.units <= maxUnits, 'within maxUnits');
      assert.ok(order.stopLossRate > 0 && order.stopLossRate < order.limitRate && order.limitRate < order.takeProfitRate);
      const microUsdPerUnit = BigInt(Math.round(usdPerQuoteUnit * 1e6));
      const microLimit = BigInt(Math.round(order.limitRate * 1e6));
      const orderCentsExact = (BigInt(order.units) * microLimit * microUsdPerUnit) / 10_000_000_000n;
      const equityBig = BigInt(equityCents);
      const maxStockCents = (equityBig * BigInt(Math.round(riskConfig.perStockPct * 100))) / 10_000n;
      const maxGrossCents = (equityBig * BigInt(Math.round(riskConfig.grossPct * 100))) / 10_000n;
      assert.ok(orderCentsExact <= maxStockCents + 1n, `order ${orderCentsExact} exceeds 5% stock cap ${maxStockCents}`);
      assert.ok(BigInt(actualHeldCents) + orderCentsExact <= maxGrossCents + 1n, 'exceeds gross cap');
      assert.ok(heldCount < riskConfig.maxPositions);
      assert.equal(rating, 'Buy');
      assert.ok(entryMatch >= riskConfig.entryMatchMin);
    }
    journal.close();
    riskStore.close();
  }
  assert.ok(approvedCount >= 50, `expected >= 50 approved orders across property cases, got ${approvedCount}`);
});

// Rule 3:
// An order whose outcome at IB Gateway is unknown is never resent to Gateway across any sequence of
// up to three recovery operations (reconcile, tick, restart, deliverConfirm).
test('Formal rule 3 (bounded sequence check, depth <= 3): an order of unknown outcome is never resent', async () => {
  const OPS = ['reconcile', 'tick', 'restart', 'deliverConfirm'] as const;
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
      const standIn = createGatewayStandIn({
        contracts: [AAPL],
        quotes: { [AAPL.conId]: { conId: AAPL.conId, ask: 238.5, bid: 238.48, last: 238.49, marketDataType: 1, tickType: 2, sourceTimeMs: null } },
        summary: [
          { tag: 'TotalCashValue', value: '50000', currency: 'USD' },
          { tag: 'NetLiquidation', value: '50000', currency: 'USD' },
          { tag: 'TradingType-S', value: 'STKNOPT', currency: 'USD' },
        ],
        placeFails: new Error('gateway socket reset mid-place'),
      });
      let placeAttempts = 0;
      const origPlace = standIn.gateway.place;
      standIn.gateway.place = async (contract, orders, expect) => {
        placeAttempts += 1;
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
      for (const op of seq) {
        if (op === 'reconcile') {
          await loop.service.reconcile();
        } else if (op === 'tick') {
          clock.advance(20_000);
          await loop.service.tick();
        } else if (op === 'restart') {
          await loop.close();
          loop = openLoop();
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
        assert.equal(placeAttempts, 1, `resent after ${op} in sequence [${seq.join(', ')}]`);
      }

      await loop.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});
