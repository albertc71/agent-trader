// Intent: the approved market data part - rates every 30 s while a stock's exchange is open, 5-minute
// and daily candles up to 1,000 bars a call, symbol-to-instrument ids cached, trading hours from each
// exchange's regular hours, eToro's tradable flag and order status 11, UK stocks on chart and plan only
// (no news or filings calls), every read stored in SQLite for replay. Answers keep the shapes of eToro Demo's
// answers for AAPL (1001) and VOD.L (7078); their bars and quotes are generated or made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { setImmediate as tick } from 'node:timers/promises';
import { createPoller, currentCall } from './poller.ts';
import type { MarketBroker } from './poller.ts';
import { openMarketStore } from './store.ts';
import { resetMarketStore } from './test-store.ts';
import { buildSnapshot, replaySnapshot, SNAPSHOT_RULES } from './snapshot.ts';
import { noteOrderState, noteSearchFlag, sessionState } from './sessions.ts';
import { manualClock, scriptedRequest } from '../broker/test-request.ts';
import { BrokerStatusError } from '../broker/errors.ts';
import { createTransport } from '../broker/adapters/etoro/transport.ts';
import { createEtoroBroker } from '../broker/adapters/etoro/broker.ts';
import { FeedStatusError } from '../news/http.ts';
import { parseCompanyNews } from '../news/finnhub.ts';
import type { Candle, CandleInterval, Instrument } from '../broker/adapter.ts';
import type { WatchedStock } from '../watchlist.ts';
import { parseOpsConfig } from '../ops/monitor.ts';
import { readOps } from '../ops/readings.ts';

const STOCKS: WatchedStock[] = [{ symbol: 'AAPL', market: 'US', cik: 320193 }, { symbol: 'VOD.L', market: 'UK' }];
const IDS: Record<string, number> = { AAPL: 1001, 'VOD.L': 7078 };
const DAILY: Record<number, Candle[]> = {
  1001: [
    { fromDate: '2026-12-04T00:00:00Z', open: 236.52, high: 240.15, low: 236.16, close: 239.02, volume: 52310000 },
    { fromDate: '2026-12-03T00:00:00Z', open: 233.24, high: 237.8, low: 231.93, close: 236.4, volume: 61050191 },
    { fromDate: '2026-12-02T00:00:00Z', open: 230.99, high: 234.99, low: 230.31, close: 232.8, volume: 55519843 },
  ],
  7078: [
    { fromDate: '2026-12-04T00:00:00Z', open: 68.8, high: 68.85, low: 67.55, close: 67.75, volume: 10652773 },
    { fromDate: '2026-12-03T00:00:00Z', open: 69.65, high: 70.1, low: 68.65, close: 68.95, volume: 16757848 },
  ],
};
// A candles answer holding these bars, after dropping the given number whose date could not be read.
const reply = (bars: Candle[], rejected = 0) => ({ bars, rejected });
const RATES = { 1001: { instrumentId: 1001, ask: 239.03, bid: 239.02, lastExecution: 239.025, date: '2026-12-04T20:59:54.2487422Z' },
  7078: { instrumentId: 7078, ask: 67.8, bid: 67.75, lastExecution: 67.75, date: '2026-12-04T16:29:01.3069247Z' } };

function setup(start = '2026-12-04T15:00:00Z', open: Record<string, boolean | null> = { AAPL: true, 'VOD.L': false }, fiveMinuteBars = false) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-poller-'));
  const store = openMarketStore(join(dir, 'market.sqlite'));
  // By default Friday 4 Dec 2026, 15:00 London, inside both markets' regular hours. The stand-in says AAPL
  // is tradable and VOD.L is not, so the test sees one open and one closed stock.
  const clock = manualClock(Date.parse(start));
  const calls: string[] = [];
  const broker: MarketBroker = {
    async search(symbol) {
      calls.push(`search ${symbol}`);
      const item: Instrument = { instrumentId: IDS[symbol], symbol, displayName: symbol, exchangeId: null, isCurrentlyTradable: open[symbol], currentRate: null };
      return [item];
    },
    async rates(ids) { calls.push(`rates ${ids.join(',')}`); return ids.map(id => RATES[id as 1001 | 7078]); },
    async candles(id: number, interval: CandleInterval, count: number) {
      calls.push(`candles ${id} ${interval} ${count}`);
      if (interval === 'OneDay') return reply(DAILY[id].slice(0, count));
      // The bar of the 5-minute slot in progress, so later reads find stored bars and may be skipped.
      const slot = new Date(Math.floor(clock.now() / 300_000) * 300_000).toISOString();
      return reply(fiveMinuteBars ? [{ fromDate: slot, open: 100, high: 100, low: 100, close: 100, volume: 1000 }] : []);
    },
  };
  const news: string[] = [];
  const finnhub = { async companyNews(symbol: string) { news.push(symbol); return []; } };
  const edgar = { async recentFilings(stock: { symbol: string }) { news.push(`sec ${stock.symbol}`); return []; } };
  const poller = createPoller({ broker, store, stocks: STOCKS, finnhub, edgar, clock });
  return { dir, store, clock, open, calls, news, broker, poller, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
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

test('Spec instrument ids: looked up once and read from the store afterwards; later searches only renew the open flag', async () => {
  const env = setup();
  try {
    await env.poller.refreshSessions();
    env.clock.advance(60_000);
    await env.poller.refreshSessions();
    const targets = (env.store.db.prepare("SELECT target FROM fetch_log WHERE source = 'etoro' ORDER BY seq").all() as { target: string }[]).map(row => row.target);
    assert.deepEqual(targets, ['resolve AAPL', 'resolve VOD.L', 'session AAPL', 'session VOD.L']);
    assert.deepEqual({ ...env.store.db.prepare("SELECT instrument_id, resolved_at FROM instruments WHERE symbol = 'VOD.L'").get() }, { instrument_id: 7078, resolved_at: '2026-12-04T15:00:00.000Z' });
  } finally { env.cleanup(); }
});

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
    assert.equal(sessionState(env.store, 'US', 1001, at()), 'open');
    // Another pending status says nothing about the exchange, so an open session stays open.
    noteOrderState(env.store, 1001, { state: 'pending', waitingForMarket: false }, at());
    assert.equal(sessionState(env.store, 'US', 1001, at()), 'open');
    noteOrderState(env.store, 1001, { state: 'pending', waitingForMarket: true }, at());
    assert.equal(sessionState(env.store, 'US', 1001, at()), 'closed');
    const before = env.calls.filter(call => call.startsWith('rates')).length;
    await runFor(env, 60_000);
    assert.equal(env.calls.filter(call => call.startsWith('rates')).length, before);
    env.clock.advance(3 * 60_000);
    await runFor(env, 2_000);
    assert.equal(sessionState(env.store, 'US', 1001, at()), 'open');
  } finally { env.cleanup(); }
});

