import type { RiskConfig } from '../risk/config.ts';
import type { AccountInputs, NewsItem, Proposal, StockInputs } from '../risk/engine.ts';
import { londonDate } from '../risk/store.ts';
import type { Snapshot } from '../market/snapshot.ts';
import type { EntryCondition, SessionPlan } from '../planner/schema.ts';
import type { WatchedStock } from '../watchlist.ts';

// Evaluates the three-way buy agreement (plan permits, code chart condition holds, Jev go)
// and sizes proposals as conviction * perStockPct (5%) of equity.

export function evaluateChartCondition(entryCondition: EntryCondition, snapshot: Pick<Snapshot, 'buckets' | 'indicators'> | null): boolean {
  const b = snapshot?.buckets;
  const ind = snapshot?.indicators;
  if (!b || !ind) return false;
  switch (entryCondition) {
    case 'breakout_above_prior_high':
      return b.priorHigh === 'above prior-day high';
    case 'pullback_to_20_avg':
      return b.average20 === 'near 20-day average' && b.trend === '20-day average above 50-day average';
    case 'gap_holding_after_30_minutes':
      return ind.minutesSinceOpen !== null && ind.minutesSinceOpen >= 30 && b.gap === 'gap up holding after 30 minutes';
    case 'none':
      return false;
  }
}

// Conviction (0..1) times the stock's share of equity, floored to whole US cents. The share is the
// plan's positionSharePct when it gives one, never more than the per-stock cap (e.g. 5% of equity):
// the plan may size a stock below the cap but not above it.
export function sizeProposalCents(params: {
  equityCents: number;
  perStockPct: number;
  conviction: number;
  positionSharePct?: number | null;
  maxOrderCents?: number | null;
}): number {
  const { equityCents, perStockPct, conviction, positionSharePct, maxOrderCents } = params;
  if (!Number.isSafeInteger(equityCents) || equityCents <= 0) return 0;
  if (typeof perStockPct !== 'number' || !Number.isFinite(perStockPct) || perStockPct <= 0) return 0;
  if (typeof conviction !== 'number' || !Number.isFinite(conviction) || conviction <= 0) return 0;
  let sharePct = perStockPct;
  if (positionSharePct != null) {
    if (typeof positionSharePct !== 'number' || !Number.isFinite(positionSharePct) || positionSharePct <= 0) return 0;
    sharePct = Math.min(perStockPct, positionSharePct);
  }
  const clampedConviction = Math.min(1, conviction);
  const maxStockCents = Math.floor((equityCents * Math.round(sharePct * 100)) / 10_000);
  const sized = Math.floor(maxStockCents * clampedConviction);
  if (typeof maxOrderCents === 'number' && Number.isSafeInteger(maxOrderCents) && maxOrderCents > 0) {
    return Math.min(sized, maxOrderCents);
  }
  return sized;
}

export interface ChartScreenSummary {
  screenedAt: string;
  entryMatch: number;
  invalidated: number;
}

export type BuyCandidateDecision =
  | { propose: false; reason: string }
  | { propose: true; proposal: Proposal; conviction: number; entryCondition: EntryCondition; strategyId: string | null };

export function evaluateBuyCandidate(params: {
  stock: WatchedStock;
  plan: SessionPlan | null;
  snapshot: Pick<Snapshot, 'buckets' | 'indicators'> | null;
  chartScreen: ChartScreenSummary | null;
  news: NewsItem[];
  account: AccountInputs;
  stockInputs: StockInputs;
  riskConfig: RiskConfig;
  now: Date;
  maxOrderCents?: number | null;
  // An approved strategy, at a ladder stage that trades this account, whose entry rule holds for the
  // stock now. Its signed rule replaces the plan's named chart condition, so `chartScreen` must be the
  // screen of that rule; the plan must still rate the stock a buy, and the Jev screen, the news block
  // and every risk gate still apply.
  registryStrategyId?: string | null;
  // Practice buys require a fresh Jev screen and news check; code-driven approved Codex plan buys omit Jev.
  requireJevScreen?: boolean;
}): BuyCandidateDecision {
  const { stock, plan, snapshot, chartScreen, news, account, stockInputs, riskConfig, now, maxOrderCents } = params;
  const registryStrategyId = params.registryStrategyId ?? null;
  const requireJevScreen = params.requireJevScreen !== false;
  const today = londonDate(now);

  if (!plan || plan.date !== today || plan.market !== (stock.market === 'UK' ? 'uk' : 'us')) {
    return { propose: false, reason: 'No session plan for today' };
  }

  const planned = plan.stocks[stock.symbol];
  if (!planned) {
    return { propose: false, reason: `${stock.symbol} not in session plan` };
  }
  if (!riskConfig.buyRatings.includes(planned.rating)) {
    return { propose: false, reason: `Plan rating is ${planned.rating}` };
  }
  if (registryStrategyId === null && planned.entryCondition === 'none') {
    return { propose: false, reason: 'Plan entryCondition is none' };
  }
  if (!(planned.conviction > 0)) {
    return { propose: false, reason: 'Plan conviction is not positive' };
  }

  if (registryStrategyId === null && !evaluateChartCondition(planned.entryCondition, snapshot)) {
    return { propose: false, reason: `Chart condition ${planned.entryCondition} is not met` };
  }

  if (requireJevScreen) {
    if (!chartScreen) {
      return { propose: false, reason: 'No fresh Jev chart screen' };
    }
    if (chartScreen.entryMatch < riskConfig.entryMatchMin) {
      return { propose: false, reason: `Jev entry_match ${chartScreen.entryMatch.toFixed(2)} < ${riskConfig.entryMatchMin}` };
    }
    if (chartScreen.invalidated > riskConfig.invalidatedMax) {
      return { propose: false, reason: `Jev invalidated ${chartScreen.invalidated.toFixed(2)} > ${riskConfig.invalidatedMax}` };
    }

    const cutoffMs = now.getTime() - riskConfig.newsBlockMinutes * 60_000;
    const blockedNews = news.some(item => {
      const atMs = Date.parse(item.at);
      return Number.isFinite(atMs) && atMs >= cutoffMs &&
        (item.contradicts >= riskConfig.newsBlockScore || item.promotional >= riskConfig.newsBlockScore);
    });
    if (blockedNews) {
      return { propose: false, reason: 'Blocked by recent contradicting or promotional news' };
    }
  }

  if (!stockInputs.quote || !(stockInputs.quote.ask > 0)) {
    return { propose: false, reason: 'No usable ask quote' };
  }

  const notionalCents = sizeProposalCents({
    equityCents: account.equityCents,
    perStockPct: riskConfig.perStockPct,
    conviction: planned.conviction,
    positionSharePct: planned.positionSharePct,
    maxOrderCents,
  });
  if (notionalCents <= 0) {
    return { propose: false, reason: 'Sized notional is 0 cents' };
  }

  return {
    propose: true,
    conviction: planned.conviction,
    entryCondition: planned.entryCondition,
    strategyId: registryStrategyId,
    proposal: {
      side: 'buy',
      symbol: stock.symbol,
      instrument: stockInputs.instrument,
      notionalCents,
      limitRate: stockInputs.quote.ask,
    },
  };
}
