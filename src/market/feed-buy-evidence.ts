import { CHART_SCREEN_MAX_AGE_MS } from '../risk/engine.ts';
import type { NewsItem } from '../risk/engine.ts';
import { londonDate } from '../risk/store.ts';
import { isFeedPlan } from '../planner/feed-plan-proof.ts';
import { isRestoredFeedPlan } from './feed-plan-receipts.ts';
import type { SessionPlan } from '../planner/schema.ts';
import { TIINGO_PRODUCTS } from './clearance.ts';
import type { FeedDataset } from './clearance.ts';
import { buildFeedSnapshot, eligiblePublicFilings } from './feed-snapshot.ts';
import type { MarketStore } from './store.ts';
import { feedChartInput } from './feed-screen-input.ts';
import type { openTiingoStore } from './tiingo-store.ts';
import type { openFeedScreenStore } from './feed-screen-store.ts';

const score = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

export function feedBuyEvidence(input: {
  store: ReturnType<typeof openTiingoStore>;
  publicStore: MarketStore;
  expectedCik?: number;
  screens: ReturnType<typeof openFeedScreenStore>;
  plan: SessionPlan;
  planSeq: number;
  generation: string;
  symbol: string;
  now: Date;
  barEnd: Date;
  fixedBar?: boolean;
}) {
  const { store, screens, plan, planSeq, generation, symbol, now, barEnd } = input;
  const provenance = plan.marketProvenance;
  if (!(isFeedPlan(plan) || isRestoredFeedPlan(plan)) || plan.market !== 'us' || plan.date !== londonDate(now) || !Number.isSafeInteger(planSeq) || planSeq <= 0 ||
      !generation || provenance?.source !== 'tiingo' || provenance.generation !== generation || !provenance.planId || !plan.stocks[symbol] ||
      !(Object.keys(TIINGO_PRODUCTS) as FeedDataset[]).every(dataset => provenance.datasets.includes(dataset) && provenance.products?.[dataset] === TIINGO_PRODUCTS[dataset])) return null;
  const snapshot = buildFeedSnapshot(store, symbol, now, barEnd, input.fixedBar, input.publicStore);
  if (!snapshot.ready || !snapshot.news) return null;
  const chart = screens.chart(generation, provenance.planId, planSeq, symbol, snapshot.pricedAt);
  const chartTime = chart ? Date.parse(chart.screenedAt) : NaN;
  const age = now.getTime() - chartTime;
  if (!chart || !Number.isFinite(chartTime) || age < 0 || age >= CHART_SCREEN_MAX_AGE_MS || !score(chart.result.entryMatch) || !score(chart.result.invalidated) ||
      JSON.stringify(chart.input) !== JSON.stringify(feedChartInput(snapshot, plan, generation))) return null;
  const news: NewsItem[] = [];
  for (const article of [...snapshot.news, ...eligiblePublicFilings(snapshot, input.expectedCik)]) {
    const screened = screens.news(generation, provenance.planId, planSeq, symbol, article.id, article.observedAt);
    const screenedAt = screened ? Date.parse(screened.screenedAt) : NaN;
    if (!screened || !Number.isFinite(screenedAt) || screenedAt > now.getTime() || screenedAt < Date.parse(article.publishedAt)) return null;
    const result = screened.result;
    const agreed = result.tickerForward === result.tickerReversed;
    const expected = agreed && result.tickerForward === symbol ? symbol : 'none';
    if (![result.tickerForward, result.tickerReversed].every(ticker => ticker === symbol || ticker === 'none') || result.ticker !== expected || result.tickerAgreed !== agreed || !score(result.contradicts) || !score(result.promo)) return null;
    if (expected === symbol) news.push({ at: screened.screenedAt, contradicts: result.contradicts, promotional: result.promo });
  }
  return { snapshot, news, chart: { screenedAt: chart.screenedAt, entryMatch: chart.result.entryMatch, invalidated: chart.result.invalidated } };
}
