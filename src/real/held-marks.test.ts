// VISION.md: stale inputs must stop new buys, not exits. A fresh AAPL breakout beside an own
// Vodafone position exercises both the dollar valuation and the last guard on an eToro Real buy.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { createEtoroBroker } from '../broker/adapters/etoro/broker.ts';
import { createTransport } from '../broker/adapters/etoro/transport.ts';
import { etoroKey } from '../broker/adapters/etoro/venue.ts';
import { scriptedRequest } from '../broker/test-request.ts';
import { openJevStore } from '../jev/store.ts';
import { chartQuestion } from '../loop/service.ts';
import { QUOTE_CLOCK_SLACK_MS } from '../market/store.ts';
import { openPlannerStore } from '../planner/store.ts';
import { seedScheduledPlan } from '../planner/test-plans.ts';
import { DEFAULT_REAL_CONFIG_PATH, loadRealRiskConfig } from './config.ts';
import { CREDENTIALS, scratch } from './test-formal.ts';
import { VOD, journalOwned, openRealService, realStub } from './test-service.ts';

const NOW = Date.parse('2026-12-07T15:00:00Z');
const OWN = { positionId: 3_384_520_391, instrument: VOD };
const riskConfig = { ...loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH).risk, quoteMaxAgeSeconds: 20 };
const limit = riskConfig.quoteMaxAgeSeconds * 1000;
const iso = (ms: number) => new Date(ms).toISOString();

async function book(t: Parameters<typeof scratch>[0], source: 'stored' | 'direct') {
  const { dir, keep } = scratch(t, 'agent-trader-held-marks-');
  const state = { nowMs: NOW, positions: [OWN, { positionId: OWN.positionId + 1, instrument: etoroKey(1002) }],
    units: 50, touched: [] as number[], cancelled: [], price: 68.2, stockAt: iso(NOW) as string | null, fxAt: iso(NOW),
    resolveSymbol: true, checkMs: 0, waitMs: 0 };
  const plannerStore = keep(openPlannerStore(join(dir, 'plans.sqlite')));
  const jevStore = keep(openJevStore(join(dir, 'screens.sqlite')));
  const day = iso(NOW).slice(0, 10);
  seedScheduledPlan(plannerStore, 'uk', day);
  seedScheduledPlan(plannerStore, 'us', day);
  const plan = plannerStore.latestPlan(day, 'us')!;
  plan.stocks.AAPL = { symbol: 'AAPL', rating: 'Buy', conviction: 1, thesis: 'Breakout', entryCondition: 'breakout_above_prior_high', invalidation: 'Below 200', positionSharePct: 15 };
  plan.ratings.AAPL = 'Buy';
  plannerStore.savePlan(plan);
  jevStore.recordChartScreen({ symbol: 'AAPL', question: chartQuestion(plan.stocks.AAPL), at: new Date(NOW),
    result: { entryMatch: 0.9, invalidated: 0.05, model: 'jev-fixture', inputTokens: 80, outputTokens: 5, costMicros: 3 } });

  const { request, sent } = scriptedRequest(() => ({ status: 200, body: JSON.stringify({ orderId: 13_995_000 }) }));
  const etoro = createEtoroBroker({ environment: 'real', send: createTransport({ request, environment: 'real', realOrdersArmed: true }),
    vault: { read: async () => CREDENTIALS, write: async () => { state.nowMs += state.waitMs; return CREDENTIALS; } } });
  const stub = realStub(state);
  const stocks = [{ symbol: 'AAPL', market: 'US', cik: 320193 } as const];
  const { build, journal, riskStore } = openRealService(dir, keep, state, {
    riskConfig, plannerStore, jevStore, readGbpUsdRate: undefined,
    approvedStrategies: () => { state.nowMs += state.checkMs; return { strategies: [], problem: null }; },
    // An unwatched holding has no poller row and needs the direct rates reply.
    stocks: source === 'stored' ? [...stocks, { symbol: 'VOD.L', market: 'UK' }] : stocks,
    broker: { ...stub, open: etoro.open,
      async search(symbol) {
        if (symbol === 'VOD.L') return stub.search(symbol);
        const fx = symbol === 'GBPUSD';
        return [{ instrumentId: fx ? 1 : 1001, symbol, displayName: fx ? 'GBP/USD' : 'Apple', exchangeId: 4, isCurrentlyTradable: true, currentRate: fx ? 1.27 : 205 }];
      },
      async eligibility(symbols) { return (await stub.eligibility(symbols)).map(row => row.symbol === 'AAPL' ? { ...row, instrument: etoroKey(1001) } : row); },
      async instruments(ids) { return state.resolveSymbol ? stub.instruments(ids) : []; },
      async rates(ids) {
        return ids.map(instrumentId => instrumentId === 1 ? { instrumentId, ask: 1.271, bid: 1.269, lastExecution: null, date: state.fxAt }
          : instrumentId === 7078 ? { instrumentId, ask: state.price + 0.1, bid: state.price - 0.1, lastExecution: state.price, date: state.stockAt }
          : { instrumentId, ask: 205, bid: 204.9, lastExecution: 205, date: iso(state.nowMs) });
      },
      async candles(id, interval) {
        return { rejected: 0, bars: id === 1001 && interval === 'OneDay' ? [
          { fromDate: '2026-12-04T00:00:00Z', open: 198, high: 202, low: 197, close: 200, volume: 100_000 },
        ] : [] };
      },
      async quoteCosts() { return { charges: [{ kind: 'marketSpread', amount: 0.06, currency: 'USD' }] }; },
    },
  });
  await journalOwned(journal, [OWN], state.units);
  const service = build();
  const tick = async () => { await service.tick(); return service.getState(); };
  const approve = () => {
    const [item] = service.getState().real!.approvals;
    assert.deepEqual(service.decideApproval(item.id, item.token!, true), { ok: true });
  };
  return { state, service, tick, approve, riskStore, sent };
}