test('Spec trading hours: inside both regular sessions each stock eToro calls tradable is quoted every 30 s and read every 5 minutes, and London stops at its 16:30 close', async () => {
  // Friday 4 Dec 2026 from 16:20 London, 11:20 in New York. eToro's live search on 7 Dec 2026 answered
  // isCurrentlyTradable true, isExchangeOpen false and no isOpen for every watchlist stock in such hours.
  const env = setup('2026-12-04T16:20:00Z', { AAPL: true, 'VOD.L': true }, true);
  try {
    await runFor(env, 20 * 60_000);
    const quoted = (id: number) => (env.store.db.prepare('SELECT fetched_at FROM rates WHERE instrument_id = ? ORDER BY fetched_at').all(id) as { fetched_at: string }[]).map(row => row.fetched_at.slice(11, 19));
    const every30s = (from: number, count: number) => Array.from({ length: count }, (_, i) => new Date(from + i * 30_000).toISOString().slice(11, 19));
    assert.deepEqual(quoted(1001), every30s(Date.parse('2026-12-04T16:20:00Z'), 40));
    assert.deepEqual(quoted(7078), every30s(Date.parse('2026-12-04T16:20:00Z'), 20));
    const fiveMinuteReads = (symbol: string) => (env.store.db.prepare("SELECT at FROM fetch_log WHERE source = 'etoro' AND target LIKE ? ORDER BY seq").all(`candles ${symbol} FiveMinutes %`) as { at: string }[]).map(row => row.at.slice(11, 16));
    assert.deepEqual(fiveMinuteReads('AAPL'), ['16:20', '16:25', '16:30', '16:35']);
    assert.deepEqual(fiveMinuteReads('VOD.L'), ['16:20', '16:25']);
    const at = new Date(env.clock.now()).toISOString();
    assert.deepEqual([buildSnapshot(env.store, STOCKS[0], new Date(at)).buckets!.session, buildSnapshot(env.store, STOCKS[1], new Date(at)).buckets!.session], ['market open', 'market closed']);
  } finally { env.cleanup(); }
});

// Intent: on New York exchange holidays and early-close days the poller does not quote US stocks outside
// that day's actual trading hours. eToro's search answers AAPL tradable throughout, as it did live after
// New York's close on 7 Dec 2026.
test('Spec trading hours: on New York\'s 24 Dec early close AAPL is quoted every 30 s and read every 5 minutes until 13:00, and on 25 Dec not at all', async () => {
  // Thursday 24 Dec 2026 from 17:50 London, 12:50 in New York, which closes at 13:00 that day.
  const early = setup('2026-12-24T17:50:00Z', { AAPL: true, 'VOD.L': true }, true);
  // Friday 25 Dec 2026 from 15:00 London, 10:00 in New York, a holiday.
  const holiday = setup('2026-12-25T15:00:00Z', { AAPL: true, 'VOD.L': true }, true);
  try {
    const quoted = (env: ReturnType<typeof setup>) => (env.store.db.prepare('SELECT fetched_at FROM rates WHERE instrument_id = 1001 ORDER BY fetched_at').all() as { fetched_at: string }[]).map(row => row.fetched_at.slice(11, 19));
    const fiveMinuteReads = (env: ReturnType<typeof setup>) => (env.store.db.prepare("SELECT at FROM fetch_log WHERE source = 'etoro' AND target LIKE 'candles AAPL FiveMinutes %' ORDER BY seq").all() as { at: string }[]).map(row => row.at.slice(11, 16));
    const session = (env: ReturnType<typeof setup>) => buildSnapshot(env.store, STOCKS[0], new Date(env.clock.now())).buckets!.session;

    await runFor(early, 20 * 60_000);
    assert.deepEqual(quoted(early), Array.from({ length: 20 }, (_, i) => new Date(Date.parse('2026-12-24T17:50:00Z') + i * 30_000).toISOString().slice(11, 19)));
    assert.deepEqual(fiveMinuteReads(early), ['17:50', '17:55']);
    assert.equal(session(early), 'market closed');

    await runFor(holiday, 10 * 60_000);
    assert.deepEqual(quoted(holiday), []);
    assert.deepEqual(fiveMinuteReads(holiday), ['15:00']);
    assert.equal(session(holiday), 'market closed');
  } finally { early.cleanup(); holiday.cleanup(); }
});

// Intent: on London Stock Exchange holidays and half days the poller does not quote London stocks outside
// that day's actual trading hours. eToro's search answers VOD.L tradable throughout, since what it answers
// on those days has not been seen.
test('Spec trading hours: on London\'s 24 Dec half day VOD.L is quoted every 30 s and read every 5 minutes until 12:30, and on 28 Dec not at all', async () => {
  // Thursday 24 Dec 2026 from 12:20 London, whose closing process starts at 12:30 that day.
  const half = setup('2026-12-24T12:20:00Z', { AAPL: true, 'VOD.L': true }, true);
  // Monday 28 Dec 2026 from 10:00 London, Boxing Day's substitute and an LSE holiday.
  const holiday = setup('2026-12-28T10:00:00Z', { AAPL: true, 'VOD.L': true }, true);
  try {
    const quoted = (env: ReturnType<typeof setup>) => (env.store.db.prepare('SELECT fetched_at FROM rates WHERE instrument_id = 7078 ORDER BY fetched_at').all() as { fetched_at: string }[]).map(row => row.fetched_at.slice(11, 19));
    const fiveMinuteReads = (env: ReturnType<typeof setup>) => (env.store.db.prepare("SELECT at FROM fetch_log WHERE source = 'etoro' AND target LIKE 'candles VOD.L FiveMinutes %' ORDER BY seq").all() as { at: string }[]).map(row => row.at.slice(11, 16));
    const session = (env: ReturnType<typeof setup>) => buildSnapshot(env.store, STOCKS[1], new Date(env.clock.now())).buckets!.session;

    await runFor(half, 20 * 60_000);
    assert.deepEqual(quoted(half), Array.from({ length: 20 }, (_, i) => new Date(Date.parse('2026-12-24T12:20:00Z') + i * 30_000).toISOString().slice(11, 19)));
    assert.deepEqual(fiveMinuteReads(half), ['12:20', '12:25']);
    assert.equal(session(half), 'market closed');

    await runFor(holiday, 10 * 60_000);
    assert.deepEqual(quoted(holiday), []);
    assert.deepEqual(fiveMinuteReads(holiday), ['10:00']);
    assert.equal(session(holiday), 'market closed');
  } finally { half.cleanup(); holiday.cleanup(); }
});

// eToro's answers on the wire to quote requests, the first held back by a 429 asking for a 60-second wait
// unless held is false, and every request sent, with the moment it went and the instrument ids it asked for.
// keyRead runs each time the Read key is read, before the request it is for is checked and sent.
function heldBy429(env: ReturnType<typeof setup>, { held = true, keyRead = () => {} }: { held?: boolean; keyRead?: () => void } = {}) {
  const sent: { at: string; ids: string | null }[] = [];
  const { request } = scriptedRequest(entry => {
    sent.push({ at: new Date(env.clock.now()).toISOString(), ids: entry.url.searchParams.get('instrumentIds') });
    if (held && sent.length === 1) return { status: 429, headers: { 'retry-after': '60' } };
    const asked = (entry.url.searchParams.get('instrumentIds') ?? '').split(',').map(Number);
    return { status: 200, body: JSON.stringify({ rates: asked.map(id => ({ ...RATES[id as 1001 | 7078], date: new Date(env.clock.now()).toISOString() })) }) };
  });
  const credentials = { app: 'example-public-key', user: 'example-private-key' };
  const broker = createEtoroBroker({ send: createTransport({ request, clock: env.clock }), vault: { read: async () => { keyRead(); return credentials; }, write: async () => credentials } });
  return { sent, broker };
}

