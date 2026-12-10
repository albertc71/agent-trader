import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pollFeedStock } from './feed-poller.ts';
import { createTiingo } from './tiingo.ts';
import { openTiingoStore } from './tiingo-store.ts';

test('approved licensed-feed plan: poll the four datasets without a broker or credential in the address', async () => {
  const at = '2026-12-07T14:35:00.000Z';
  const urls: string[] = [];
  const feed = createTiingo({ key: 'stand-in-key', now: () => new Date(at), getJson: async (url) => {
    urls.push(url.toString());
    if (url.pathname === '/tiingo/news') return [];
    if (url.pathname === '/tiingo/equity/intraday/ACME') return [{ ticker: 'ACME', tngoLast: 101, timestamp: at }];
    return [{ date: '2026-12-07T14:30:00.000Z', open: 100, high: 102, low: 99, close: 101, volume: 500 }];
  } });
  const store = openTiingoStore(':memory:');
  try {
    const result = await pollFeedStock(feed, store, { symbol: 'ACME', market: 'US' }, () => new Date(at));
    assert.deepEqual(result, { 'daily-bars': true, 'five-minute-bars': true, 'latest-price': true, 'company-news': true });
    assert.equal(urls.length, 4);
    assert.ok(urls.every(url => !url.includes('stand-in-key')));
    assert.equal(store.priceAt('ACME', at)?.price, 101);
    assert.equal(store.latestNewsRead('ACME', at), at);
  } finally { store.close(); }
});

test('approved licensed-feed plan: a failed dataset is not reported as a successful empty read', async () => {
  const at = '2026-12-07T14:35:00.000Z';
  const feed = createTiingo({ key: 'stand-in-key', now: () => new Date(at), getJson: async (url) => {
    if (url.pathname === '/tiingo/news') throw new Error('unavailable');
    if (url.pathname === '/tiingo/equity/intraday/ACME') return [{ ticker: 'ACME', tngoLast: 101, timestamp: at }];
    return [{ date: '2026-12-07T14:30:00.000Z', open: 100, high: 102, low: 99, close: 101, volume: 500 }];
  } });
  const store = openTiingoStore(':memory:');
  try {
    const result = await pollFeedStock(feed, store, { symbol: 'ACME', market: 'US' }, () => new Date(at));
    assert.equal(result['company-news'], false);
    assert.equal(store.latestNewsRead('ACME', at), null);
    assert.equal(result['latest-price'], true);
  } finally { store.close(); }
});