const times = [
  [iso(NOW), true], [iso(NOW - limit + 1), true], [iso(NOW - limit), false], [iso(NOW - limit - 1), false],
  [null, false], ['', false], [iso(NOW + 1), true],
  [iso(NOW + QUOTE_CLOCK_SLACK_MS), true], [iso(NOW + QUOTE_CLOCK_SLACK_MS + 1), false],
] as const;
test('Bounded: only current eToro Real marks permit a new buy, for both price sources and either FX age', async t => {
  for (const source of ['stored', 'direct'] as const) for (const [stockAt, stockFresh] of times) for (const fxFresh of [true, false]) {
    const { state, tick, riskStore } = await book(t, source);
    state.stockAt = stockAt;
    if (!fxFresh) state.fxAt = iso(NOW - limit);
    const result = await tick();
    const fresh = stockFresh && fxFresh;
    const label = `${source}, stock ${stockAt}, GBP/USD ${state.fxAt}`;
    assert.equal(riskStore.lossState().lastCents, fresh ? 25_000 : null, label);
    assert.deepEqual(result.real!.approvals.map(a => a.symbol), fresh ? ['AAPL'] : [], label);
    if (!fresh) assert.match(result.status.lastError ?? '', /Incomplete position valuation.*VOD.L/, label);
  }
});

test('The market store clock allowance starts at receipt, without extra life for a held price or conversion', async t => {
  for (const expired of ['stockAt', 'fxAt'] as const) {
    const { state, tick, riskStore } = await book(t, 'stored');
    state.stockAt = state.fxAt = iso(NOW + QUOTE_CLOCK_SLACK_MS);
    assert.deepEqual((await tick()).real!.approvals.map(a => a.symbol), ['AAPL']);
    state.nowMs += limit;
    state.stockAt = state.fxAt = iso(state.nowMs);
    state[expired] = iso(state.nowMs + QUOTE_CLOCK_SLACK_MS + 1);
    assert.match((await tick()).status.lastError ?? '', /Incomplete position valuation/, expired);
    assert.equal(riskStore.lossState().lastAt, iso(NOW), expired);
  }
});