// Each quote request's log line: who logged it, what it asked for, whether it counts as a good read, and its detail.
const ratesLog = (env: ReturnType<typeof setup>) => (env.store.db.prepare("SELECT source, target, ok, detail FROM fetch_log WHERE target LIKE 'rates %' ORDER BY seq").all() as Record<string, unknown>[])
  .map(row => [row.source, String(row.target).replace(/ \(.*?\)/g, ''), row.ok, row.detail]);

async function ratesRound(env: ReturnType<typeof setup>, poller: ReturnType<typeof createPoller>) {
  const round = poller.pollRates(false);
  while (env.clock.sleeping === 0) await tick();
  env.clock.advance(60_000);
  await round;
  return ratesLog(env);
}

const OPS = parseOpsConfig(JSON.parse(readFileSync(join(resolve(fileURLToPath(new URL('../..', import.meta.url))), 'config', 'ops.json'), 'utf8')));

// Intent: no London quote is asked for after LSE's 12:30 close on a half day, even by a request formed before
// it, and the request the poller stops is no failed eToro read, so the Ops monitor reads no market data
// failure from the close. On Thursday 24 Dec 2026 the batch formed at 12:29:30 London is held by a 429
// until 12:30:30.
test('Spec trading hours: a VOD.L quote formed at 12:29:30 on the 24 Dec half day and held by a 429 past 12:30 is not asked for again', { timeout: 10_000 }, async () => {
  const env = setup('2026-12-24T12:29:30Z', { AAPL: true, 'VOD.L': true });
  try {
    const { sent, broker } = heldBy429(env);
    env.store.putInstrument('VOD.L', 7078, 'Vodafone', '2026-12-24T09:00:00.000Z');
    noteSearchFlag(env.store, { instrumentId: 7078, isCurrentlyTradable: true }, '2026-12-24T12:29:00.000Z');
    const poller = createPoller({ broker, store: env.store, stocks: [STOCKS[1]], finnhub: null, edgar: null, clock: env.clock });
    assert.deepEqual(await ratesRound(env, poller), [['poller', 'rates VOD.L 7078 open', 1, 'Not sent: at the request VOD.L read closed']]);
    assert.deepEqual(sent, [{ at: '2026-12-24T12:29:30.000Z', ids: '7078' }]);
    assert.equal(env.store.db.prepare('SELECT COUNT(*) AS n FROM rates').get()!.n, 0);
    assert.deepEqual(readOps(env.dir, OPS, new Date('2026-12-24T12:31:00.000Z')), []);
  } finally { env.cleanup(); }
});

// Intent: a London-only quote batch formed before LSE's half-day close and stopped before its first request
// asks eToro for nothing, logs the poller's own line rather than a failed eToro read, and leaves the Ops
// monitor with no market data failure. On Thursday 24 Dec 2026 New York opens at 14:30 London, so the batch
// formed at 12:29:30 holds VOD.L alone, and its key read lasts until 12:30.
test('Spec trading hours: a London-only quote batch formed at 12:29:30 on the 24 Dec half day whose key read lasts until 12:30 sends no request', { timeout: 10_000 }, async () => {
  const env = setup('2026-12-24T12:29:30Z', { AAPL: true, 'VOD.L': true });
  try {
    const { sent, broker } = heldBy429(env, { held: false, keyRead: () => env.clock.advance(Date.parse('2026-12-24T12:30:00.000Z') - env.clock.now()) });
    env.store.putInstrument('AAPL', 1001, 'Apple', '2026-12-23T14:00:00.000Z');
    env.store.putInstrument('VOD.L', 7078, 'Vodafone', '2026-12-24T09:00:00.000Z');
    noteSearchFlag(env.store, { instrumentId: 1001, isCurrentlyTradable: true }, '2026-12-24T12:29:00.000Z');
    noteSearchFlag(env.store, { instrumentId: 7078, isCurrentlyTradable: true }, '2026-12-24T12:29:00.000Z');
    const poller = createPoller({ broker, store: env.store, stocks: STOCKS, finnhub: null, edgar: null, clock: env.clock });
    await poller.pollRates(false);
    assert.deepEqual(ratesLog(env), [['poller', 'rates VOD.L 7078 open', 1, 'Not sent: at the request VOD.L read closed']]);
    assert.deepEqual(sent, []);
    assert.equal(env.store.db.prepare('SELECT COUNT(*) AS n FROM rates').get()!.n, 0);
    assert.deepEqual(readOps(env.dir, OPS, new Date('2026-12-24T12:31:00.000Z')), []);
  } finally { env.cleanup(); }
});

// Intent: a stock whose exchange is still open keeps its quote when another in the same batch closes while
// the batch waits. On Tuesday 22 Dec 2026 the batch formed at 16:29:30 London is held by a 429 past London's
// 16:30 close; New York is open until 21:00 London.
test('Spec trading hours: a quote batch held past London\'s close is asked for again without VOD.L, and AAPL is still quoted', { timeout: 10_000 }, async () => {
  const env = setup('2026-12-22T16:29:30Z', { AAPL: true, 'VOD.L': true });
  try {
    const { sent, broker } = heldBy429(env);
    env.store.putInstrument('AAPL', 1001, 'Apple', '2026-12-22T14:00:00.000Z');
    env.store.putInstrument('VOD.L', 7078, 'Vodafone', '2026-12-22T09:00:00.000Z');
    noteSearchFlag(env.store, { instrumentId: 1001, isCurrentlyTradable: true }, '2026-12-22T16:29:00.000Z');
    noteSearchFlag(env.store, { instrumentId: 7078, isCurrentlyTradable: true }, '2026-12-22T16:29:00.000Z');
    const poller = createPoller({ broker, store: env.store, stocks: STOCKS, finnhub: null, edgar: null, clock: env.clock });
    assert.deepEqual(await ratesRound(env, poller), [
      ['poller', 'rates AAPL 1001 open, VOD.L 7078 open', 1, 'Not sent: at the request VOD.L read closed'],
      ['etoro', 'rates AAPL 1001 open', 1, '1 quotes'],
    ]);
    assert.deepEqual(sent, [{ at: '2026-12-22T16:29:30.000Z', ids: '1001,7078' }, { at: '2026-12-22T16:30:30.000Z', ids: '1001' }]);
    assert.deepEqual(env.store.db.prepare('SELECT instrument_id FROM rates').all().map(row => row.instrument_id), [1001]);
  } finally { env.cleanup(); }
});

// Spec check replay. Rule: no London quote is asked for at or after LSE's close. A written spec of the
// quote request (two stocks, the batch formed, the budget wait, the recheck's flag reads, one 429 and its
// retry) was explored over every place the close can fall; with each stock's hours judged at its own flag
// read it found this order, where London closes while VOD.L's own flag is read again just before the request.
// On Tuesday 22 Dec 2026 the batch is formed at 16:29:59.5 London, and the close falls during that read.
test('Spec check replay: London closes while VOD.L\'s flag is read just before the quote request, and only AAPL is asked for', { timeout: 10_000 }, async () => {
  const env = setup('2026-12-22T16:29:59.500Z', { AAPL: true, 'VOD.L': true });
  try {
    const { sent, broker } = heldBy429(env, { held: false });
    env.store.putInstrument('AAPL', 1001, 'Apple', '2026-12-22T14:00:00.000Z');
    env.store.putInstrument('VOD.L', 7078, 'Vodafone', '2026-12-22T09:00:00.000Z');
    noteSearchFlag(env.store, { instrumentId: 1001, isCurrentlyTradable: true }, '2026-12-22T16:29:00.000Z');
    noteSearchFlag(env.store, { instrumentId: 7078, isCurrentlyTradable: true }, '2026-12-22T16:29:00.000Z');
    // VOD.L's flag is read once to form the batch, then again immediately before the request.
    let vodReads = 0;
    const store: typeof env.store = { ...env.store, sessionFlag: (id, asOf, only) => {
      if (id === 7078 && ++vodReads === 2) env.clock.advance(Date.parse('2026-12-22T16:30:00.000Z') - env.clock.now());
      return env.store.sessionFlag(id, asOf, only);
    } };
    const poller = createPoller({ broker, store, stocks: STOCKS, finnhub: null, edgar: null, clock: env.clock });
    await poller.pollRates(false);
    assert.deepEqual(ratesLog(env), [
      ['poller', 'rates AAPL 1001 open, VOD.L 7078 open', 1, 'Not sent: at the request VOD.L read closed'],
      ['etoro', 'rates AAPL 1001 open', 1, '1 quotes'],
    ]);
    assert.deepEqual(sent, [{ at: '2026-12-22T16:30:00.000Z', ids: '1001' }]);
  } finally { env.cleanup(); }
});

