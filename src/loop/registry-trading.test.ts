// Fixture rationale: recorded eToro answers. On Demo the plan names a pullback to the 20-day average, which
// does not hold at the quoted price, so only a registry strategy can supply the chart signal; the Real runs
// name a breakout above the prior day's high instead, which holds as well as the strategy's own signal. The
// strategies come from signed scratch files through the real reader; the fill is a priced, timed one.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';
import type { BrokerAdapter } from '../broker/adapter.ts';
import { ETORO_VENUE, etoroVenue } from '../broker/adapters/etoro/venue.ts';
import { createDashboardServer } from './dashboard.ts';
import { createJevScreener } from '../jev/client.ts';
import { openJevStore } from '../jev/store.ts';
import { backtest } from '../lab/backtest.ts';
import type { CostLegs } from '../lab/backtest.ts';
import { parityDays } from '../lab/ladder.ts';
import { readLiveStrategies } from '../lab/live.ts';
import type { LiveStrategies } from '../lab/live.ts';
import { parityReplay } from '../lab/parity.ts';
import type { ApprovedEntry } from '../lab/registry.ts';
import { A, B, climb, drop, KEYS, scratch, writeRegistry } from '../lab/test-registry.ts';
import { openMarketStore } from '../market/store.ts';
import type { Edgar } from '../news/edgar.ts';
import { openJournal } from '../orders/journal.ts';
import { DEFAULT_PLANNER_CONFIG_PATH, loadPlannerConfig } from '../planner/config.ts';
import type { SessionPlan } from '../planner/schema.ts';
import { openPlannerStore } from '../planner/store.ts';
import { seedScheduledPlan } from '../planner/test-plans.ts';
import { DEFAULT_CONFIG_PATH, loadRiskConfig } from '../risk/config.ts';
import { openRiskStore } from '../risk/store.ts';
import { DEFAULT_REAL_CONFIG_PATH, loadRealRiskConfig } from '../real/config.ts';
import { openRealStore } from '../real/store.ts';
import type { DecisionSchedule } from '../schedule/config.ts';
import type { TradingService } from './service.ts';
import { chartQuestion, createTradingService } from './service.ts';
import { openLoopStore } from './store.ts';
import { buildRecordedBars } from './test-fixtures.ts';

const aapl = ETORO_VENUE.key(1001);
const chosen = { atrPeriod: 3, lookback: 5, trendPeriod: 0, stopAtr: 1, targetAtr: 2, maxHoldBars: 3, cooldownLosses: 0, cooldownBars: 0 };
const entry: ApprovedEntry = { ...A, chosen };
// What the order, the approval and the parity replay name the strategy by: its id and its trial's whole
// digest, typed here so a shortened digest in the stored name fails.
const NAMED = `breakout-20@1#${'a'.repeat(64)}`;
const FREE: CostLegs = { buyBps: 0, sellBps: 0, financingBpsPerDay: 0, weekendMultiplier: 1 };

// Weekday daily bars from 2 November to Friday 4 December 2026, the session before the Monday the run is on; the last
// closes over the five highs before it only when `breakout` is true. Monday's own forming bar follows.
// `overlap` makes Friday close over the five highs while staying under Monday's price, so the plan's own
// breakout above the prior day's high holds as well.
function dailyBars(id: number, breakout: boolean, overlap = false) {
  const bars = [];
  const day = new Date('2026-11-02T00:00:00Z');
  while (day.toISOString().slice(0, 10) <= '2026-12-04') {
    if (day.getUTCDay() !== 0 && day.getUTCDay() !== 6) bars.push({ instrumentId: id, fromDate: `${day.toISOString().slice(0, 10)}T00:00:00.000Z`, open: 200, high: 201, low: 199, close: 200, volume: 100_000 });
    day.setUTCDate(day.getUTCDate() + 1);
  }
  if (breakout) bars[bars.length - 1] = { ...bars[bars.length - 1], high: overlap ? 202.5 : 206, close: overlap ? 202 : 205 };
  bars.push({ instrumentId: id, fromDate: '2026-12-07T00:00:00.000Z', open: 205, high: 206, low: 204, close: 205, volume: 50_000 });
  return bars;
}

