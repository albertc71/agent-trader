export type FeedDataset = 'five-minute-bars' | 'daily-bars' | 'latest-price' | 'company-news';

export const TIINGO_PRODUCTS: Readonly<Record<FeedDataset, string>> = Object.freeze({
  'five-minute-bars': 'tiingo-24x5-consolidated',
  'latest-price': 'tiingo-24x5-consolidated',
  'daily-bars': 'tiingo-eod-composite',
  'company-news': 'tiingo-news',
});

export interface Deployment {
  provider: string;
  endpoint: string;
  accountType: string;
  model: string;
  accountEvidence: string;
}

export class FeedClearanceError extends Error {}

export function isFeedClearanceError(error: unknown): boolean {
  const seen = new Set<unknown>();
  while (error && typeof error === 'object' && !seen.has(error)) {
    if (error instanceof FeedClearanceError) return true;
    seen.add(error);
    error = (error as { cause?: unknown }).cause;
  }
  return false;
}

export interface Clearance extends Deployment {
  dataset: FeedDataset;
  product: string;
  evidence: string;
}

// No deployment is cleared until written evidence is committed for that exact dataset and destination.
export const CLEARED_DEPLOYMENTS: readonly Clearance[] = Object.freeze([]);

export function requireClearance(destination: Deployment, datasets: readonly FeedDataset[], clearances: readonly Clearance[] = CLEARED_DEPLOYMENTS): void {
  if (datasets.length === 0) throw new FeedClearanceError('Feed datasets are required');
  for (const dataset of datasets) {
    if (!clearances.some(entry => entry.dataset === dataset && entry.product === TIINGO_PRODUCTS[dataset] && entry.provider === destination.provider &&
      entry.endpoint === destination.endpoint && entry.accountType === destination.accountType &&
      entry.model === destination.model && entry.accountEvidence === destination.accountEvidence && entry.accountEvidence.trim().length > 0 && entry.evidence.trim().length > 0)) {
      throw new FeedClearanceError(`Feed destination is not cleared for ${dataset}`);
    }
  }
}