test('Spec polling: one news call commits its items and both log rows together', async () => {
  const env = setup();
  const reader = new DatabaseSync(join(env.dir, 'market.sqlite'), { readOnly: true });
  try {
    const version = reader.prepare('PRAGMA data_version');
    const before = Number(version.get()!.data_version);
    const items = parseCompanyNews([{ id: 25286, datetime: 1796392800, headline: 'Apple reports earnings' },
      { id: 25287, datetime: 1796393100, headline: 'Apple raises its dividend' }]);
    const poller = createPoller({
      broker: env.broker, stocks: [STOCKS[0]], clock: env.clock, edgar: null, finnhub: { companyNews: async () => items },
      store: { ...env.store, log(...args) {
        assert.equal(version.get()!.data_version, before);
        env.store.log(...args);
      } },
    });
    await poller.pollNews();
    assert.equal(version.get()!.data_version, before + 1);
    assert.equal(reader.prepare('SELECT count(*) AS n FROM news_items').get()!.n, 2);
    assert.deepEqual(reader.prepare('SELECT detail FROM fetch_log ORDER BY seq').all().map(row => row.detail),
      ['2 items', '2 new (feed ids 25286, 25287), 0 seen again, of 2 read']);
  } finally { reader.close(); env.cleanup(); }
});

test('Spec polling: a failed call is logged and the other stocks are still read', async () => {
  const env = setup();
  try {
    const failing = createPoller({
      broker: { search: async symbol => { if (symbol === 'AAPL') throw new Error('connection failed'); return [{ instrumentId: 7078, symbol, displayName: null, exchangeId: null, isCurrentlyTradable: true, currentRate: null }]; },
        rates: async ids => ids.map(id => RATES[id as 1001 | 7078]), candles: async () => reply([]) },
      store: env.store, stocks: STOCKS, finnhub: null, edgar: null, clock: env.clock,
    });
    await failing.runDue();
    const log = env.store.db.prepare('SELECT target, ok, detail FROM fetch_log ORDER BY seq').all() as Record<string, any>[];
    assert.deepEqual({ ...log[0] }, { target: 'resolve AAPL', ok: 0, detail: 'connection failed' });
    assert.equal(env.store.instrumentId('VOD.L'), 7078);
    assert.ok(log.some(row => row.target.startsWith('rates VOD.L 7078 ') && row.ok === 1));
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
      const rebuilt = JSON.parse(JSON.stringify(replaySnapshot(env.store, STOCKS[0], snapshot)));
      assert.ok(isDeepStrictEqual(rebuilt, snapshot.data), snapshot.at);
    }
    assert.equal(buildSnapshot(env.store, STOCKS[0], new Date(env.clock.now())).indicators!.sessionHigh, 361);
  } finally { env.cleanup(); }
});

// Lets the poller finish what it can before the clock moves: the stand-ins answer at once, so a few
// turns of the event loop are enough for every lane that is not waiting on the hanging read.
async function settle() {
  for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve));
}

test('Spec polling: quotes keep their 30-second rhythm while a news read hangs', async () => {
  const env = setup();
  try {
    let release = () => {};
    const hanging = { companyNews: () => new Promise<never[]>(resolve => { release = () => resolve([]); }) };
    const rates: number[] = [];
    const broker: MarketBroker = {
      search: async symbol => [{ instrumentId: IDS[symbol], symbol, displayName: symbol, exchangeId: null, isCurrentlyTradable: symbol === 'AAPL', currentRate: null }],
      rates: async ids => { rates.push(env.clock.now()); return ids.map(id => RATES[id as 1001 | 7078]); },
      candles: async () => reply([]),
    };
    const poller = createPoller({ broker, store: env.store, stocks: STOCKS, finnhub: hanging, edgar: null, clock: env.clock });
    const start = env.clock.now();
    const done = poller.runUntil(start + 3 * 60_000);
    for (let second = 0; second < 180; second++) { await settle(); env.clock.advance(1000); }
    assert.deepEqual(rates.map(at => (at - start) / 1000), [0, 30, 60, 90, 120, 150]);
    release();
    await done;
  } finally { env.cleanup(); }
});

test('Spec polling: an answer missing part of what was asked is logged as failed with what was missing, and its usable part is kept', async () => {
  const env = setup();
  try {
    const broker: MarketBroker = {
      search: async symbol => symbol === 'AAPL'
        ? [{ instrumentId: 1001, symbol, displayName: 'Apple', exchangeId: null, isCurrentlyTradable: true, currentRate: null }]
        : [7078, 7079].map(instrumentId => ({ instrumentId, symbol, displayName: null, exchangeId: null, isCurrentlyTradable: true, currentRate: null })),
      rates: async () => [RATES[1001]],
      // The fixture's VOD.L 11:55 bar, with one more bar in the answer whose date could not be read.
      candles: async id => id === 7078 ? reply([{ fromDate: '2026-12-04T11:55:00Z', open: 67.8, high: 67.85, low: 67.7, close: 67.75, volume: 139202 }], 1) : reply([]),
    };
    env.store.putInstrument('VOD.L', 7078, 'Vodafone', '2026-12-04T14:00:00.000Z');
    const poller = createPoller({ broker, store: env.store, stocks: STOCKS, finnhub: null, edgar: null, clock: env.clock });
    await poller.refreshSessions();
    await poller.refreshSessions();
    noteSearchFlag(env.store, { instrumentId: 7078, isCurrentlyTradable: true }, new Date(env.clock.now()).toISOString());
    await poller.pollRates(false);
    await poller.pollCandles('FiveMinutes', true);
    const log = (env.store.db.prepare('SELECT target, ok, detail FROM fetch_log ORDER BY seq').all() as Record<string, any>[]).map(row => ({ ...row }));
    // Each stock in the batch is named with its state and the flag that decided it.
    assert.deepEqual(log.find(row => row.target.startsWith('rates ')), { target: 'rates AAPL 1001 open (search-tradable at 2026-12-04T15:00:00.000Z), VOD.L 7078 open (search-tradable at 2026-12-04T15:00:00.000Z)', ok: 0, detail: 'no quote for 7078' });
    assert.deepEqual(log.find(row => row.target === 'candles AAPL FiveMinutes 1000'), { target: 'candles AAPL FiveMinutes 1000', ok: 0, detail: 'no bars for this instrument' });
    assert.deepEqual(log.find(row => row.target === 'candles VOD.L FiveMinutes 1000'), { target: 'candles VOD.L FiveMinutes 1000', ok: 0, detail: '1 unreadable bars dropped, 1 kept' });
    assert.equal(env.store.counts().candles, 1);
    assert.equal(env.store.counts().rates, 1);
    // The kept VOD.L id is in the two-instrument answer, so its flag is renewed; an unresolved symbol
    // with two instruments would be logged as failed.
    assert.deepEqual(log.filter(row => row.target === 'session VOD.L').map(row => row.ok), [1, 1]);
    const blank = openMarketStore(':memory:');
    try {
      await createPoller({ broker, store: blank, stocks: [STOCKS[1]], finnhub: null, edgar: null, clock: env.clock }).refreshSessions();
      assert.deepEqual({ ...(blank.db.prepare('SELECT target, ok, detail FROM fetch_log').get() as object) }, { target: 'resolve VOD.L', ok: 0, detail: 'expected one instrument, found 2' });
      assert.equal(blank.instrumentId('VOD.L'), null);
    } finally { blank.close(); }
  } finally { env.cleanup(); }
});

