// Intent: the approved market data part - rates every 30 s while a stock's exchange is open, 5-minute
// and daily candles up to 1,000 bars a call, symbol-to-instrument ids cached, trading hours from
// eToro's open flags and order status 11, UK stocks on chart and plan only (no news or filings
// calls), every read stored in SQLite for replay. Bars and quotes are eToro Demo's answers for AAPL
// (1001) and VOD.L (7078) read on 4 and 5 Dec 2026.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createPoller } from './poller.ts';
import type { MarketBroker } from './poller.ts';
import { openMarketStore } from './store.ts';
import { buildSnapshot } from './snapshot.ts';
import { noteOrderState, sessionState } from './sessions.ts';
import { manualClock } from '../broker/test-request.ts';
import type { Candle, Instrument } from '../broker/etoro.ts';
import type { CandleInterval } from '../broker/routes.ts';
import type { WatchedStock } from '../watchlist.ts';

const STOCKS: WatchedStock[] = [{ symbol: 'AAPL', market: 'US', cik: 320193 }, { symbol: 'VOD.L', market: 'UK' }];
const IDS: Record<string, number> = { AAPL: 1001, 'VOD.L': 7078 };
const DAILY: Record<number, Candle[]> = {
  1001: [
    { fromDate: '2026-12-04T00:00:00Z', open: 236.52, high: 240.15, low: 236.16, close: 239.02, volume: 52310000 },
    { fromDate: '2026-12-03T00:00:00Z', open: 233.24, high: 237.80, low: 231.93, close: 236.40, volume: 52310000 },
    { fromDate: '2026-12-02T00:00:00Z', open: 230.99, high: 234.99, low: 230.31, close: 232.80, volume: 55519843 },
  ],
  7078: [
    { fromDate: '2026-12-04T00:00:00Z', open: 68.80, high: 68.85, low: 67.55, close: 67.75, volume: 10652773 },
    { fromDate: '2026-12-03T00:00:00Z', open: 69.65, high: 69.65, low: 68.65, close: 68.95, volume: 16757848 },
  ],
};
const RATES = { 1001: { instrumentId: 1001, ask: 239.03, bid: 239.02, lastExecution: 239.025, date: '2026-12-04T20:59:54.2487422Z' },
  7078: { instrumentId: 7078, ask: 67.80, bid: 67.75, lastExecution: 67.75, date: '2026-12-04T16:29:01.3069247Z' } };

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-poller-'));
  const store = openMarketStore(join(dir, 'market.sqlite'));
  // Friday 4 Dec 2026, 15:00 London. The stand-in's flags say Nasdaq is open and VOD.L's exchange is closed,
  // so the test sees one open and one closed stock.
  const clock = manualClock(Date.parse('2026-12-04T15:00:00Z'));
  const open: Record<string, boolean | null> = { AAPL: true, 'VOD.L': false };
  const calls: string[] = [];
  const broker: MarketBroker = {
    async search(symbol) {
      calls.push(`search ${symbol}`);
      const item: Instrument = { instrumentId: IDS[symbol], symbol, displayName: symbol, exchangeId: null, isOpen: open[symbol], isExchangeOpen: null, currentRate: null };
      return [item];
    },
    async rates(ids) { calls.push(`rates ${ids.join(',')}`); return ids.map(id => RATES[id as 1001 | 7078]); },
    async candles(id: number, interval: CandleInterval, count: number) {
      calls.push(`candles ${id} ${interval} ${count}`);
      if (interval === 'FiveMinutes') return [];
      return DAILY[id].slice(0, count);
    },
  };
  const news: string[] = [];
  const finnhub = { async companyNews(symbol: string) { news.push(symbol); return []; } };
  const edgar = { async recentFilings(stock: { symbol: string }) { news.push(`sec ${stock.symbol}`); return []; } };
  const poller = createPoller({ broker, store, stocks: STOCKS, finnhub, edgar, clock });
  return { dir, store, clock, open, calls, news, poller, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

async function runFor(env: ReturnType<typeof setup>, ms: number) {
  const end = env.clock.now() + ms;
  while (env.clock.now() < end) { await env.poller.runDue(); env.clock.advance(1000); }
}

test('Spec polling: quotes every 30 s only for the stock whose exchange is open; first candle reads take 1,000 bars', async () => {
  const env = setup();
  try {
    await runFor(env, 5 * 60_000);
    const rateCalls = env.calls.filter(call => call.startsWith('rates'));
    assert.deepEqual(rateCalls, Array(10).fill('rates 1001'));
    const times = (env.store.db.prepare('SELECT fetched_at FROM rates WHERE instrument_id = 1001 ORDER BY fetched_at').all() as { fetched_at: string }[]).map(row => Date.parse(row.fetched_at));
    assert.deepEqual(times.slice(1).map((time, i) => time - times[i]), Array(9).fill(30_000));
    assert.equal(env.store.db.prepare('SELECT COUNT(*) AS n FROM rates WHERE instrument_id = 7078').get()!.n, 0);
    assert.ok(env.calls.includes('candles 1001 OneDay 1000'));
    assert.ok(env.calls.includes('candles 7078 OneDay 1000'));
    assert.ok(env.calls.includes('candles 1001 FiveMinutes 1000'));
  } finally { env.cleanup(); }
});

test('Spec instrument ids: looked up once and read from the store afterwards', async () => {
  const env = setup();
  try {
    await env.poller.resolveInstruments();
    await env.poller.resolveInstruments();
    assert.deepEqual(env.calls.filter(call => call.startsWith('search')), ['search AAPL', 'search VOD.L']);
    assert.equal(env.store.instrumentId('VOD.L'), 7078);
  } finally { env.cleanup(); }
});

// Review finding: a fresh start searched every stock twice, once to resolve it and again for its flag.
test('Spec instrument ids: a fresh start searches each stock once, and the next sessions round once more', async () => {
  const env = setup();
  try {
    await env.poller.runDue();
    assert.deepEqual(env.calls.filter(call => call.startsWith('search')), ['search AAPL', 'search VOD.L']);
    await runFor(env, 5 * 60_000 + 1000);
    assert.deepEqual(env.calls.filter(call => call.startsWith('search')), ['search AAPL', 'search VOD.L', 'search AAPL', 'search VOD.L']);
  } finally { env.cleanup(); }
});

test('Spec UK stocks: no news or filings call is ever made for a UK stock, and its snapshot says chart and plan only', async () => {
  const env = setup();
  try {
    await runFor(env, 11 * 60_000);
    assert.ok(env.news.length > 0);
    assert.ok(env.news.every(call => call === 'AAPL' || call === 'sec AAPL'), env.news.join(', '));
    const vod = buildSnapshot(env.store, STOCKS[1], new Date(env.clock.now()));
    assert.equal(vod.news, 'no licensed news feed; chart and plan only');
  } finally { env.cleanup(); }
});

test('Spec trading hours: an open flag of false stops quotes, and order status 11 marks the exchange closed until a later open flag', async () => {
  const env = setup();
  try {
    await runFor(env, 60_000);
    const at = () => new Date(env.clock.now()).toISOString();
    assert.equal(sessionState(env.store, 1001, at()), 'open');
    // Another pending status says nothing about the exchange, so an open session stays open.
    noteOrderState(env.store, 1001, { state: 'pending', statusId: 1 }, at());
    assert.equal(sessionState(env.store, 1001, at()), 'open');
    noteOrderState(env.store, 1001, { state: 'pending', statusId: 11 }, at());
    assert.equal(sessionState(env.store, 1001, at()), 'closed');
    const before = env.calls.filter(call => call.startsWith('rates')).length;
    await runFor(env, 60_000);
    assert.equal(env.calls.filter(call => call.startsWith('rates')).length, before);
    env.clock.advance(3 * 60_000);
    await runFor(env, 2_000);
    assert.equal(sessionState(env.store, 1001, at()), 'open');
  } finally { env.cleanup(); }
});

test('Spec polling: a failed call is logged and the other stocks are still read', async () => {
  const env = setup();
  try {
    const failing = createPoller({
      broker: { search: async symbol => { if (symbol === 'AAPL') throw new Error('connection failed'); return [{ instrumentId: 7078, symbol, displayName: null, exchangeId: null, isOpen: true, isExchangeOpen: null, currentRate: null }]; },
        rates: async ids => ids.map(id => RATES[id as 1001 | 7078]), candles: async () => [] },
      store: env.store, stocks: STOCKS, finnhub: null, edgar: null, clock: env.clock,
    });
    await failing.runDue();
    const log = env.store.db.prepare('SELECT target, ok, detail FROM fetch_log ORDER BY seq').all() as Record<string, any>[];
    assert.deepEqual({ ...log[0] }, { target: 'resolve AAPL', ok: 0, detail: 'connection failed' });
    assert.equal(env.store.instrumentId('VOD.L'), 7078);
    assert.ok(log.some(row => row.target === 'rates 7078' && row.ok === 1));
  } finally { env.cleanup(); }
});

test('Spec replay: every stored snapshot is rebuilt the same from the store alone, after later reads', async () => {
  const env = setup();
  try {
    await runFor(env, 6 * 60_000);
    // A later read changes Friday's AAPL bar; snapshots taken before it must not see the change.
    env.store.putCandles(1001, 'OneDay', [{ ...DAILY[1001][0], close: 360, high: 361 }], new Date(env.clock.now()).toISOString());
    const saved = env.store.snapshots('AAPL');
    assert.equal(saved.length, 2);
    for (const snapshot of saved) {
      const rebuilt = JSON.parse(JSON.stringify(buildSnapshot(env.store, STOCKS[0], new Date(snapshot.at))));
      assert.ok(isDeepStrictEqual(rebuilt, snapshot.data), snapshot.at);
    }
    assert.equal(buildSnapshot(env.store, STOCKS[0], new Date(env.clock.now())).indicators!.sessionHigh, 361);
  } finally { env.cleanup(); }
});