test('An approved buy waits out a stale holding and uses the next complete valuation', async t => {
  const { state, tick, approve, sent, riskStore } = await book(t, 'stored');
  const first = await tick();
  approve();
  state.nowMs += 30_000;
  state.fxAt = iso(state.nowMs);
  state.price = 20;
  const stale = await tick();
  assert.deepEqual(stale.account, first.account);
  assert.equal(riskStore.lossState().lastAt, iso(NOW));
  assert.equal(sent.length, 0);
  state.nowMs += 30_000;
  state.stockAt = state.fxAt = iso(state.nowMs);
  state.price = 68;
  const renewed = await tick();
  assert.equal(renewed.account.equityCents, 25_000 + 4_318 - 4_331);
  assert.deepEqual(sent.map(entry => JSON.parse(entry.body).instrumentId), [1001]);
});

test('A watched holding can be revalued on approval before its next 30-second poll', async t => {
  const { state, tick, approve, sent } = await book(t, 'stored');
  state.stockAt = iso(NOW - limit + 1);
  await tick();
  approve();
  state.nowMs += 1;
  state.stockAt = iso(state.nowMs);
  state.price = 68;
  assert.equal((await tick()).account.equityCents, 25_000 + 4_318 - 4_331);
  assert.equal(sent.length, 1);
});

test('An unresolved holding needs current FX on the tick that identifies it as London', async t => {
  const { state, tick } = await book(t, 'direct');
  state.resolveSymbol = false;
  assert.match((await tick()).status.lastError ?? '', /unknown currency/);
  state.nowMs += 30_000;
  state.resolveSymbol = true;
  state.stockAt = state.fxAt = iso(state.nowMs);
  const renewed = await tick();
  assert.equal(renewed.account.equityCents, 25_000);
  assert.deepEqual(renewed.real!.approvals.map(a => a.symbol), ['AAPL']);
});

test('A mark that expires between valuation and gate 3 cannot ask for approval', async t => {
  const { state, tick } = await book(t, 'stored');
  state.stockAt = iso(NOW - limit + 1);
  state.checkMs = 1;
  const result = await tick();
  assert.equal(result.account.equityCents, 25_000);
  assert.equal(result.real!.approvals.length, 0);
  assert.ok(result.orders.riskEvents.some(event => event.gate === 3 && /held price/.test(event.limit)));
});

test('The oldest held input can expire while the approved eToro buy waits for its write', async t => {
  for (const oldest of ['stockAt', 'fxAt'] as const) {
    const { state, tick, approve, sent } = await book(t, 'direct');
    state[oldest] = iso(NOW - limit + 1);
    await tick();
    approve();
    state.waitMs = 1;
    const result = await tick();
    assert.equal(sent.length, 0, oldest);
    const buy = result.orders.recentIntents.find(item => item.symbol === 'AAPL');
    assert.equal(buy?.state, 'refused');
    assert.match(buy?.detail ?? '', /held.*price/i);
  }
});

test('A stale holding still closes on approved Flatten or a saved drawdown halt', async t => {
  for (const flatten of [true, false]) {
    const { state, service, tick, riskStore } = await book(t, 'stored');
    if (flatten) service.setFlatten(true);
    else {
      await tick();
      state.nowMs += 30_000;
      state.stockAt = state.fxAt = iso(state.nowMs);
      state.price = 20;
      assert.equal((await tick()).account.drawdownHalted, true);
    }
    const last = riskStore.lossState().lastAt;
    state.nowMs += 30_000;
    const stale = await tick();
    assert.deepEqual(stale.real!.approvals.filter(a => a.kind === 'close').map(a => a.positionId), [OWN.positionId]);
    assert.deepEqual(state.touched, []);
    const close = stale.real!.approvals.find(a => a.kind === 'close')!;
    assert.deepEqual(service.decideApproval(close.id, close.token!, true), { ok: true });
    await tick();
    assert.deepEqual(state.touched, [OWN.positionId]);
    assert.equal(riskStore.lossState().lastAt, last);
  }
});
