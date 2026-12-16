import type { ChartScreenInput, NewsScreenInput } from '../jev/client.ts';
import type { SessionPlan } from '../planner/schema.ts';
import { isFeedPlan } from '../planner/feed-plan-proof.ts';
import { isRestoredFeedPlan } from './feed-plan-receipts.ts';
import { isVerifiedPositionThesis } from './feed-screen-store.ts';
import { londonDate } from '../risk/store.ts';
import { ageBucket, ageMinutes } from './buckets.ts';
import { TIINGO_PRODUCTS } from './clearance.ts';
import type { FeedDataset } from './clearance.ts';
import { isFeedSnapshot } from './feed-snapshot.ts';
import type { buildFeedSnapshot } from './feed-snapshot.ts';

const newsInputs = new WeakMap<object, { generation: string; planId: string; symbol: string; id: string; observedAt: string }>();
const chartInputs = new WeakMap<object, { generation: string; planId: string; symbol: string; barEnd: string }>();
type FeedSnapshot = ReturnType<typeof buildFeedSnapshot>;

function freezeTree(value: unknown): void {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) freezeTree(child);
  Object.freeze(value);
}

function entryFor(snapshot: FeedSnapshot, plan: SessionPlan, generation: string, requireChart: boolean, requireNews = true) {
  const provenance = plan.marketProvenance;
  if (!isFeedSnapshot(snapshot) || !(isFeedPlan(plan) || isRestoredFeedPlan(plan)) || (requireChart && !snapshot.ready) || (requireNews && !snapshot.news) || !generation.trim() || plan.market !== 'us' || plan.date !== londonDate(new Date(snapshot.at)) || provenance?.source !== 'tiingo' || provenance.generation !== generation || !provenance.planId ||
      !(Object.keys(TIINGO_PRODUCTS) as FeedDataset[]).every(dataset => provenance.datasets.includes(dataset) && provenance.products?.[dataset] === TIINGO_PRODUCTS[dataset])) {
    throw new Error('Feed screening requires a current source-matched plan and snapshot');
  }
  const entry = plan.stocks[snapshot.symbol];
  if (!entry) throw new Error('The feed plan has no entry for this stock');
  return entry;
}

export function feedNewsInput(snapshot: FeedSnapshot, plan: SessionPlan, generation: string, newsId: string): NewsScreenInput {
  const entry = entryFor(snapshot, plan, generation, false);
  const item = snapshot.news!.find(news => news.id === newsId);
  if (!item) throw new Error('The feed snapshot has no such news item');
  const minutes = ageMinutes(item.publishedAt, new Date(snapshot.at));
  const input: NewsScreenInput = {
    item: { headline: item.headline, summary: item.description, publisher: 'Tiingo', source: 'tiingo', ageMinutes: minutes, ageBucket: ageBucket(minutes) },
    watchlist: [snapshot.symbol], theses: { [snapshot.symbol]: entry.thesis },
  };
  freezeTree(input);
  newsInputs.set(input, Object.freeze({ generation, planId: plan.marketProvenance!.planId!, symbol: snapshot.symbol, id: item.id, observedAt: item.observedAt }));
  return input;
}

export function feedPositionNewsInput(snapshot: FeedSnapshot, thesis: unknown, generation: string, newsId: string): NewsScreenInput {
  if (!isFeedSnapshot(snapshot) || !isVerifiedPositionThesis(thesis) || thesis.generation !== generation || thesis.symbol !== snapshot.symbol || thesis.day !== londonDate(new Date(snapshot.at)) || !snapshot.news) throw new Error('Feed news requires a current position thesis');
  const item = snapshot.news.find(news => news.id === newsId);
  if (!item) throw new Error('The feed snapshot has no such news item');
  const minutes = ageMinutes(item.publishedAt, new Date(snapshot.at));
  const input: NewsScreenInput = {
    item: { headline: item.headline, summary: item.description, publisher: 'Tiingo', source: 'tiingo', ageMinutes: minutes, ageBucket: ageBucket(minutes) },
    watchlist: [snapshot.symbol], theses: { [snapshot.symbol]: thesis.thesis },
  };
  freezeTree(input);
  newsInputs.set(input, Object.freeze({ generation, planId: thesis.planId, symbol: snapshot.symbol, id: item.id, observedAt: item.observedAt }));
  return input;
}

export function feedFilingInput(snapshot: FeedSnapshot, source: SessionPlan | unknown, generation: string, accession: string, expectedCik: number): NewsScreenInput {
  if (!isFeedSnapshot(snapshot)) throw new Error('Public filing requires a verified snapshot');
  let thesis: string, planId: string;
  if (isFeedPlan(source) || isRestoredFeedPlan(source)) {
    thesis = entryFor(snapshot, source, generation, false, false).thesis;
    planId = source.marketProvenance!.planId!;
  } else if (isVerifiedPositionThesis(source) && source.generation === generation && source.symbol === snapshot.symbol && source.day === londonDate(new Date(snapshot.at))) {
    thesis = source.thesis;
    planId = source.planId;
  } else throw new Error('Public filing requires a current verified thesis');
  const item = snapshot.filings.find(filing => filing.accession === accession && filing.cik === expectedCik);
  const publishedAt = item ? item.acceptedAt ?? `${item.filedOn}T00:00:00.000Z` : '';
  const age = Date.parse(snapshot.at) - Date.parse(publishedAt);
  if (!item || !Number.isFinite(age) || age < 0) throw new Error('Public filing has no current disclosure');
  const minutes = ageMinutes(publishedAt, new Date(snapshot.at));
  const input: NewsScreenInput = {
    item: { headline: item.headline, summary: item.description, publisher: 'SEC EDGAR', source: 'sec', ageMinutes: minutes, ageBucket: ageBucket(minutes) },
    watchlist: [snapshot.symbol], theses: { [snapshot.symbol]: thesis },
  };
  freezeTree(input);
  newsInputs.set(input, Object.freeze({ generation, planId, symbol: snapshot.symbol, id: `sec:${item.accession}`, observedAt: item.observedAt }));
  return input;
}

export function feedChartInput(snapshot: FeedSnapshot, plan: SessionPlan, generation: string): ChartScreenInput {
  const entry = entryFor(snapshot, plan, generation, true);
  const input: ChartScreenInput = { symbol: snapshot.symbol, buckets: { ...snapshot.buckets }, entry: entry.entryCondition, invalidation: entry.invalidation };
  freezeTree(input);
  chartInputs.set(input, Object.freeze({ generation, planId: plan.marketProvenance!.planId!, symbol: snapshot.symbol, barEnd: snapshot.pricedAt }));
  return input;
}

export function feedNewsGeneration(input: NewsScreenInput): string | undefined { return newsInputs.get(input)?.generation; }
export function feedChartGeneration(input: ChartScreenInput): string | undefined { return chartInputs.get(input)?.generation; }
export function feedNewsOrigin(input: NewsScreenInput) { return newsInputs.get(input); }
export function feedChartOrigin(input: ChartScreenInput) { return chartInputs.get(input); }
