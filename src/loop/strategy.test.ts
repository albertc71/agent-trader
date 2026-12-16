import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_CONFIG_PATH, loadRiskConfig, RATINGS } from '../risk/config.ts';
import type { AccountInputs, StockInputs } from '../risk/engine.ts';
import type { Snapshot } from '../market/snapshot.ts';
import { ENTRY_CONDITIONS } from '../planner/schema.ts';
import type { EntryCondition, SessionPlan } from '../planner/schema.ts';
import { evaluateBuyCandidate, evaluateChartCondition, sizeProposalCents } from './strategy.ts';
import { approvedPlanBuy } from './approved-plan-buy.ts';
import { livePlanGate } from '../real/session-plan.ts';
import { openRealStore } from '../real/store.ts';
import { openPlannerStore } from '../planner/store.ts';

const riskConfig = loadRiskConfig(DEFAULT_CONFIG_PATH);

function makeSnapshot(overrides: Partial<NonNullable<Snapshot['buckets']>> = {}, minutesSinceOpen: number | null = 45): Snapshot {
  return {
    symbol: 'AAPL',
    market: 'US',
    at: '2026-12-07T15:00:00.000Z',
    instrumentId: 1001,
    session: 'open',
    indicators: {
      price: 205,
      priorClose: 200,
      priorHigh: 204,
      priorLow: 198,
      average20: 199,
      average50: 192,
      atr14: 4,
      dayMovePct: 2.5,
      dayMoveAtr: 1.25,
      gapAtr: 0.75,
      sessionOpen: 203,
      sessionHigh: 206,
      sessionLow: 201,
      sessionToday: true,
      sessionComplete: true,
      minutesSinceOpen,
      volumeRatio: 1.2,
      volumeToday: 120_000,
      averageVolume20: 100_000,
      completedDays: 20,
      volumeDays: 20,
    },
    buckets: {
      session: 'market open',
      quote: 'quote fresh',
      priorHigh: 'above prior-day high',
      priorLow: 'above prior-day low',
      average20: 'above 20-day average',
      average50: 'above 50-day average',
      trend: '20-day average above 50-day average',
      dayMove: 'up sharply on the day',
      gap: 'gap up holding after 30 minutes',
      volume: 'volume about usual',
      volatility: 'normal volatility',
      ...overrides,
    },
    news: [],
    filings: [],
  };
}

function makePlan(entryCondition: EntryCondition, rating: (typeof RATINGS)[number] = 'Buy', conviction = 0.8): SessionPlan {
  return {
    version: 'tradingagents-v0.7.1',
    date: '2026-12-07',
    market: 'us',
    generatedAt: '2026-12-07T14:05:00.000Z',
    trigger: 'scheduled',
    mode: 'claude-cli',
    marketView: 'Constructive US session',
    noTradeReasons: [],
    stocks: {
      AAPL: {
        symbol: 'AAPL',
        rating,
        conviction,
        thesis: 'Breakout above prior-day high on steady volume',
        entryCondition,
        invalidation: 'Drop below 20-day average',
        positionSharePct: rating === 'Buy' || rating === 'Overweight' ? 4 : 0,
      },
    },
    ratings: { AAPL: rating },
    usage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0, calls: 0 },
  };
}

const account: AccountInputs = {
  at: '2026-12-07T15:00:00.000Z',
  equityCents: 1_000_000,
  cashCents: 1_000_000,
  heldOrders: [],
  positions: [],
};

const stockInputs: StockInputs = {
  symbol: 'AAPL',
  instrument: 'etoro:1001',
  exchangeOpen: true,
  currentlyTradable: true,
  quote: { instrument: 'etoro:1001', ask: 205, bid: 204.9, at: '2026-12-07T14:59:50.000Z' },
  usdPerQuoteUnit: 1,
  eligibility: { instrument: 'etoro:1001', minimumCents: 1000, maxUnits: 1000, fractionalUnits: true },
  chartCondition: true,
  entryMatch: 0.9,
  invalidated: 0.1,
  chartScreenedAt: '2026-12-07T14:58:00.000Z',
  news: [],
};

