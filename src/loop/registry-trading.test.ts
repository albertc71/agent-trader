// Fixture rationale: recorded eToro answers, with a plan whose named condition (a pullback to the 20-day
// average) does not hold at the quoted price, so only a registry strategy can supply the code signal. The
// strategies come from signed scratch files through the real reader; the fill is a priced, timed one.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { BrokerAdapter } from '../broker/adapter.ts';
import { ETORO_VENUE } from '../broker/adapters/etoro/venue.ts';
import { createJevScreener } from '../jev/client.ts';
import { openJevStore } from '../jev/store.ts';
import { backtest } from '../lab/backtest.ts';
import type { CostLegs } from '../lab/backtest.ts';
import { parityDays } from '../lab/ladder.ts';
import { readLiveStrategies } from '../lab/live.ts';
import type { LiveStrategies } from '../lab/live.ts';
import { parityReplay } from '../lab/parity.ts';
import type { ApprovedEntry } from '../lab/registry.ts';
import { A, climb, KEYS, scratch, writeRegistry } from '../lab/test-registry.ts';
import { openMarketStore } from '../market/store.ts';
import type { Edgar } from '../news/edgar.ts';
import { openJournal } from '../orders/journal.ts';
import { DEFAULT_PLANNER_CONFIG_PATH, loadPlannerConfig } from '../planner/config.ts';
import type { SessionPlan } from '../planner/schema.ts';
import { openPlannerStore } from '../planner/store.ts';
import { seedScheduledPlan } from '../planner/test-plans.ts';
import { DEFAULT_CONFIG_PATH, loadRiskConfig } from '../risk/config.ts';
import { openRiskStore } from '../risk/store.ts';
import { createTradingService } from './service.ts';
import { openLoopStore } from './store.ts';
import { buildRecordedBars } from './test-fixtures.ts';

const aapl = ETORO_VENUE.key(1001);
const chosen = { atrPeriod: 3, lookback: 5, trendPeriod: 0, stopAtr: 1, targetAtr: 2, maxHoldBars: 3, cooldownLosses: 0, cooldownBars: 0 };
const entry: ApprovedEntry = { ...A, chosen };
const FREE: CostLegs = { buyBps: 0, sellBps: 0, financingBpsPerDay: 0, weekendMultiplier: 1 };

// Weekday daily bars to Friday 4 December 2026, the session before the Monday the run is on; the last
// closes over the five highs before it only when `breakout` is true. Monday's own forming bar follows.
function dailyBars(id: number, breakout: boolean) {
  const bars = [];
  const day = new Date('2026-11-02T00:00:00Z');
  while (day.toISOString().slice(0, 10) <= '2026-12-04') {
    if (day.getUTCDay() !== 0 && day.getUTCDay() !== 6) bars.push({ instrumentId: id, fromDate: `${day.toISOString().slice(0, 10)}T00:00:00.000Z`, open: 200, high: 201, low: 199, close: 200, volume: 100_000 });
    day.setUTCDate(day.getUTCDate() + 1);
  }
  if (breakout) bars[bars.length - 1] = { ...bars[bars.length - 1], high: 206, close: 205 };
  bars.push({ instrumentId: id, fromDate: '2026-12-07T00:00:00.000Z', open: 205, high: 206, low: 204, close: 205, volume: 50_000 });
  return bars;
}

