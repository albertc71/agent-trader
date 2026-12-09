import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFeedScheduler } from './feed-scheduler.ts';
import { createTiingo } from './tiingo.ts';
import { openTiingoStore } from './tiingo-store.ts';

test('approved licensed-feed plan: US feed polling refreshes quotes more often than bars and never polls London', async () => {
  let time = Date.parse('2026-12-07T14:35:00Z');
  const paths: string[] = [];
  const now = () => new Date(time);
  const feed = createTiingo({ key: 'stand-in-key', now, getJson: async url => {
    paths.push(`${url.pathname}${url.searchParams.has('resampleFreq') ? '?intraday' : ''}`);
    if (url.pathname === '/tiingo/news') return [];
    if (url.pathname === '/tiingo/equity/intraday/ACME') return [{ ticker: 'ACME', tngoLast: 101, timestamp: now().toISOString() }];
    return [{ date: '2026-12-07T14:30:00Z', open: 100, high: 102, low: 99, close: 101, volume: 500 }];
  } });
  const store = openTiingoStore(':memory:');
  const scheduler = createFeedScheduler({ feed, store, now, stocks: [{ symbol: 'ACME', market: 'US' }, { symbol: 'VOD.L', market: 'UK' }] });
  try {
    await scheduler.runDue();
    assert.equal(paths.length, 4);
    await scheduler.runDue();
    assert.equal(paths.length, 4);
    time += 30_000;
    await scheduler.runDue();
    assert.deepEqual(paths.slice(4), ['/tiingo/equity/intraday/ACME']);
    time += 4 * 60_000 + 30_000;
    await scheduler.runDue();
    assert.equal(paths.length, 8);
    assert.equal(paths.filter(path => path.startsWith('/tiingo/daily/')).length, 1);
    assert.ok(paths.every(path => !path.includes('VOD')));
  } finally { await scheduler.drain(); store.close(); }
});