// AGT-257 Part 6: the approved plan sets the limits, but a fresh code chart must independently qualify the buy.
test('A live plan candidate keeps its own identity and requires a matching code chart', t => {
  const plans = openPlannerStore(':memory:');
  const approvals = openRealStore(':memory:');
  t.after(() => { plans.close(); approvals.close(); });
  const plan: SessionPlan = { ...makePlan('breakout_above_prior_high'), mode: 'providers', liveCodexDraft: '4e76dbb1-d480-43c1-9a47-2196fd80f3cc' };
  const planSeq = plans.savePlan(plan);
  let at = new Date('2026-12-07T14:25:00.000Z');
  let current = makeSnapshot();
  const gate = livePlanGate(plans, approvals, () => at);
  const id = gate.review('us')!.review.id;
  assert.equal(gate.approve('us', id), true);
  at = new Date('2026-12-07T15:00:00.000Z');
  const input = { gate, stock: { symbol: 'AAPL', market: 'US' as const }, planSeq, snapshot: current, latestChart: () => current,
    account, marketInput: stockInputs, risk: riskConfig, maxOrderCents: 4000 };
  const idea = approvedPlanBuy(input);
  assert.deepEqual(idea?.proposal, { side: 'buy', symbol: 'AAPL', instrument: 'etoro:1001', notionalCents: 4000, limitRate: 205 });
  assert.equal(idea?.source.planId, id);
  assert.equal(idea?.source.verify(), true);
  current = makeSnapshot({ priorHigh: 'below prior-day high' });
  assert.equal(idea?.source.verify(), false);
  assert.equal(approvedPlanBuy({ ...input, snapshot: current }), null);
  const nextSeq = plans.savePlan({ ...plan, marketView: 'Different draft' });
  assert.equal(approvedPlanBuy({ ...input, planSeq: nextSeq }), null);
});

test('Spec sizer: conviction times 5% per-stock cap', () => {
  assert.equal(sizeProposalCents({ equityCents: 1_000_000, perStockPct: 5, conviction: 1 }), 50_000);
  assert.equal(sizeProposalCents({ equityCents: 1_000_000, perStockPct: 5, conviction: 0.6 }), 30_000);
  assert.equal(sizeProposalCents({ equityCents: 1_000_000, perStockPct: 5, conviction: 1.5 }), 50_000);
  assert.equal(sizeProposalCents({ equityCents: 1_000_000, perStockPct: 5, conviction: 0 }), 0);
  assert.equal(sizeProposalCents({ equityCents: 1_000_000, perStockPct: 5, conviction: -0.5 }), 0);
  assert.equal(sizeProposalCents({ equityCents: 1_000_000, perStockPct: 5, conviction: 0.8, maxOrderCents: 1_000 }), 1_000);
  assert.equal(sizeProposalCents({ equityCents: 1_000_000, perStockPct: 5, conviction: 0.1, maxOrderCents: 10_000 }), 5_000);
});

// Intent (Phase 0: fix the dead positionSharePct): the plan's share sizes the buy, capped at perStockPct.
test('Spec sizer: the plan positionSharePct sizes below the per-stock cap, never above it, and 0 means no buy', () => {
  // US$10,000 equity: a 2.5% share at conviction 0.8 is 250.00 x 0.8 = 200.00.
  assert.equal(sizeProposalCents({ equityCents: 1_000_000, perStockPct: 5, conviction: 0.8, positionSharePct: 2.5 }), 20_000);
  // A share above the 5% cap is held to 500.00 x 0.8 = 400.00.
  assert.equal(sizeProposalCents({ equityCents: 1_000_000, perStockPct: 5, conviction: 0.8, positionSharePct: 7 }), 40_000);
  assert.equal(sizeProposalCents({ equityCents: 1_000_000, perStockPct: 5, conviction: 0.8, positionSharePct: 0 }), 0);
});

test('Spec chart conditions: matches each EntryCondition against code buckets', () => {
  assert.equal(evaluateChartCondition('breakout_above_prior_high', makeSnapshot({ priorHigh: 'above prior-day high' })), true);
  assert.equal(evaluateChartCondition('breakout_above_prior_high', makeSnapshot({ priorHigh: 'below prior-day high' })), false);
  assert.equal(evaluateChartCondition('pullback_to_20_avg', makeSnapshot({ average20: 'near 20-day average', trend: '20-day average above 50-day average' })), true);
  assert.equal(evaluateChartCondition('pullback_to_20_avg', makeSnapshot({ average20: 'near 20-day average', trend: '20-day average at or below 50-day average' })), false);
  assert.equal(evaluateChartCondition('gap_holding_after_30_minutes', makeSnapshot({ gap: 'gap up holding after 30 minutes' }, 35)), true);
  assert.equal(evaluateChartCondition('gap_holding_after_30_minutes', makeSnapshot({ gap: 'gap up holding after 30 minutes' }, 20)), false);
  assert.equal(evaluateChartCondition('none', makeSnapshot()), false);
});