test('Spec polling: a stock quoted twice in one answer is logged as failed and not stored, and the other stocks in the answer are', async () => {
  const env = setup();
  try {
    // Two different AAPL quotes in one answer: neither can be told to be the right one.
    const broker: MarketBroker = { search: async symbol => [{ instrumentId: IDS[symbol], symbol, displayName: symbol, exchangeId: null, isCurrentlyTradable: true, currentRate: null }],
      rates: async () => [RATES[1001], { ...RATES[1001], lastExecution: 239.1, ask: 239.11, bid: 239.09 }, RATES[7078]], candles: async () => reply([]) };
    const poller = createPoller({ broker, store: env.store, stocks: STOCKS, finnhub: null, edgar: null, clock: env.clock });
    await poller.refreshSessions();
    await poller.pollRates(false);
    const row = env.store.db.prepare("SELECT ok, detail FROM fetch_log WHERE target LIKE 'rates %'").get() as Record<string, any>;
    assert.deepEqual({ ...row }, { ok: 0, detail: '2 quotes for 1001' });
    const stored = (env.store.db.prepare('SELECT instrument_id, last FROM rates').all() as Record<string, any>[]).map(rate => [rate.instrument_id, rate.last]);
    assert.deepEqual(stored, [[7078, 67.75]]);
  } finally { env.cleanup(); }
});

test('Spec polling: each eToro request start, a repeat after a 429 included, names the call whose result the fetch log holds', { timeout: 10_000 }, async () => {
  const env = setup();
  try {
    let reads = 0;
    // eToro's rates answer for AAPL, after one 429 asking for a 5-second wait.
    const { request } = scriptedRequest(() => ++reads === 1 ? { status: 429, headers: { 'retry-after': '5' } }
      : { status: 200, body: JSON.stringify({ rates: [RATES[1001]] }) });
    const starts: { attempt: number; call: number | null }[] = [];
    const send = createTransport({ request, clock: env.clock, onRequestStart: start => starts.push({ attempt: start.attempt, call: currentCall() }) });
    const credentials = { app: 'example-public-key', user: 'example-private-key' };
    const broker = createEtoroBroker({ send, vault: { read: async () => credentials, write: async () => credentials } });
    env.store.putInstrument('AAPL', 1001, 'Apple', '2026-12-04T14:00:00.000Z');
    noteSearchFlag(env.store, { instrumentId: 1001, isCurrentlyTradable: true }, '2026-12-04T15:00:00.000Z');
    const poller = createPoller({ broker, store: env.store, stocks: [STOCKS[0]], finnhub: null, edgar: null, clock: env.clock });
    const first = poller.pollRates(false);
    while (env.clock.sleeping === 0) await tick();
    env.clock.advance(5_000);
    await first;
    await poller.pollRates(false);
    const logged = (env.store.db.prepare("SELECT call_id, ok FROM fetch_log WHERE target LIKE 'rates %' ORDER BY seq").all() as Record<string, any>[]).map(row => [row.call_id, row.ok]);
    assert.equal(logged.length, 2);
    const [[firstCall], [secondCall]] = logged;
    assert.ok(firstCall > 0 && secondCall !== firstCall);
    assert.deepEqual(logged, [[firstCall, 1], [secondCall, 1]]);
    assert.deepEqual(starts, [{ attempt: 1, call: firstCall }, { attempt: 2, call: firstCall }, { attempt: 1, call: secondCall }]);
    assert.equal(currentCall(), null);
  } finally { env.cleanup(); }
});

test('Spec polling: a refusal is logged by its HTTP status only, never the provider\'s error text', async () => {
  const env = setup();
  try {
    const echo = 'invalid token=d4k2example in request /company-news?token=d4k2example';
    const poller = createPoller({
      broker: { search: async () => { throw new BrokerStatusError(429, null); }, rates: async () => [], candles: async () => reply([]) },
      store: env.store, stocks: STOCKS, finnhub: { companyNews: async () => { throw new FeedStatusError(401, echo); } },
      edgar: { recentFilings: async () => { throw new FeedStatusError(403, echo); } }, clock: env.clock,
    });
    await poller.refreshSessions();
    await poller.pollNews();
    await poller.pollFilings();
    const log = env.store.db.prepare('SELECT source, detail FROM fetch_log ORDER BY seq').all() as Record<string, any>[];
    assert.deepEqual(log.map(row => `${row.source} ${row.detail}`), ['etoro HTTP 429', 'etoro HTTP 429', 'finnhub HTTP 401', 'sec HTTP 403']);
  } finally { env.cleanup(); }
});

test('Spec polling: quotes keep their 30-second rhythm while the open-flag searches hang', async () => {
  const env = setup();
  try {
    // A warm start: both ids are kept and AAPL's exchange was last seen open.
    env.store.putInstrument('AAPL', 1001, 'Apple', '2026-12-04T14:00:00.000Z');
    env.store.putInstrument('VOD.L', 7078, 'Vodafone', '2026-12-04T14:00:00.000Z');
    noteSearchFlag(env.store, { instrumentId: 1001, isCurrentlyTradable: true }, '2026-12-04T14:59:00.000Z');
    noteSearchFlag(env.store, { instrumentId: 7078, isCurrentlyTradable: false }, '2026-12-04T14:59:00.000Z');
    let release = () => {};
    const hang = new Promise<never[]>(resolve => { release = () => resolve([]); });
    const rates: number[] = [];
    const broker: MarketBroker = {
      search: () => hang,
      rates: async ids => { rates.push(env.clock.now()); return ids.map(id => RATES[id as 1001 | 7078]); },
      candles: async () => reply([]),
    };
    const poller = createPoller({ broker, store: env.store, stocks: STOCKS, finnhub: null, edgar: null, clock: env.clock });
    const start = env.clock.now();
    const done = poller.runUntil(start + 3 * 60_000);
    for (let second = 0; second < 180; second++) { await settle(); env.clock.advance(1000); }
    assert.deepEqual(rates.map(at => (at - start) / 1000), [0, 30, 60, 90, 120, 150]);
    release();
    await done;
  } finally { env.cleanup(); }
});

