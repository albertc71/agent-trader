import test from 'node:test';
import assert from 'node:assert/strict';
import { isFreshIbkrAsk } from './quote-freshness.ts';

test('Approved offline paper plan: asks stay stale until source-time provenance is verified', () => {
  const now = Date.parse('2026-12-09T15:00:00Z');
  const ask = { marketDataType: 1, tickType: 2, ask: 200, sourceTimeMs: now - 59_999 };
  assert.equal(isFreshIbkrAsk(ask, now), false);
  assert.equal(isFreshIbkrAsk({ ...ask, sourceTimeMs: now - 60_000 }, now), false);
  assert.equal(isFreshIbkrAsk({ ...ask, sourceTimeMs: now + 1 }, now), false);
  assert.equal(isFreshIbkrAsk({ ...ask, sourceTimeMs: null }, now), false);
  for (const marketDataType of [null, 2, 3, 4]) assert.equal(isFreshIbkrAsk({ ...ask, marketDataType }, now), false);
  for (const tickType of [1, 66, 67, 68]) assert.equal(isFreshIbkrAsk({ ...ask, tickType }, now), false);
  for (const price of [0, -1, Number.NaN, Infinity]) assert.equal(isFreshIbkrAsk({ ...ask, ask: price }, now), false);
});