test('Formal verification (bounded, all 5 ratings x 4 entryConditions x 2 chartStates x 3 jevStates x 2 newsStates = 240 cases): buy proposed only on full 3-way agreement and capped at 5%', () => {
  const now = new Date('2026-12-07T15:00:00.000Z');
  const chartStates = [true, false];
  const jevStates = [
    { screenedAt: '2026-12-07T14:58:00.000Z', entryMatch: 0.85, invalidated: 0.1 },
    { screenedAt: '2026-12-07T14:58:00.000Z', entryMatch: 0.79, invalidated: 0.1 },
    { screenedAt: '2026-12-07T14:58:00.000Z', entryMatch: 0.9, invalidated: 0.31 },
  ];
  const newsStates = [
    [],
    [{ at: '2026-12-07T14:50:00.000Z', contradicts: 0.75, promotional: 0.1 }],
  ];

  let cases = 0;
  for (const rating of RATINGS) {
    for (const entryCondition of ENTRY_CONDITIONS) {
      for (const chartOk of chartStates) {
        for (const jev of jevStates) {
          for (const news of newsStates) {
            cases++;
            const snapshot = chartOk
              ? makeSnapshot({
                  priorHigh: 'above prior-day high',
                  average20: 'near 20-day average',
                  trend: '20-day average above 50-day average',
                  gap: 'gap up holding after 30 minutes',
                }, 40)
              : makeSnapshot({
                  priorHigh: 'below prior-day high',
                  average20: 'far below 20-day average',
                  trend: '20-day average at or below 50-day average',
                  gap: 'gap up filled',
                }, 40);

            const decision = evaluateBuyCandidate({
              stock: { symbol: 'AAPL', market: 'US', cik: 320193 },
              plan: makePlan(entryCondition, rating, 0.75),
              snapshot,
              chartScreen: jev,
              news,
              account,
              stockInputs,
              riskConfig,
              now,
            });

            const expectedAllowed =
              (rating === 'Buy' || rating === 'Overweight') &&
              entryCondition !== 'none' &&
              chartOk &&
              jev.entryMatch >= riskConfig.entryMatchMin &&
              jev.invalidated <= riskConfig.invalidatedMax &&
              news.length === 0;

            assert.equal(decision.propose, expectedAllowed);
            if (decision.propose) {
              assert.ok(decision.proposal.notionalCents > 0);
              assert.ok(decision.proposal.notionalCents <= Math.floor(account.equityCents * riskConfig.perStockPct / 100));
            }
          }
        }
      }
    }
  }
  assert.equal(cases, 240);
});

// Intent: when a plan and a signed strategy disagree, the signed rule decides the chart; the plan's
// rating, the Jev screen of that rule and the news block still decide.
test('Registry strategy: its signed rule replaces the plan\'s chart condition; rating, Jev and news still decide', () => {
  const now = new Date('2026-12-07T15:00:00.000Z');
  const jev = { screenedAt: '2026-12-07T14:58:00.000Z', entryMatch: 0.9, invalidated: 0.1 };
  const base = { stock: { symbol: 'AAPL', market: 'US' as const, cik: 320193 }, snapshot: makeSnapshot({ priorHigh: 'below prior-day high' }), chartScreen: jev, news: [], account, stockInputs, riskConfig, now };
  const failing = evaluateBuyCandidate({ ...base, plan: makePlan('breakout_above_prior_high') });
  assert.deepEqual(failing, { propose: false, reason: 'Chart condition breakout_above_prior_high is not met' });

  const decision = evaluateBuyCandidate({ ...base, plan: makePlan('breakout_above_prior_high'), registryStrategyId: 'breakout-20@1' });
  assert.equal(decision.propose, true);
  if (decision.propose) assert.equal(decision.strategyId, 'breakout-20@1');
  // A plan that names no chart setup does not veto the signed one.
  assert.equal(evaluateBuyCandidate({ ...base, plan: makePlan('none'), registryStrategyId: 'breakout-20@1' }).propose, true);
  assert.deepEqual(evaluateBuyCandidate({ ...base, plan: makePlan('none') }), { propose: false, reason: 'Plan entryCondition is none' });

  assert.deepEqual(evaluateBuyCandidate({ ...base, plan: makePlan('pullback_to_20_avg', 'Hold'), registryStrategyId: 'breakout-20@1' }), { propose: false, reason: 'Plan rating is Hold' });
  assert.deepEqual(evaluateBuyCandidate({ ...base, plan: makePlan('pullback_to_20_avg'), chartScreen: null, registryStrategyId: 'breakout-20@1' }), { propose: false, reason: 'No fresh Jev chart screen' });
  assert.deepEqual(evaluateBuyCandidate({ ...base, plan: makePlan('pullback_to_20_avg'), chartScreen: { ...jev, entryMatch: 0.5 }, registryStrategyId: 'breakout-20@1' }),
    { propose: false, reason: `Jev entry_match 0.50 < ${riskConfig.entryMatchMin}` });
  assert.deepEqual(evaluateBuyCandidate({ ...base, plan: null, registryStrategyId: 'breakout-20@1' }), { propose: false, reason: 'No session plan for today' });
  const withNews = evaluateBuyCandidate({ ...base, plan: makePlan('pullback_to_20_avg'), news: [{ at: '2026-12-07T14:50:00.000Z', contradicts: 0.75, promotional: 0.1 }], registryStrategyId: 'breakout-20@1' });
  assert.deepEqual(withNews, { propose: false, reason: 'Blocked by recent contradicting or promotional news' });
});