test('Spec polling: with ids kept, snapshots come every 5 minutes and unknown stocks are quoted every 5 minutes while searches and a news read hang', async () => {
  const env = setup();
  try {
    // A warm start: both ids are kept, AAPL's exchange was last seen open and VOD.L's state is unknown.
    env.store.putInstrument('AAPL', 1001, 'Apple', '2026-12-04T14:00:00.000Z');
    env.store.putInstrument('VOD.L', 7078, 'Vodafone', '2026-12-04T14:00:00.000Z');
    noteSearchFlag(env.store, { instrumentId: 1001, isCurrentlyTradable: true }, '2026-12-04T14:59:00.000Z');
    // Every read that hangs stays pending until released; once released, later reads answer at once.
    let released = false;
    const releases: (() => void)[] = [];
    const hang = <T>() => released ? Promise.resolve([] as T) : new Promise<T>(resolve => { releases.push(() => resolve([] as T)); });
    const rates: string[] = [];
    const broker: MarketBroker = {
      search: () => hang(),
      rates: async ids => { rates.push(`${(env.clock.now() - start) / 1000} ${ids.join(',')}`); return ids.map(id => RATES[id as 1001 | 7078]); },
      candles: async () => reply([]),
    };
    const poller = createPoller({ broker, store: env.store, stocks: STOCKS, finnhub: { companyNews: () => hang() }, edgar: null, clock: env.clock });
    const start = env.clock.now();
    const done = poller.runUntil(start + 6 * 60_000);
    for (let second = 0; second < 360; second++) { await settle(); env.clock.advance(1000); }
    assert.deepEqual(env.store.snapshots('AAPL').map(saved => (Date.parse(saved.at) - start) / 1000), [0, 300]);
    assert.deepEqual(rates.filter(call => call.endsWith('7078')), ['0 1001,7078', '300 1001,7078']);
    assert.equal(rates.length, 12);
    released = true;
    for (const release of releases) release();
    await done;
  } finally { env.cleanup(); }
});

// The generated AAPL 5-minute bars: 4 Dec 2026 to noon, and its complete 3 Dec session copied onto the 20
// NYSE trading days of November 2026, so a snapshot has the 20 earlier sessions the volume figure needs.
// Thanksgiving, 26 Nov, is left out because the exchange is closed; on the early close of 27 Nov only
// the bars to 13:00 New York count.
const FIXTURE = JSON.parse(readFileSync(new URL('../fixtures/generated-candles.json', import.meta.url), 'utf8')) as { cases: Record<string, { daily: Candle[]; fiveMinute: Candle[] }> };
const NOVEMBER_TRADING_DAYS = [2, 3, 4, 5, 6, 9, 10, 11, 12, 13, 16, 17, 18, 19, 20, 23, 24, 25, 27, 30];

test('Spec polling: each scheduled snapshot follows the 5-minute reads of its round, so with 20 earlier sessions stored the volume figure is known every round', async () => {
  const env = setup();
  try {
    const aapl = FIXTURE.cases.AAPL;
    const session = aapl.fiveMinute.filter(bar => bar.fromDate.startsWith('2026-12-03'));
    const earlier = NOVEMBER_TRADING_DAYS.flatMap(day => session.map(bar => ({ ...bar, fromDate: `2026-11-${String(day).padStart(2, '0')}${bar.fromDate.slice(10)}` })));
    const today = aapl.fiveMinute.filter(bar => bar.fromDate.startsWith('2026-12-04'));
    env.store.putInstrument('AAPL', 1001, 'Apple', '2026-11-01T00:00:00.000Z');
    env.store.putCandles(1001, 'FiveMinutes', earlier, '2026-12-01T00:00:00.000Z');
    env.store.putCandles(1001, 'OneDay', aapl.daily, '2026-12-04T14:00:00.000Z');
    // A healthy broker: each 5-minute answer holds the bars that have started by then, the newest still forming.
    const broker: MarketBroker = {
      search: async symbol => [{ instrumentId: IDS[symbol], symbol, displayName: symbol, exchangeId: null, isCurrentlyTradable: true, currentRate: null }],
      rates: async ids => ids.map(id => ({ ...RATES[id as 1001], date: new Date(env.clock.now()).toISOString() })),
      candles: async (_id: number, interval: CandleInterval, count: number) =>
        reply((interval === 'FiveMinutes' ? today : aapl.daily).filter(bar => Date.parse(bar.fromDate) <= env.clock.now()).slice(-count)),
    };
    // 14:41 UTC is 09:41 in New York, eleven minutes into the regular session.
    env.clock.advance(Date.parse('2026-12-04T14:41:00Z') - env.clock.now());
    const poller = createPoller({ broker, store: env.store, stocks: [STOCKS[0]], finnhub: null, edgar: null, clock: env.clock });
    const done = poller.runUntil(env.clock.now() + 16 * 60_000);
    for (let second = 0; second < 16 * 60; second++) { await settle(); env.clock.advance(1000); }
    await done;
    const saved = env.store.snapshots('AAPL').map(({ at, data }) => {
      const { indicators } = data as { indicators: { volumeDays: number; sessionComplete: boolean; minutesSinceOpen: number } };
      return [at, indicators.volumeDays, indicators.sessionComplete, indicators.minutesSinceOpen];
    });
    assert.deepEqual(saved, [
      ['2026-12-04T14:41:00.000Z', 20, true, 11],
      ['2026-12-04T14:46:00.000Z', 20, true, 16],
      ['2026-12-04T14:51:00.000Z', 20, true, 21],
      ['2026-12-04T14:56:00.000Z', 20, true, 26],
    ]);
  } finally { env.cleanup(); }
});

test('Spec polling: a stock\'s snapshot follows its own 5-minute read, and a read asked before the bar ended is made again when it ends after it', async () => {
  const env = setup();
  try {
    // Two US stocks on AAPL's 4 Dec bars; each 5-minute answer takes 8 s and holds the bars that had
    // started when it was asked for, the newest still forming.
    const today = FIXTURE.cases.AAPL.fiveMinute.filter(bar => bar.fromDate.startsWith('2026-12-04'));
    const stocks: WatchedStock[] = [STOCKS[0], { symbol: 'MSFT', market: 'US', cik: 789019 }];
    for (const [symbol, id] of [['AAPL', 1001], ['MSFT', 1002]] as const) {
      env.store.putInstrument(symbol, id, symbol, '2026-12-04T14:00:00.000Z');
      env.store.putCandles(id, 'OneDay', FIXTURE.cases.AAPL.daily, '2026-12-04T14:00:00.000Z');
    }
    const broker: MarketBroker = {
      search: async symbol => [{ instrumentId: symbol === 'MSFT' ? 1002 : 1001, symbol, displayName: symbol, exchangeId: null, isCurrentlyTradable: true, currentRate: null }],
      rates: async ids => ids.map(id => ({ ...RATES[1001], instrumentId: id, date: new Date(env.clock.now()).toISOString() })),
      candles: async (_id: number, interval: CandleInterval, count: number) => {
        if (interval !== 'FiveMinutes') return reply(FIXTURE.cases.AAPL.daily.slice(-count));
        const asked = env.clock.now();
        env.clock.advance(8000);
        return reply(today.filter(bar => Date.parse(bar.fromDate) <= asked).slice(-count));
      },
    };
    // 14:44:50 UTC is 09:44:50 in New York; the 09:40 bar ends at 14:45:00.
    env.clock.advance(Date.parse('2026-12-04T14:44:50Z') - env.clock.now());
    const poller = createPoller({ broker, store: env.store, stocks, finnhub: null, edgar: null, clock: env.clock });
    await poller.runDue();
    const saved = (symbol: string) => env.store.snapshots(symbol).map(({ at, data }) => {
      const { indicators } = data as { indicators: { sessionComplete: boolean; minutesSinceOpen: number } };
      return [at, indicators.sessionComplete, indicators.minutesSinceOpen];
    });
    // AAPL: asked 14:44:50, answered 14:44:58, its snapshot at once, before the 09:40 bar ended.
    assert.deepEqual(saved('AAPL'), [['2026-12-04T14:44:58.000Z', true, 14]]);
    // MSFT: asked 14:44:58 and answered 14:45:06, after the 09:40 bar ended, so asked again at 14:45:06.
    assert.deepEqual(saved('MSFT'), [['2026-12-04T14:45:14.000Z', true, 15]]);
    const versions = env.store.db.prepare(`SELECT asked_at, fetched_at FROM candles WHERE instrument_id = 1002 AND interval = 'FiveMinutes' AND from_date = '2026-12-04T14:40:00.000Z' ORDER BY ord`).all();
    assert.deepEqual(versions.map(row => [row.asked_at, row.fetched_at]), [
      ['2026-12-04T14:44:58.000Z', '2026-12-04T14:45:06.000Z'], ['2026-12-04T14:45:06.000Z', '2026-12-04T14:45:14.000Z']]);
  } finally { env.cleanup(); }
});

