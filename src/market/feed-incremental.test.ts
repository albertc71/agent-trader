import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pollFeedStock } from './feed-poller.ts';
import { createTiingo } from './tiingo.ts';
import { openTiingoStore } from './tiingo-store.ts';

test('approved licensed-feed plan: repeated polling refreshes a bounded overlap without duplicating unchanged bars', async () => {
  let at = '2026-12-07T14:35:00.000Z';
  const starts: string[] = [];
  const feed = createTiingo({ key: 'generated', now: () => new Date(at), getJson: async url => {
    starts.push(url.searchParams.get('startDate')!);
    return [{ date: '2026-12-07T14:30:00.000Z', open: 100, high: 102, low: 99, close: 101, volume: 500 }];
  } });
  const store = openTiingoStore(':memory:');
  try {
    await pollFeedStock(feed, store, { symbol: 'ACME', market: 'US' }, () => new Date(at), ['five-minute-bars']);
    at = '2026-12-07T14:40:00.000Z';
    await pollFeedStock(feed, store, { symbol: 'ACME', market: 'US' }, () => new Date(at), ['five-minute-bars']);
    assert.deepEqual(starts, ['2026-10-18', '2026-12-05']);
    assert.equal(store.bars('ACME', '5min').length, 1);
    assert.equal(store.latestDatasetRead('ACME', 'five-minute-bars', at), at);
  } finally { store.close(); }
});