// beforeWrite runs inside the broker's open, just ahead of the engine's last guard.
// With `real`, the engine is a Real one on the committed Real caps that asks for an approval before its
// first ten orders (closes count too), the plan names a breakout above the prior day's high (which holds beside the strategy's
// own signal), and the test drives the ticks itself.
interface RealDrive {
  service: TradingService;
  opens: unknown[];
  setApproved(list: () => LiveStrategies): void;
  // Records or withdraws eToro's written permission to send its values to a model.
  permit(permitted: boolean): void;
  tick(): Promise<void>;
  setNow(iso: string): void;
}
interface Setup {
  approvedPlan?: boolean;
  planEntry?: SessionPlan['stocks'][string]['entryCondition'];
  // Jev's entry_match for the entry text it was asked about.
  entryMatch?: (entry: string) => number;
  // A passing plan-only screen already cached when the signed rule comes up for screening.
  planScreen?: boolean;
  // An earlier buy of the strategy in the journal the engine starts on, closed by the venue.
  earlier?: { boughtAt: string; closedAt: string; netProfitUsd: number };
  // eToro's written permission on a Real engine; given unless said otherwise. 'omitted' leaves the
  // setting out, as the runtime does.
  permission?: boolean | 'omitted';
  // An earlier buy still unanswered in the journal, which reconciliation records as filled and closed
  // at the point named: before the engine's first check, while Jev is asked about the signed rule, or
  // between two checks. 'never' leaves it unanswered.
  late?: { point: 'before the check' | 'during the screen' | 'between two checks' | 'never'; netProfitUsd: number };
  // Runs on the journal's file inside the broker's open, ahead of the engine's last guard.
  atWrite?: (file: string) => void;
  // The plan's veto is replaced after the two checks, and one more check runs a minute later.
  replannedInvalidation?: string;
}

// Writes the earlier buy as a previous run of the engine left it: sent, filled, and closed by the venue.
async function seedBuy(journal: ReturnType<typeof openJournal>, setNow: (iso: string) => void, earlier: NonNullable<Setup['earlier']>) {
  const venue = await sendBuy(journal, setNow, earlier);
  await venue.close();
}

// Sends the earlier buy and returns the venue's later answer: the buy filled and since closed.
async function sendBuy(journal: ReturnType<typeof openJournal>, setNow: (iso: string) => void, earlier: NonNullable<Setup['earlier']>) {
  setNow(earlier.boughtAt);
  let answered = false;
  let closed = false;
  const venue = {
    async open() { return { orderId: 66001 }; },
    async lookupOpen(expected: { orderId: number }) {
      if (!answered) return { state: 'pending', waitingForMarket: false, orderId: expected.orderId };
      return { state: closed ? 'filled-closed' : 'filled', orderId: expected.orderId, positionId: 55001, fill: { price: 200, units: 0.2, at: earlier.boughtAt, conversionRate: 1, feesUsd: 0 } };
    },
    async portfolio() { return { cashCents: 0, heldOrders: [], positions: [] }; },
    async closedPositions() {
      return [{ positionId: 55001, instrument: aapl, units: 0.2, closeRate: 200 + earlier.netProfitUsd * 5, closedAt: earlier.closedAt, exit: 'other', stopLossRate: 190, takeProfitRate: 220, netProfitUsd: earlier.netProfitUsd, feesUsd: 0 }];
    },
  } as unknown as BrokerAdapter;
  await journal.submitOpen(venue, { symbol: 'AAPL', instrument: aapl, units: 0.2, limitRate: 200, stopLossRate: 190, takeProfitRate: 220 }, { strategyId: NAMED });
  return {
    async close() {
      answered = true;
      await journal.reconcile(venue);
      closed = true;
      setNow(earlier.closedAt);
      await journal.reconcile(venue);
    },
  };
}

