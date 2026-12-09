import type { ChartScreenInput, NewsScreenInput } from '../jev/client.ts';
import type { SessionPlan } from '../planner/schema.ts';
import { isFeedPlan } from '../planner/agents.ts';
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

function entryFor(snapshot: FeedSnapshot, plan: SessionPlan, generation: string) {
  const provenance = plan.marketProvenance;
  if (!isFeedSnapshot(snapshot) || !isFeedPlan(plan) || !snapshot.ready || !snapshot.news || !generation.trim() || plan.market !== 'us' || plan.date !== londonDate(new Date(snapshot.at)) || provenance?.source !== 'tiingo' || provenance.generation !== generation || !provenance.planId ||
      !(Object.keys(TIINGO_PRODUCTS) as FeedDataset[]).every(dataset => provenance.datasets.includes(dataset) && provenance.products?.[dataset] === TIINGO_PRODUCTS[dataset])) {
    throw new Error('Feed screening requires a current source-matched plan and snapshot');
  }
  const entry = plan.stocks[snapshot.symbol];
  if (!entry) throw new Error('The feed plan has no entry for this stock');
  return entry;
}

export function feedNewsInput(snapshot: FeedSnapshot, plan: SessionPlan, generation: string, newsId: string): NewsScreenInput {
  const entry = entryFor(snapshot, plan, generation);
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

export function feedChartInput(snapshot: FeedSnapshot, plan: SessionPlan, generation: string): ChartScreenInput {
  const entry = entryFor(snapshot, plan, generation);
  const input: ChartScreenInput = { symbol: snapshot.symbol, buckets: { ...snapshot.buckets }, entry: entry.entryCondition, invalidation: entry.invalidation };
  freezeTree(input);
  chartInputs.set(input, Object.freeze({ generation, planId: plan.marketProvenance!.planId!, symbol: snapshot.symbol, barEnd: snapshot.pricedAt }));
  return input;
}

export function feedNewsGeneration(input: NewsScreenInput): string | undefined { return newsInputs.get(input)?.generation; }
export function feedChartGeneration(input: ChartScreenInput): string | undefined { return chartInputs.get(input)?.generation; }
export function feedNewsOrigin(input: NewsScreenInput) { return newsInputs.get(input); }
export function feedChartOrigin(input: ChartScreenInput) { return chartInputs.get(input); }
