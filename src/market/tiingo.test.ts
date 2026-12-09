import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyTiingoKey, createTiingo, readTiingoKey, TIINGO_KEY_ENTRY } from './tiingo.ts';

const from = new Date('2026-01-02T00:00:00Z');
const to = new Date('2026-01-03T00:00:00Z');
const stock = { symbol: 'AAPL', market: 'US' } as const;

test('approved licensed-feed plan: store and read the key under its Credential Manager entry without printing it', () => {
  const entries = new Map<string, string>();
  class Entry {
    service: string;
    account: string;
    constructor(service: string, account: string) { this.service = service; this.account = account; }
    getPassword() { return entries.get(`${this.service}/${this.account}`) ?? null; }
    setPassword(value: string) { entries.set(`${this.service}/${this.account}`, value); }
  }
  const result = copyTiingoKey(Entry, 'stand-in-key');
  assert.equal(result.code, 0);
  assert.equal(result.message.includes('stand-in-key'), false);
  assert.equal(entries.get(`agent-trader/${TIINGO_KEY_ENTRY}`), 'stand-in-key');
  assert.equal(readTiingoKey(Entry), 'stand-in-key');
});

test('approved licensed-feed plan: read generated bars, price and company news with a header-only key', async () => {
  const calls: { url: string; authorization: string }[] = [];
  const feed = createTiingo({ key: 'stand-in-key', now: () => new Date('2026-01-02T15:05:00Z'), getJson: async (url, headers) => {
    calls.push({ url: url.toString(), authorization: headers.authorization });
    if (url.pathname === '/tiingo/news') return [{ id: 42, title: 'Example company news', description: 'Generated item', publishedDate: '2026-01-02T15:00:00Z' }];
    if (url.pathname === '/tiingo/equity/intraday/AAPL') return [{ ticker: 'AAPL', last: null, tngoLast: 101.5, timestamp: '2026-01-02T15:00:00Z' }];
    return [{ date: '2026-01-02T15:00:00Z', open: 100, high: 102, low: 99, close: 101, volume: 1000 }];
  } });
  const fiveMinute = await feed.bars(stock, '5min', from, to);
  assert.equal(fiveMinute.bars[0].close, 101);
  assert.equal(fiveMinute.askedAt, '2026-01-02T15:05:00.000Z');
  assert.equal((await feed.bars(stock, 'daily', from, to)).source, 'tiingo');
  assert.deepEqual(await feed.latestPrice(stock), { symbol: 'AAPL', price: 101.5, at: '2026-01-02T15:00:00.000Z', source: 'tiingo' });
  assert.equal((await feed.companyNews(stock, from, to))[0].headline, 'Example company news');
  assert.equal(calls.length, 4);
  for (const call of calls) {
    assert.equal(call.authorization, 'Token stand-in-key');
    assert.equal(call.url.includes('stand-in-key'), false);
  }
  assert.match(calls[0].url, /resampleFreq=5min/);
  assert.equal(new URL(calls[0].url).searchParams.get('columns'), 'open,high,low,close,volume');
});

test('approved licensed-feed plan: reject non-US inputs before requesting and suppress provider error text', async () => {
  let calls = 0;
  const feed = createTiingo({ key: 'stand-in-key', getJson: async () => { calls++; throw new Error('stand-in-key in provider error'); } });
  await assert.rejects(feed.latestPrice({ symbol: 'VOD', market: 'UK' }), /Only US/);
  assert.equal(calls, 0);
  await assert.rejects(feed.latestPrice(stock), error => error instanceof Error && error.message === 'Tiingo request failed');
});

test('approved licensed-feed plan: reject malformed or partial bar responses', async () => {
  for (const response of [[], [{ date: '2026-01-02', open: 100, high: 99, low: 98, close: 100, volume: 1 }], [{ date: '2026-01-02', open: 100, high: 101, low: 99, close: 100 }]]) {
    const feed = createTiingo({ key: 'stand-in-key', getJson: async () => response });
    await assert.rejects(feed.bars(stock, '5min', from, to));
  }
});