test('Spec polling: a 5-minute read refused with a 429 before the bar ended and answered by its retry after it counts the bar finished, with no third read', { timeout: 10_000 }, async () => {
  const env = setup();
  try {
    const today = FIXTURE.cases.AAPL.fiveMinute.filter(bar => bar.fromDate.startsWith('2026-12-04'));
    env.store.putInstrument('AAPL', 1001, 'Apple', '2026-12-04T14:00:00.000Z');
    env.store.putCandles(1001, 'OneDay', FIXTURE.cases.AAPL.daily, '2026-12-04T14:00:00.000Z');
    // eToro's answers on the wire: the first 5-minute request gets a 429 asking for a 5-second wait.
    const fiveMinuteSent: number[] = [];
    const { request } = scriptedRequest(sent => {
      const now = env.clock.now();
      const json = (body: unknown) => ({ status: 200, body: JSON.stringify(body) });
      if (sent.url.pathname.endsWith('/search')) {
        return json({ items: [{ instrumentId: 1001, internalSymbolFull: 'AAPL', displayname: 'Apple', isCurrentlyTradable: true }] });
      }
      if (sent.url.pathname.endsWith('/rates')) return json({ rates: [{ ...RATES[1001], date: new Date(now).toISOString() }] });
      if (sent.url.pathname.includes('/OneDay/')) return json({ interval: 'OneDay', candles: [{ instrumentId: 1001, candles: FIXTURE.cases.AAPL.daily }] });
      fiveMinuteSent.push(now);
      if (fiveMinuteSent.length === 1) return { status: 429, headers: { 'retry-after': '5' } };
      return json({ interval: 'FiveMinutes', candles: [{ instrumentId: 1001, candles: today.filter(bar => Date.parse(bar.fromDate) <= now) }] });
    });
    const send = createTransport({ request, clock: env.clock });
    const credentials = { app: 'example-public-key', user: 'example-private-key' };
    const broker = createEtoroBroker({ send, vault: { read: async () => credentials, write: async () => credentials } });
    // 14:44:58 UTC is 09:44:58 in New York; the 09:40 bar ends at 14:45:00.
    env.clock.advance(Date.parse('2026-12-04T14:44:58Z') - env.clock.now());
    const poller = createPoller({ broker, store: env.store, stocks: [STOCKS[0]], finnhub: null, edgar: null, clock: env.clock });
    let done = false;
    const round = poller.runDue().then(() => { done = true; });
    for (let waited = 0; !done && waited < 60; waited++) { await tick(); if (env.clock.sleeping > 0) env.clock.advance(1000); }
    await round;
    assert.equal(fiveMinuteSent.length, 2);
    const [refused, answered] = fiveMinuteSent;
    assert.ok(refused < Date.parse('2026-12-04T14:45:00Z') && answered >= Date.parse('2026-12-04T14:45:00Z'));
    const versions = env.store.db.prepare(`SELECT asked_at FROM candles WHERE instrument_id = 1001 AND interval = 'FiveMinutes' AND from_date = '2026-12-04T14:40:00.000Z'`).all();
    assert.deepEqual(versions.map(row => row.asked_at), [new Date(answered).toISOString()]);
    const [snapshot] = env.store.snapshots('AAPL');
    // Every slot from the 09:30 open through the 09:40 bar has ended and was read after it ended.
    const { sessionComplete, minutesSinceOpen } = (snapshot.data as { indicators: { sessionComplete: boolean; minutesSinceOpen: number } }).indicators;
    assert.deepEqual([sessionComplete, minutesSinceOpen], [true, 15]);
  } finally { env.cleanup(); }
});

test('Spec replay: a write in the same millisecond as a snapshot, after it, through another connection or after a reopen, keeps its read time and stays out of the snapshot', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-cutoff-'));
  const file = join(dir, 'market.sqlite');
  const first = openMarketStore(file);
  const other = openMarketStore(file);
  try {
    const at = '2026-12-04T17:00:00.000Z';
    first.putInstrument('AAPL', 1001, 'Apple', '2026-12-04T14:00:00.000Z');
    first.putSnapshot('AAPL', at, SNAPSHOT_RULES, () => buildSnapshot(first, STOCKS[0], new Date(at)));
    // Another connection, as another process or a poller started again would hold.
    noteOrderState(other, 1001, { state: 'pending', waitingForMarket: true }, at);
    other.putRates([{ ...RATES[1001], date: '2026-12-04T16:59:58.000Z' }], at);
    first.close();
    const reopened = openMarketStore(file);
    try {
      reopened.putCandles(1001, 'OneDay', DAILY[1001], at);
      assert.deepEqual((reopened.db.prepare('SELECT at FROM session_flags').all() as { at: string }[]).map(row => row.at), [at]);
      assert.deepEqual((reopened.db.prepare('SELECT DISTINCT fetched_at FROM candles').all() as { fetched_at: string }[]).map(row => row.fetched_at), [at]);
      // The writes count from that moment on: a snapshot built now sees the quote, status 11 and the bars.
      assert.equal(reopened.latestRate(1001, at)!.lastExecution, RATES[1001].lastExecution);
      const live = buildSnapshot(reopened, STOCKS[0], new Date(at));
      assert.deepEqual([live.session, live.indicators!.priorClose], ['closed', 236.4]);
      const [saved] = reopened.snapshots('AAPL');
      const before = saved.data as { session: string; indicators: { priorClose: number | null; price: number | null } };
      assert.deepEqual([before.session, before.indicators.priorClose, before.indicators.price], ['unknown', null, null]);
      assert.ok(isDeepStrictEqual(JSON.parse(JSON.stringify(replaySnapshot(reopened, STOCKS[0], saved))), saved.data));
    } finally { reopened.close(); }
  } finally { other.close(); rmSync(dir, { recursive: true, force: true }); }
});

