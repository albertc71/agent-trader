import { feedChartOrigin, feedNewsOrigin } from '../market/feed-screen-input.ts';
import type { ChartScreenInput, JevScreener, NewsScreenInput } from './client.ts';

const licensedScreeners = new WeakSet<object>();
const licensedNewsResults = new WeakMap<object, NewsScreenInput>();
const licensedChartResults = new WeakMap<object, ChartScreenInput>();
export function markLicensedNews(result: object, input: NewsScreenInput): void { licensedNewsResults.set(result, input); }
export function markLicensedChart(result: object, input: ChartScreenInput): void { licensedChartResults.set(result, input); }
export function markLicensedScreener(result: object): void { licensedScreeners.add(result); }

export function isLicensedNewsResult(value: unknown, generation: string, planId: string, symbol: string, id: string, observedAt: string): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const input = licensedNewsResults.get(value);
  const origin = input && feedNewsOrigin(input);
  return !!origin && origin.generation === generation && origin.planId === planId && origin.symbol === symbol && origin.id === id && origin.observedAt === observedAt;
}
export function isLicensedChartResult(value: unknown, generation: string, planId: string, symbol: string, barEnd: string, input: ChartScreenInput): boolean {
  if (typeof value !== 'object' || value === null || licensedChartResults.get(value) !== input) return false;
  const origin = feedChartOrigin(input);
  return !!origin && origin.generation === generation && origin.planId === planId && origin.symbol === symbol && origin.barEnd === barEnd;
}
export function isLicensedJevScreener(value: unknown): value is JevScreener {
  return typeof value === 'object' && value !== null && licensedScreeners.has(value);
}