async function run(approved: (() => LiveStrategies) | undefined, breakout: boolean, beforeWrite?: () => void, real?: (drive: RealDrive) => Promise<void>, schedule?: DecisionSchedule, setup: Setup = {}) {
  let newsRequests = 0;
  const asked: { entry: string; signalSession: unknown }[] = [];
  let approvedNow = approved;
  const stores: { close(): void }[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-registry-'));
  let nowMs = Date.parse('2026-12-07T14:15:00.000Z');
  const clock = { now: () => nowMs, sleep: async () => {} };
  const opens: unknown[] = [];
  const broker: BrokerAdapter = {
    ...(real ? etoroVenue('real') : ETORO_VENUE),
    async quoteCosts() { return { charges: [{ kind: 'marketSpread', amount: 0.01, currency: 'USD' }] }; },
    async portfolio() { return { cashCents: real ? 500_000 : 1_000_000, heldOrders: [], positions: [] }; },
    async eligibility(symbols) {
      return symbols.map(symbol => ({ symbol, instrument: symbol === 'AAPL' ? aapl : null, canOpen: symbol === 'AAPL', canClose: symbol === 'AAPL', allowOpenPosition: symbol === 'AAPL',
        allowEntryOrders: symbol === 'AAPL', fractionalUnits: true, maxUnits: 1000, minimumCents: 1000, allowedOrderQuantityType: 'All', unitsQuantityType: 'Fractional' }));
    },
    async open(order, requestId, guard) { beforeWrite?.(); setup.atWrite?.(join(dir, 'orders.sqlite')); guard?.(); opens.push({ order, requestId }); return { orderId: 77001 }; },
    async lookupOpen(expected) { if (expected.orderId === 66001) return { state: 'pending', waitingForMarket: false, orderId: 66001 }; return { state: 'filled', orderId: expected.orderId, positionId: 88001, fill: { price: 205.1, units: 0.2, at: '2026-12-07T14:45:30.000Z', conversionRate: 1, feesUsd: 0 } }; },
    async close() { return { orderId: 77002 }; },
    async lookupClose() { return { state: 'filled', positionId: 88001, remainingUnits: 0 }; },
    async closedPositions() { return []; },
    async cancel() { return { accepted: true }; },
    async editStops() { return { accepted: true }; },
    async search(symbol) { return symbol === 'AAPL' ? [{ instrumentId: 1001, symbol: 'AAPL', displayName: 'Apple Inc', exchangeId: 4, isCurrentlyTradable: true, currentRate: 205 }] : []; },
    async instruments(ids) { return ids.map(id => ({ instrumentId: id, symbol: id === 1001 ? 'AAPL' : null, displayName: 'Apple Inc' })); },
    async rates(ids) { return ids.map(id => ({ instrumentId: id, ask: 205, bid: 204.9, lastExecution: 205, date: new Date(nowMs - 5_000).toISOString() })); },
    async candles(id, interval) {
      return interval === 'OneDay' ? { bars: dailyBars(id, breakout, real !== undefined), rejected: 0 } : { bars: buildRecordedBars(nowMs, 20, 5 * 60_000, 205), rejected: 0 };
    },
  };
  const edgar: Edgar = { async recentFilings() { return []; } };
  const jev = createJevScreener({
    client: {
      async systemOne(request) {
        const news = 'ticker_forward' in request.questions;
        if (news) newsRequests++;
        const answers = news
          ? { ticker_forward: { type: 'choice', choice: 'AAPL', confidence: 0.9, probabilities: {} }, ticker_reversed: { type: 'choice', choice: 'AAPL', confidence: 0.9, probabilities: {} },
            material: { type: 'noul', noul: 0.7 }, direction: { type: 'choice', choice: 'positive', confidence: 0.8, probabilities: {} }, contradicts: { type: 'noul', noul: 0.05 },
            promo: { type: 'noul', noul: 0.1 }, escalate: { type: 'noul', noul: 0.2 } }
          : { entry_match: { type: 'noul', noul: await chartMatch(request.state as any) }, invalidated: { type: 'noul', noul: 0.05 } };
        return { model: 'jev-latest', answers: answers as any, usage: { input_tokens: 80, output_tokens: 5 } };
      },
    },
  });
  async function chartMatch(state: { plan: { entry: string }; last_finished_session?: unknown }) {
    if (state.last_finished_session !== undefined && setup.late?.point === 'during the screen') await lateClose?.();
    asked.push({ entry: state.plan.entry, signalSession: state.last_finished_session });
    return setup.entryMatch?.(state.plan.entry) ?? 0.9;
  }
  const plannerStore = openPlannerStore(join(dir, 'planner.sqlite'));
  const jevStore = openJevStore(join(dir, 'jev.sqlite'));
  const openOrders = () => openJournal(join(dir, 'orders.sqlite'), () => new Date(nowMs));
  let journal = openOrders();
  let lateClose: (() => Promise<void>) | undefined;
  // The engine starts on the file a previous run left, closed and opened again.
  if (setup.earlier || setup.late) {
    const startedAt = nowMs;
    const setNow = (iso: string) => { nowMs = Date.parse(iso); };
    if (setup.earlier) await seedBuy(journal, setNow, setup.earlier);
    nowMs = startedAt;
    journal.close();
    journal = openOrders();
    if (setup.late) {
      const venue = await sendBuy(journal, setNow, { boughtAt: '2026-12-04T15:00:00.000Z', closedAt: '2026-12-04T16:00:00.000Z', netProfitUsd: setup.late.netProfitUsd });
      nowMs = startedAt;
      lateClose = async () => {
        lateClose = undefined;
        const at = nowMs;
        await venue.close();
        nowMs = at;
      };
      if (setup.late.point === 'before the check') await lateClose();
    }
  }
  const loopStore = openLoopStore(join(dir, 'loop.sqlite'));
  const marketStore = openMarketStore(join(dir, 'market.sqlite'));
  const riskStore = openRiskStore(join(dir, 'risk.sqlite'));
  const realConfig = real ? loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH) : null;
  const realStore = realConfig ? openRealStore(join(dir, 'real.sqlite')) : null;
  stores.push(plannerStore, jevStore, loopStore, marketStore, riskStore);
  if (realStore) stores.push(realStore);
  let savedPlanSeq: number | null = null;
  const runPlanner = async (opts: { market: 'uk' | 'us'; trigger: 'scheduled' | 'jev-escalation' | 'manual' }): Promise<SessionPlan> => {
    const plan: SessionPlan = {
      version: 'tradingagents-v0.7.1', date: '2026-12-07', market: opts.market, generatedAt: new Date(nowMs).toISOString(), trigger: opts.trigger, mode: setup.approvedPlan ? 'providers' : 'jev-only',
      ...(setup.approvedPlan ? { liveCodexDraft: '1bafcf00-2d83-4296-845f-01036de630a1' } : {}),
      marketView: 'US tech leadership', noTradeReasons: [],
      stocks: { AAPL: { symbol: 'AAPL', rating: 'Buy', conviction: 0.8, thesis: 'Leader', entryCondition: setup.planEntry ?? (real ? 'breakout_above_prior_high' : 'pullback_to_20_avg'), invalidation: 'Break below prior-day low', positionSharePct: real ? 10 : 4 } },
      ratings: { AAPL: 'Buy' }, usage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0, calls: 0 },
    };
    savedPlanSeq = plannerStore.savePlan(plan);
    return plan;
  };
  seedScheduledPlan(plannerStore, 'uk', '2026-12-07');
  const realOptions: { limits: NonNullable<typeof realConfig>['real']; store: NonNullable<typeof realStore>; ordersArmed: boolean; etoroModelPermission?: boolean; liveBuySource?: 'approved-plan' } | null = realConfig && realStore ? { limits: realConfig.real, store: realStore, ordersArmed: true, liveBuySource: setup.approvedPlan ? 'approved-plan' : undefined, ...(setup.permission === 'omitted' ? {} : { etoroModelPermission: setup.permission ?? true }) } : null;
  const service = createTradingService({
    broker, journal, riskStore, riskConfig: realConfig ? realConfig.risk : loadRiskConfig(DEFAULT_CONFIG_PATH), marketStore, jevStore, plannerStore,
    plannerConfig: { ...loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH), mode: 'jev-only' as const }, loopStore, finnhub: null, edgar, jevScreener: jev,
    stocks: [{ symbol: 'AAPL', market: 'US', cik: 320193 }], haltFile: join(dir, 'HALT'), clock, tickIntervalMs: 60_000, reconcileIntervalMs: 60_000,
    runPlanner: runPlanner as any, approvedStrategies: () => (approvedNow ?? (() => ({ strategies: [], problem: null })))(),
    ...(schedule ? { schedule } : {}),
    ...(realOptions ? { real: realOptions } : {}),
  });
  try {
    if (setup.approvedPlan) {
      await runPlanner({ market: 'us', trigger: 'scheduled' });
      const draft = service.getState().plans.liveReview?.us;
      assert.ok(draft);
      assert.equal(service.approveSessionPlan('us', draft.id), true);
      const at = new Date(nowMs).toISOString();
      marketStore.putNews({ source: 'finnhub', externalId: 'apple-2026-12-07', headline: 'Apple cuts production forecast', summary: 'Apple reduces its production forecast.', url: null, publisher: 'Recorded watchlist feed', publishedAt: at }, 'AAPL', at);
    }
    if (!real) service.riskEngine.markEquity({ at: '2026-12-07T08:00:00.000Z', equityCents: real ? 500_000 : 513_000, cashCents: 500_000, heldOrders: [], positions: [] });
    await service.start();
    await service.flush();
    if (setup.late?.point === 'between two checks') await lateClose?.();
    if (real) {
      nowMs = Date.parse('2026-12-07T14:45:00.000Z');
      await real({ service, opens, setApproved: list => { approvedNow = list; }, permit: permitted => { realOptions!.etoroModelPermission = permitted; }, tick: async () => { await service.tick(); await service.flush(); }, setNow: iso => { nowMs = Date.parse(iso); } });
    } else {
      await service.tick();
      await service.flush();
      nowMs = Date.parse('2026-12-07T14:45:00.000Z');
      if (setup.planScreen) {
        const planned = plannerStore.latestPlan('2026-12-07', 'us')!.stocks.AAPL;
        jevStore.recordChartScreen({ symbol: 'AAPL', question: chartQuestion(planned), at: new Date(nowMs),
          result: { entryMatch: 0.99, invalidated: 0.01, model: 'jev-latest', inputTokens: 80, outputTokens: 5, costMicros: 4 } });
      }
      await service.tick();
      await service.flush();
      if (setup.replannedInvalidation !== undefined) {
        const { plan } = plannerStore.latestPlanEntry('2026-12-07', 'us')!;
        plannerStore.savePlan({ ...plan, generatedAt: new Date(nowMs).toISOString(), stocks: { AAPL: { ...plan.stocks.AAPL, invalidation: setup.replannedInvalidation } } });
        nowMs += 60_000;
        await service.tick();
        await service.flush();
      }
    }
    await service.reconcile();
    // The order this run sent, not one seeded before it.
    const intent = journal.recent(5).find(i => i.kind === 'open' && i.orderId !== 66001);
    const fills = journal.fills();
    // The ladder's parity evidence: the journal's own fills replayed against the same daily bars with
    // the backtest, for this strategy and for one that never traded.
    const bars = dailyBars(1001, breakout, real !== undefined).map(bar => ({ date: bar.fromDate.slice(0, 10), open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: bar.volume }));
    const securities = [{ symbol: 'AAPL', market: 'us', firstDate: bars[0].date, lastDate: bars.at(-1)!.date, delisted: false, bars }];
    const days = (id: string) => parityDays(parityReplay({ ...entry, strategyId: id }, securities, fills, () => FREE), bars.map(bar => bar.date), '0000-00-00', 50);
    return { asked, newsRequests, opens: opens.length, planSeq: savedPlanSeq, intent: intent ?? null, attribution: intent ? journal.attributionOf(intent.id) : null, events: loopStore.events(50), fills, ownDays: days(entry.strategyId), otherDays: days('other@9'), reusedIdDays: parityDays(parityReplay({ ...entry, journal: { seq: 1, sha256: 'e'.repeat(64) } }, securities, fills, () => FREE), bars.map(bar => bar.date), '0000-00-00', 50) };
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
  assert.ok(typeof result.planSeq === 'number' && result.planSeq > 0);
  assert.equal(result.attribution?.strategyId, NAMED);
  assert.equal(result.attribution?.planSeq, result.planSeq);
  assert.ok(result.events.some(e => e.kind === 'proposal' && e.summary.includes('(breakout-20@1#aaaaaaaaaaaa, conv=0.80)')));
  assert.deepEqual(result.fills.map(f => [f.kind, f.strategyId, f.price]), [['open', NAMED, 205.1]]);
  // The backtest enters at Monday's open of 205; the fill is 205.1, 4.88 basis points away.
  assert.deepEqual(result.ownDays, [{ day: '2026-12-07', ok: true, why: null }]);
  assert.deepEqual(result.otherDays, []);
  // Another registry's trial under the same id has none of these fills.
  assert.deepEqual(result.reusedIdDays, []);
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

// Two signed strategies at paper; the first, which signals, is lowered on the ladder just before the write
// while the second stays eligible, so the list read then is readable and not empty.
test('Registry trading: a strategy demoted below the account\'s stage while the buy waits is refused at the write, though another strategy stays eligible', async t => {
  const paths = scratch(t);
  const second = { ...B, chosen };
  writeRegistry(paths.registry, [entry, second]);
  climb(paths, [entry, second], entry.strategyId, 'paper');
  climb(paths, [entry, second], second.strategyId, 'paper');
  const result = await run(() => readLiveStrategies(paths, () => KEYS.pub, 'demo'), true, () => drop(paths, entry));
  assert.deepEqual(readLiveStrategies(paths, () => KEYS.pub, 'demo').strategies.map(s => s.entry.strategyId), [second.strategyId]);
  assert.equal(result.opens, 0);
  assert.deepEqual([result.intent?.state, result.intent?.detail], ['refused', 'The approved strategy, its ladder stage or its cooldown changed before the order write']);
  assert.equal(result.attribution?.strategyId, NAMED);
});

test('Registry trading: a registry list that fails to verify while the buy waits is refused at the write', async t => {
  const live = signed(t, 'paper');
  let damaged = false;
  const result = await run(() => (damaged ? { strategies: [], problem: 'registry/ladder.json does not follow the event before it' } : live()), true, () => { damaged = true; });
  assert.equal(result.opens, 0);
  assert.equal(result.intent?.state, 'refused');
});

test('Registry trading: a registry file rewritten with its keys in another order still verifies, so the buy at the write is not refused', async t => {
  const paths = scratch(t);
  writeRegistry(paths.registry, [entry]);
  climb(paths, [entry], entry.strategyId, 'paper');
  const reorder = () => {
    const file = JSON.parse(readFileSync(paths.registry, 'utf8'));
    file.entries = file.entries.map((e: Record<string, unknown>) => Object.fromEntries(Object.entries(e).reverse()));
    writeFileSync(paths.registry, JSON.stringify(file));
  };
  assert.equal((await run(() => readLiveStrategies(paths, () => KEYS.pub, 'demo'), true, reorder)).opens, 1);
});

// The words Jev reads for the strategy's rule, typed from its settings: a five-session breakout with no trend filter.
const SIGNED_RULE = 'Breakout: the daily close is above the highest high of the 5 sessions before it';

test('Registry trading: Jev screens the signed rule in place of the plan\'s condition, and a screen of the plan\'s condition does not serve the signed buy', async t => {
  const agreed = await run(signed(t, 'paper'), true, undefined, undefined, undefined, { entryMatch: entry => (entry === SIGNED_RULE ? 0.9 : 0.1) });
  assert.equal(agreed.opens, 1);
  // Friday closes at 205 over five highs of 201: 1.99% above.
  assert.deepEqual(agreed.asked[0], { entry: SIGNED_RULE, signalSession: ['the close is 1.99% above the highest high of the 5 sessions before it'] });
  assert.equal(agreed.attribution?.entryCondition, null);

  const refused = await run(signed(t, 'paper'), true, undefined, undefined, undefined, { planScreen: true, entryMatch: entry => (entry === SIGNED_RULE ? 0.1 : 0.9) });
  assert.equal(refused.opens, 0);
});

test('Registry trading: a plan that names no chart setup does not veto the signed rule', async t => {
  assert.equal((await run(signed(t, 'paper'), true, undefined, undefined, undefined, { planEntry: 'none' })).opens, 1);
});

test('Registry trading: an engine that starts on a journal holding today\'s buy for the signal does not buy it again, though the position closed', async t => {
  const today = { boughtAt: '2026-12-07T09:00:00.000Z', closedAt: '2026-12-07T09:30:00.000Z', netProfitUsd: 2 };
  assert.equal((await run(signed(t, 'paper'), true, undefined, undefined, undefined, { earlier: today })).opens, 0);
  // Friday's buy used Thursday's signal, not Friday's.
  const friday = { boughtAt: '2026-12-04T15:00:00.000Z', closedAt: '2026-12-04T16:00:00.000Z', netProfitUsd: 2 };
  assert.equal((await run(signed(t, 'paper'), true, undefined, undefined, undefined, { earlier: friday })).opens, 1);
});

test('Registry trading: after a losing close in the journal the signed cooldown holds the stock for its sessions', async t => {
  const lost = { boughtAt: '2026-12-04T15:00:00.000Z', closedAt: '2026-12-04T16:00:00.000Z', netProfitUsd: -2 };
  const cooled = (cooldownBars: number, earlier = lost) => {
    const paths = scratch(t);
    const cooling = { ...entry, chosen: { ...chosen, cooldownLosses: 1, cooldownBars } };
    writeRegistry(paths.registry, [cooling]);
    climb(paths, [cooling], cooling.strategyId, 'paper');
    return run(() => readLiveStrategies(paths, () => KEYS.pub, 'demo'), true, undefined, undefined, undefined, { earlier });
  };
  assert.equal((await cooled(1)).opens, 0);
  assert.equal((await cooled(0)).opens, 1);
  // The same close recorded as a win starts no cooldown.
  assert.equal((await cooled(1, { ...lost, netProfitUsd: 2 })).opens, 1);
});

// A signed strategy with a one-loss cooldown of one session.
function cooling(t: { after(fn: () => void): void }) {
  const paths = scratch(t);
  const cooled = { ...entry, chosen: { ...chosen, cooldownLosses: 1, cooldownBars: 1 } };
  writeRegistry(paths.registry, [cooled]);
  climb(paths, [cooled], cooled.strategyId, 'paper');
  return () => readLiveStrategies(paths, () => KEYS.pub, 'demo');
}

// Rule: no signed buy is sent over an earlier buy that is still unanswered or whose recorded loss holds
// the stock, wherever reconciliation records its close. The real loop replays each point and result,
// and the buy that is never answered.
test('Formal signed cooldown (bounded, 3 points x 2 results and never recorded = 7 cases): reconciliation recording the earlier close before a check, during its screen or between two checks never lets a held stock be bought', async t => {
  const expected = [
    ['before the check', -2, 0], ['before the check', 2, 1],
    ['during the screen', -2, 0], ['during the screen', 2, 1],
    ['between two checks', -2, 0], ['between two checks', 2, 1],
    ['never', 2, 0],
  ] as const;
  for (const [point, netProfitUsd, opens] of expected) {
    const result = await run(cooling(t), true, undefined, undefined, undefined, { late: { point, netProfitUsd } });
    assert.equal(result.opens, opens, `${point}, ${netProfitUsd}`);
    // A held stock is refused before admission: no order is journalled for it, not even a refused one.
    if (opens === 0) assert.equal(result.intent, null, `${point}, ${netProfitUsd}`);
  }
});

// Intent: the write guard reads the strategy's earlier buys again, without the order it guards.
test('Registry trading: an earlier result corrected to a loss while the buy waits is refused at the write', async t => {
  const won = { boughtAt: '2026-12-04T15:00:00.000Z', closedAt: '2026-12-04T16:00:00.000Z', netProfitUsd: 2 };
  const correct = (file: string) => {
    const db = new DatabaseSync(file);
    db.exec('UPDATE venue_closes SET realized_pnl_cents = -200');
    db.close();
  };
  const result = await run(cooling(t), true, undefined, undefined, undefined, { earlier: won, atWrite: correct });
  assert.equal(result.opens, 0);
  assert.deepEqual([result.intent?.state, result.intent?.detail], ['refused', 'The approved strategy, its ladder stage or its cooldown changed before the order write']);
});

test('Registry trading: a replanned veto is asked about again, under the same trial and inside the cached screen\'s age', async t => {
  let screens = 0;
  const result = await run(signed(t, 'paper'), true, undefined, undefined, undefined, { entryMatch: () => (screens++ === 0 ? 0.1 : 0.9), replannedInvalidation: 'A close back under the breakout level' });
  assert.equal(result.asked.length, 2);
  assert.equal(result.opens, 1);
});

// VISION.md keeps broker values out of model requests even when a live chart qualifies for a buy.
test('Registry trading, Real: approved plans send no Jev chart or news requests', async () => {
  const result = await run(undefined, true, undefined, async d => {
    await d.tick();
    const [pending] = d.service.getState().real!.approvals;
    assert.match(pending?.decision ?? '', / via plan:[a-f0-9]{64}$/);
  }, undefined, { approvedPlan: true });
  assert.deepEqual(result.asked, []);
  assert.equal(result.newsRequests, 0);
});

// Intent (VISION.md): no eToro value reaches a model from a Real engine without eToro's written
// permission, so without it no signed rule is screened or bought, a cached answer included.
test('Registry trading, Real: without eToro\'s written permission no signed rule reaches Jev and no signed buy is asked for or sent', async t => {
  const decisions = (d: RealDrive) => d.service.getState().real!.approvals.filter(a => a.state === 'waiting' || a.state === 'approved').map(a => a.decision ?? '');
  const blocked = await run(signed(t, 'pilot', 'real'), true, undefined, async d => {
    await d.tick();
    assert.equal(decisions(d).length, 1);
    assert.doesNotMatch(decisions(d)[0], / via /);
  }, undefined, { permission: false });
  assert.equal(blocked.asked.some(question => question.signalSession !== undefined || question.entry === SIGNED_RULE), false);

  // As the runtime starts it, with no setting at all, and a plan that names no chart setup: anything
  // asked or requested could only come from the signed rule.
  const omitted = await run(signed(t, 'pilot', 'real'), true, undefined, async d => {
    await d.tick();
    assert.equal(d.opens.length, 0);
    assert.deepEqual(decisions(d), []);
  }, undefined, { permission: 'omitted', planEntry: 'none' });
  assert.deepEqual(omitted.asked, []);

  // A registry that cannot be trusted is still reported.
  const untrusted = await run(() => ({ strategies: [], problem: 'registry/ladder.json does not follow the event before it' }), true, undefined, async d => { await d.tick(); }, undefined, { permission: 'omitted' });
  assert.deepEqual(untrusted.events.filter(e => e.kind === 'registry').map(e => e.detail), ['registry/ladder.json does not follow the event before it']);
  assert.deepEqual(blocked.events.filter(e => e.kind === 'registry').map(e => e.summary), ['No approved strategy trades the Real account: eToro\'s written permission to send its values to a model is not recorded']);

  // A permitted check caches the signed screen and asks for the approval; the permission then goes.
  await run(signed(t, 'pilot', 'real'), true, undefined, async d => {
    await d.tick();
    const [request] = d.service.getState().real!.approvals.filter(a => a.state === 'waiting');
    assert.match(request.decision!, new RegExp(`via ${NAMED}$`));
    assert.deepEqual(d.service.decideApproval(request.id, request.token!, true, 'dashboard'), { ok: true });
    d.permit(false);
    await d.tick();
    assert.equal(d.opens.length, 0);
    assert.doesNotMatch(decisions(d).join(), / via /);
  });
});

// The same registry and ladder files, as a Real engine reads them, with the strategy's trial replaced by
// another that reuses its id.
function signedReused(t: { after(fn: () => void): void }) {
  const reused: ApprovedEntry = { ...entry, journal: { seq: 1, sha256: 'e'.repeat(64) } };
  const paths = scratch(t);
  writeRegistry(paths.registry, [reused]);
  climb(paths, [reused], reused.strategyId, 'pilot');
  return () => readLiveStrategies(paths, () => KEYS.pub, 'real');
}

// Rule (VISION.md): an approval covers only the decision that asked for it. A Real approval asked for a
// strategy's buy is spent by that same strategy, trial included, and by nothing else.
test('Registry trading, Real: an approval asked for a strategy\'s buy sends that buy once, and is not spent by the same id on another trial or by a plan-only buy', async t => {
  const waiting = (d: RealDrive) => d.service.getState().real!.approvals.filter(a => a.state === 'waiting' || a.state === 'approved');
  const approve = (d: RealDrive) => {
    const [request] = waiting(d);
    assert.deepEqual(d.service.decideApproval(request.id, request.token!, true, 'dashboard'), { ok: true });
    return request;
  };

  // Unchanged: the strategy's own approval sends its buy, once.
  await run(signed(t, 'pilot', 'real'), true, undefined, async d => {
    await d.tick();
    assert.equal(d.opens.length, 0);
    assert.equal(waiting(d).length, 1);
    assert.match(waiting(d)[0].decision!, new RegExp(`via ${NAMED}$`));
    approve(d);
    await d.tick();
    assert.equal(d.opens.length, 1);
  });

  // The files are replaced between the request and the approval's use by the same id on another trial.
  await run(signed(t, 'pilot', 'real'), true, undefined, async d => {
    await d.tick();
    const asked = approve(d);
    d.setApproved(signedReused(t));
    await d.tick();
    assert.equal(d.opens.length, 0);
    // The activity list names the ended request's trial by the short form.
    assert.ok(d.service.getState().loopEvents.some(e => e.summary === 'The approval request for the every-check via breakout-20@1#aaaaaaaaaaaa decision ended: a new decision replaces it'));
    const now = waiting(d);
    assert.equal(now.some(a => a.id === asked.id), false);
    assert.equal(now.length, 1);
    assert.match(now[0].decision!, new RegExp(`via breakout-20@1#${'e'.repeat(64)}$`));
    assert.match(await approvalsDrawn(t, d.service.getState()), /Buy on signal <span class="mono">breakout-20@1#eeeeeeeeeeee<\/span>/);
  });

  // The strategy is gone while the plan's own condition holds: a plan-only buy is another decision.
  await run(signed(t, 'pilot', 'real'), true, undefined, async d => {
    await d.tick();
    const asked = approve(d);
    d.setApproved(() => ({ strategies: [], problem: null }));
    await d.tick();
    assert.equal(d.opens.length, 0);
    const now = waiting(d);
    assert.equal(now.some(a => a.id === asked.id), false);
    assert.equal(now.length, 1);
    assert.doesNotMatch(now[0].decision!, / via /);
    assert.match(await approvalsDrawn(t, d.service.getState()), /Buy on the plan alone/);
  });
});

// The default Real schedule decides twice a day: a buy a fire decided and a person approved is resumed on that
// approval, and its source is checked again then.
const TWICE_DAILY: DecisionSchedule = { mode: 'cron', cron: '0 11,15 * * 1-5', timeZone: 'market' };
test('Registry trading, Real, scheduled: a resumed approval sends only its own strategy and trial, not another trial or a plan-only buy', async t => {
  const waiting = (d: RealDrive) => d.service.getState().real!.approvals.filter(a => a.state === 'waiting' || a.state === 'approved');
  const resumeWith = async (replacement: (() => LiveStrategies) | undefined) => {
    let opens = -1;
    let decisions: string[] = [];
    await run(signed(t, 'pilot', 'real'), true, undefined, async d => {
      // 11:00 in New York is 16:00 in London in December; the fire's own bar has closed by 16:05.
      d.setNow('2026-12-07T16:05:00.000Z');
      await d.tick();
      assert.equal(waiting(d).length, 1, 'the fire asked for one approval');
      const [request] = waiting(d);
      assert.match(request.decision!, new RegExp(`via ${NAMED}$`));
      // The approval row says which strategy and trial it was asked for, so two trials' requests differ.
      const drawn = await approvalsDrawn(t, d.service.getState());
      assert.match(drawn, /Buy on signal <span class="mono">breakout-20@1#aaaaaaaaaaaa<\/span>/);
      assert.deepEqual(d.service.decideApproval(request.id, request.token!, true, 'dashboard'), { ok: true });
      if (replacement) d.setApproved(replacement);
      d.setNow('2026-12-07T16:05:40.000Z');
      await d.tick();
      opens = d.opens.length;
      decisions = waiting(d).map(a => a.decision ?? '');
    }, TWICE_DAILY);
    return { opens, decisions };
  };
  assert.equal((await resumeWith(undefined)).opens, 1);
  const otherTrial = await resumeWith(signedReused(t));
  assert.equal(otherTrial.opens, 0);
  const planOnly = await resumeWith(() => ({ strategies: [], problem: null }));
  assert.equal(planOnly.opens, 0);
});

// The page's own script, run on a stand-in document, draws the approvals a Real engine is waiting on.
async function approvalsDrawn(t: { after(fn: () => void): void }, state: unknown): Promise<string> {
  const dashboard = createDashboardServer({ getState: () => ({}) } as never, { environment: 'real' });
  const { port } = await dashboard.listen(0);
  t.after(() => dashboard.close());
  const page = await fetch(`http://127.0.0.1:${port}/`).then(res => res.text());
  const script = /<script>([\s\S]*?)<\/script>/.exec(page)![1];
  const elements = new Map<string, Record<string, unknown>>();
  const element = (id: string): Record<string, unknown> => {
    if (!elements.has(id)) elements.set(id, new Proxy({ innerHTML: '', textContent: '' } as Record<string, unknown>, { get: (target, key) => key in target ? target[key as string] : () => ({}) }));
    return elements.get(id)!;
  };
  const context = createContext({ document: { getElementById: element, querySelectorAll: () => [], addEventListener() {} }, fetch: async () => ({ ok: false }), setInterval() {}, setTimeout() {}, window: {}, location: { search: '' }, console });
  runInContext(`${script}\nglobalThis.draw = render;`, context);
  (context as { draw(state: unknown): void }).draw(state);
  return String(element('approvals-container').innerHTML);
}