// Formal verification (bounded check, every order of 6 events in one millisecond, 720 orders): every
// stored snapshot is rebuilt the same from the file alone, whatever any writer stores in the same
// millisecond after it. Each order runs on a fresh SQLite file that already holds a minute-old round
// of reads, with two connections to it, against stand-ins whose answers change on every call: a
// sessions round and a 5-minute bar read by one poller, a quote read by a second poller on the other
// connection (a poller started again, or another process), a news item and an order status 11 written
// straight through the other connection, and a snapshot, then a closing snapshot in the same
// millisecond. The expected answer is each snapshot as stored when it was built.
const EVENTS = ['sessions', 'rates', 'fiveMinute', 'news', 'orderStatus', 'snapshot'] as const;
function orders<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, i) => orders([...items.slice(0, i), ...items.slice(i + 1)]).map(rest => [item, ...rest]));
}

test('Formal replay: snapshots rebuild the same whatever any writer stores in the same millisecond after them', async () => {
  const all = orders(EVENTS);
  assert.equal(all.length, 720);
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-orders-'));
  const file = join(dir, 'market.sqlite');
  const store = openMarketStore(file);
  const other = openMarketStore(file);
  try {
    for (const order of all) {
      resetMarketStore(store);
      const clock = manualClock(Date.parse('2026-12-04T16:59:00Z'));
      let call = 0;
      const broker: MarketBroker = {
        search: async symbol => [{ instrumentId: IDS[symbol], symbol, displayName: symbol, exchangeId: null, isCurrentlyTradable: (call++ % 2) === 0, currentRate: null }],
        rates: async ids => ids.map(id => ({ ...RATES[id as 1001 | 7078], lastExecution: 239 + (call++) / 100, date: new Date(clock.now()).toISOString() })),
        candles: async (id, interval) => reply(interval === 'OneDay' ? DAILY[id] : [{ fromDate: '2026-12-04T16:55:00Z', open: 239.4, high: 239.6 + (call++) / 100, low: 239.1, close: 239.5, volume: 374000 + call }]),
      };
      const poller = createPoller({ broker, store, stocks: STOCKS, finnhub: null, edgar: null, clock });
      const second = createPoller({ broker, store: other, stocks: STOCKS, finnhub: null, edgar: null, clock });
      await poller.runDue();
      clock.advance(60_000);
      const now = () => new Date(clock.now()).toISOString();
      for (const event of order) {
        if (event === 'sessions') await poller.refreshSessions();
        else if (event === 'rates') await second.pollRates(true);
        else if (event === 'fiveMinute') await poller.pollCandles('FiveMinutes', false);
        else if (event === 'news') other.putNews({ source: 'finnhub', externalId: String(call++), headline: `Apple story ${call}`, summary: null, url: null, publisher: 'Reuters', publishedAt: '2026-12-04T16:50:00.000Z' }, 'AAPL', now());
        else if (event === 'orderStatus') noteOrderState(other, 1001, { state: 'pending', waitingForMarket: true }, now());
        else poller.takeSnapshots();
      }
      poller.takeSnapshots();
      for (const stock of STOCKS) {
        for (const snapshot of store.snapshots(stock.symbol)) {
          const rebuilt = JSON.parse(JSON.stringify(replaySnapshot(store, stock, snapshot)));
          assert.ok(isDeepStrictEqual(rebuilt, snapshot.data), `${order.join(' ')}: ${stock.symbol} at ${snapshot.at}`);
        }
      }
    }
  } finally {
    store.close();
    other.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// Intent: every trading-loop tick that falls 30 s after the round that last read quotes reads them
// again, so each tick decides on a quote its own poll just read.
// Rule: a poll round that starts 30 s after the round that last read quotes reads quotes again, however
// long the open-flag searches, their synchronous start or the quote answer held up that earlier round,
// and even when the wall clock shows a little under 30 s between them, down to 29.75 s; a round that
// starts sooner reads none, so quotes stay about 30 s apart.
// Formal verification (bounded check, every case of the lists below, 240 cases of up to three rounds): a
// fresh or warm start; each search answering after 0 ms, 250 ms or 9 s, after 0 or 5 ms of synchronous
// start; the quote answer after 0 ms or 4 s; the second round 29.749 s, 29.75 s, 29.999 s, 30 s or 5 min
// after the first, when the open-flag searches run again; the third 29.749 s or 30 s after the second.
test('Formal quote timing: a round 30 s after the round that last read quotes reads them again, whatever held up that round', async () => {
  const QUOTE_ROUND_MS = 29_750;
  const SECOND = [29_749, 29_750, 29_999, 30_000, 300_000];
  const THIRD = [29_749, 30_000];
  let cases = 0;
  let rounds = 0;
  let quoting = 0;
  let quiet = 0;
  for (const fresh of [true, false]) for (const searchMs of [0, 250, 9_000]) for (const syncMs of [0, 5]) for (const ratesMs of [0, 4_000]) {
    for (const second of SECOND) for (const third of THIRD) {
      cases++;
      const clock = manualClock(Date.parse('2026-12-04T15:00:00Z'));
      const store = openMarketStore(':memory:');
      try {
        if (!fresh) {
          store.putInstrument('AAPL', 1001, 'Apple', '2026-12-04T14:00:00.000Z');
          store.putInstrument('VOD.L', 7078, 'Vodafone', '2026-12-04T14:00:00.000Z');
          noteSearchFlag(store, { instrumentId: 1001, isCurrentlyTradable: true }, '2026-12-04T14:59:00.000Z');
        }
        let quoteReads = 0;
        const broker: MarketBroker = {
          // The synchronous start runs before the search's promise is handed back, as a request's does.
          search: symbol => {
            clock.advance(syncMs);
            return (async () => {
              await null;
              clock.advance(searchMs);
              return [{ instrumentId: IDS[symbol], symbol, displayName: symbol, exchangeId: null, isCurrentlyTradable: symbol === 'AAPL', currentRate: null }];
            })();
          },
          rates: async ids => {
            quoteReads++;
            await null;
            clock.advance(ratesMs);
            return ids.map(id => ({ ...RATES[id as 1001 | 7078], date: new Date(clock.now()).toISOString() }));
          },
          candles: async () => reply([]),
        };
        const poller = createPoller({ broker, store, stocks: STOCKS, finnhub: null, edgar: null, clock });
        const start = clock.now();
        let lastQuoteRound: number | null = null;
        for (const [index, at] of [start, start + second, start + second + third].entries()) {
          // Each round starts after the one before finished, as a tick does.
          assert.ok(clock.now() <= at, 'the round before was still running');
          clock.advance(at - clock.now());
          const before = quoteReads;
          await poller.runDue();
          const read = quoteReads > before;
          const expected: boolean = lastQuoteRound === null || at - lastQuoteRound >= QUOTE_ROUND_MS;
          assert.equal(read, expected, `${fresh ? 'fresh' : 'warm'} start; searches answer ${searchMs} ms after ${syncMs} ms of synchronous start; quotes answer after ${ratesMs} ms; round ${index + 1} at +${(at - start) / 1000} s`);
          rounds++;
          if (read) { quoting++; lastQuoteRound = at; } else quiet++;
        }
      } finally { store.close(); }
    }
  }
  // Every round of every case ran. Of the 10 pairs of later spacings, a second round 29.749 s after the
  // first reads nothing (2 pairs), and a third round 29.749 s after a second that read quotes reads nothing
  // (4 pairs): 24 rounds read quotes and 6 do not, for each of the 24 other combinations.
  assert.deepEqual({ cases, rounds, quoting, quiet }, { cases: 240, rounds: 720, quoting: 576, quiet: 144 });
});
