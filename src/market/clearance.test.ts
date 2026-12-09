import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requireClearance, TIINGO_PRODUCTS } from './clearance.ts';
import type { Clearance, Deployment, FeedDataset } from './clearance.ts';

const destination: Deployment = { provider: 'example', endpoint: 'https://example.invalid/v1', accountType: 'personal', accountEvidence: 'Generated account proof', model: 'example-model' };
const evidence = 'Written provider clearance for this generated example';
const datasets: FeedDataset[] = ['five-minute-bars', 'daily-bars', 'latest-price', 'company-news'];

test('approved licensed-feed plan: every dataset requires written clearance for the exact deployment', () => {
  const clearances: Clearance[] = datasets.map(dataset => ({ ...destination, dataset, product: TIINGO_PRODUCTS[dataset], evidence }));
  assert.doesNotThrow(() => requireClearance(destination, datasets, clearances));
  assert.throws(() => requireClearance(destination, datasets));
  assert.throws(() => requireClearance(destination, [], clearances));
  for (const dataset of datasets) {
    assert.throws(() => requireClearance(destination, [dataset], clearances.filter(row => row.dataset !== dataset)));
    assert.throws(() => requireClearance(destination, [dataset], [{ ...destination, dataset, product: TIINGO_PRODUCTS[dataset], evidence: ' ' }]));
    assert.throws(() => requireClearance(destination, [dataset], [{ ...destination, dataset, product: 'different-product', evidence }]));
  }
  for (const key of ['provider', 'endpoint', 'accountType', 'accountEvidence', 'model'] as const) {
    assert.throws(() => requireClearance({ ...destination, [key]: `${destination[key]}-other` }, datasets, clearances));
  }
});