// beforeWrite runs inside the broker's open, just ahead of the engine's last guard.
async function run(approved: (() => LiveStrategies) | undefined, breakout: boolean, beforeWrite?: () => void) {
  const stores: { close(): void }[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-registry-'));
  let nowMs = Date.parse('2026-12-07T14:15:00.000Z');
  const clock = { now: () => nowMs, sleep: async () => {} };
  const opens: unknown[] = [];
  const broker: BrokerAdapter = {
    ...ETORO_VENUE,
    async portfolio() { return { cashCents: 1_000_000, heldOrders: [], positions: [] }; },
    async eligibility(symbols) {
      return symbols.map(symbol => ({ symbol, instrument: symbol === 'AAPL' ? aapl : null, canOpen: symbol === 'AAPL', canClose: symbol === 'AAPL', allowOpenPosition: symbol === 'AAPL',
        allowEntryOrders: symbol === 'AAPL', fractionalUnits: true, maxUnits: 1000, minimumCents: 1000, allowedOrderQuantityType: 'All', unitsQuantityType: 'Fractional' }));
    },
    async open(order, requestId, guard) { beforeWrite?.(); guard?.(); opens.push({ order, requestId }); return { orderId: 77001 }; },
    async lookupOpen(expected) { return { state: 'filled', orderId: expected.orderId, positionId: 88001, fill: { price: 205.1, units: 0.2, at: '2026-12-07T14:45:30.000Z', conversionRate: 1, feesUsd: 0 } }; },
    async close() { return { orderId: 77002 }; },
    async lookupClose() { return { state: 'filled', positionId: 88001, remainingUnits: 0 }; },
    async closedPositions() { return []; },
    async cancel() { return { accepted: true }; },
    async editStops() { return { accepted: true }; },
    async search(symbol) { return symbol === 'AAPL' ? [{ instrumentId: 1001, symbol: 'AAPL', displayName: 'Apple Inc', exchangeId: 4, isCurrentlyTradable: true, currentRate: 205 }] : []; },
    async instruments(ids) { return ids.map(id => ({ instrumentId: id, symbol: id === 1001 ? 'AAPL' : null, displayName: 'Apple Inc' })); },
    async rates(ids) { return ids.map(id => ({ instrumentId: id, ask: 205, bid: 204.9, lastExecution: 205, date: new Date(nowMs - 5_000).toISOString() })); },
    async candles(id, interval) {
      return interval === 'OneDay' ? { bars: dailyBars(id, breakout), rejected: 0 } : { bars: buildRecordedBars(nowMs, 20, 5 * 60_000, 205), rejected: 0 };
    },
  };
  const edgar: Edgar = { async recentFilings() { return []; } };
  const jev = createJevScreener({
    client: {
      async systemOne(request) {
        const news = 'ticker_forward' in request.questions;
        const answers = news
          ? { ticker_forward: { type: 'choice', choice: 'AAPL', confidence: 0.9, probabilities: {} }, ticker_reversed: { type: 'choice', choice: 'AAPL', confidence: 0.9, probabilities: {} },
            material: { type: 'noul', noul: 0.7 }, direction: { type: 'choice', choice: 'positive', confidence: 0.8, probabilities: {} }, contradicts: { type: 'noul', noul: 0.05 },
            promo: { type: 'noul', noul: 0.1 }, escalate: { type: 'noul', noul: 0.2 } }
          : { entry_match: { type: 'noul', noul: 0.9 }, invalidated: { type: 'noul', noul: 0.05 } };
        return { model: 'jev-latest', answers: answers as any, usage: { input_tokens: 80, output_tokens: 5 } };
      },
    },
  });
  const plannerStore = openPlannerStore(join(dir, 'planner.sqlite'));
  const jevStore = openJevStore(join(dir, 'jev.sqlite'));
  const journal = openJournal(join(dir, 'orders.sqlite'), () => new Date(nowMs));
  const loopStore = openLoopStore(join(dir, 'loop.sqlite'));
  const marketStore = openMarketStore(join(dir, 'market.sqlite'));
  const riskStore = openRiskStore(join(dir, 'risk.sqlite'));
  stores.push(plannerStore, jevStore, loopStore, marketStore, riskStore);
  const runPlanner = async (opts: { market: 'uk' | 'us'; trigger: 'scheduled' | 'jev-escalation' | 'manual' }): Promise<SessionPlan> => {
    const plan: SessionPlan = {
      version: 'tradingagents-v0.7.1', date: '2026-12-07', market: opts.market, generatedAt: new Date(nowMs).toISOString(), trigger: opts.trigger, mode: 'jev-only',
      marketView: 'US tech leadership', noTradeReasons: [],
      stocks: { AAPL: { symbol: 'AAPL', rating: 'Buy', conviction: 0.8, thesis: 'Leader', entryCondition: 'pullback_to_20_avg', invalidation: 'Break below prior-day low', positionSharePct: 4 } },
      ratings: { AAPL: 'Buy' }, usage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0, calls: 0 },
    };
    plannerStore.savePlan(plan);
    return plan;
  };
  seedScheduledPlan(plannerStore, 'uk', '2026-12-07');
  const service = createTradingService({
    broker, journal, riskStore, riskConfig: loadRiskConfig(DEFAULT_CONFIG_PATH), marketStore, jevStore, plannerStore,
    plannerConfig: { ...loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH), mode: 'jev-only' as const }, loopStore, finnhub: null, edgar, jevScreener: jev,
    stocks: [{ symbol: 'AAPL', market: 'US', cik: 320193 }], haltFile: join(dir, 'HALT'), clock, tickIntervalMs: 60_000, reconcileIntervalMs: 60_000,
    runPlanner: runPlanner as any, approvedStrategies: approved,
  });
  try {
    service.riskEngine.markEquity({ at: '2026-12-07T08:00:00.000Z', equityCents: 513_000, cashCents: 500_000, heldOrders: [], positions: [] });
    await service.start();
    await service.flush();
    await service.tick();
    await service.flush();
    nowMs = Date.parse('2026-12-07T14:45:00.000Z');
    await service.tick();
    await service.flush();
    await service.reconcile();
    const intent = journal.recent(5).find(i => i.kind === 'open');
    const fills = journal.fills();
    // The ladder's parity evidence: the journal's own fills replayed against the same daily bars with
    // the backtest, for this strategy and for one that never traded.
    const bars = dailyBars(1001, breakout).map(bar => ({ date: bar.fromDate.slice(0, 10), open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: bar.volume }));
    const securities = [{ symbol: 'AAPL', market: 'us', firstDate: bars[0].date, lastDate: bars.at(-1)!.date, delisted: false, bars }];
    const days = (id: string) => parityDays(parityReplay({ ...entry, strategyId: id }, securities, fills, () => FREE), bars.map(bar => bar.date), '0000-00-00', 50);
    return { opens: opens.length, intent: intent ?? null, attribution: intent ? journal.attributionOf(intent.id) : null, events: loopStore.events(50), fills, ownDays: days(entry.strategyId), otherDays: days('other@9') };
  } finally {
    await service.stop();
    journal.close();
    for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

// The strategies the loop reads from signed scratch files at the stage given, as the runtime wires them.
function signed(t: { after(fn: () => void): void }, stage: 'paper' | 'pilot' | 'scale', account: 'demo' | 'real' = 'demo') {
  const paths = scratch(t);
  writeRegistry(paths.registry, [entry]);
  climb(paths, [entry], entry.strategyId, stage);
  return () => readLiveStrategies(paths, () => KEYS.pub, account);
}

test('Registry trading: a signed paper-stage strategy buys on its code signal, its order carries its id from the intent on, and its fill gives a matched parity day', async t => {
  const result = await run(signed(t, 'paper'), true);
  assert.equal(result.opens, 1);
  assert.equal(result.attribution?.strategyId, 'breakout-20@1');
  assert.ok(result.events.some(e => e.kind === 'proposal' && /\(breakout-20@1, conv=0\.80\)/.test(e.summary)));
  assert.deepEqual(result.fills.map(f => [f.kind, f.strategyId, f.price]), [['open', 'breakout-20@1', 205.1]]);
  // The backtest enters at Monday's open of 205; the fill is 205.1, 4.88 basis points away.
  assert.deepEqual(result.ownDays, [{ day: '2026-12-07', ok: true, why: null }]);
  assert.deepEqual(result.otherDays, []);
});

test('Registry trading: a strategy at scale trades Demo, and one never promoted, or promoted for another account, trades nothing', async t => {
  assert.equal((await run(signed(t, 'scale'), true)).opens, 1);
  const paths = scratch(t);
  writeRegistry(paths.registry, [entry]);
  assert.equal((await run(() => readLiveStrategies(paths, () => KEYS.pub, 'demo'), true)).opens, 0);
  // Paper does not trade a Real engine.
  assert.equal((await run(signed(t, 'paper', 'real'), true)).opens, 0);
});

test('Registry trading: no buy without an approved list, without its signal, or when the registry cannot be trusted', async t => {
  assert.equal((await run(undefined, true)).opens, 0);
  assert.equal((await run(signed(t, 'paper'), false)).opens, 0);
  const refused = await run(() => ({ strategies: [], problem: 'registry/approved.json does not carry the operator\'s signature over its entries: it changed after signing' }), true);
  assert.equal(refused.opens, 0);
  assert.equal(refused.events.filter(e => e.kind === 'registry').length, 1);
  assert.match(refused.events.find(e => e.kind === 'registry')!.detail!, /changed after signing/);
});

test('Registry trading: a strategy revoked or demoted while the buy waits to be written is refused at the write, with no order sent', async t => {
  const live = signed(t, 'paper');
  // The ladder is damaged after the check read it and Jev and the costs were waited on, just before the write.
  let damaged = false;
  const result = await run(() => (damaged ? { strategies: [], problem: 'registry/ladder.json does not follow the event before it' } : live()), true, () => { damaged = true; });
  assert.equal(result.opens, 0);
  // The intent was saved with its attribution, then refused unsent at the write.
  assert.deepEqual([result.intent?.state, result.intent?.detail], ['refused', 'The approved strategy or its ladder stage changed before the order write']);
  assert.equal(result.attribution?.strategyId, 'breakout-20@1');
});
