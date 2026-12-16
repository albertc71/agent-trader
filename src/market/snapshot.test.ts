// Intent: the approved market data part - store everything in SQLite for replay, so a snapshot of what
// the trader knew at a moment can be rebuilt later from the file alone. Prices sit at the level of the
// generated AAPL bars in the fixture (around 220 to 250, daily ranges of 4 to 8, volumes of 4 to 50 million).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openMarketStore } from './store.ts';
import { resetMarketStore } from './test-store.ts';
import type { MarketStore } from './store.ts';
import { buildSnapshot, FIVE_MINUTE_HISTORY, replayOutcome, SNAPSHOT_RULES, UK_NEWS_NOTE } from './snapshot.ts';
import { computeIndicators } from './indicators.ts';
import { NYSE_HOLIDAYS } from './test-nyse-days.ts';
import { LSE_HOLIDAYS } from './test-lse-days.ts';
import { latestAtr } from '../lab/indicators.ts';
import { noteSearchFlag } from './sessions.ts';
import { createEtoroBroker } from '../broker/adapters/etoro/broker.ts';
import type { Candle } from '../broker/adapter.ts';
import type { WatchedStock } from '../watchlist.ts';

const AAPL = { symbol: 'AAPL', market: 'US' as const, cik: 320193 };
const ID = 1001;
const DAY_MS = 86_400_000;

function seeded(seed: number) {
  let state = seed >>> 0;
  return () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 2 ** 32; };
}

// Formal verification (property test, seed 20261205, 200 cases): a snapshot rebuilt at moment T from
// the finished store equals the snapshot built at T when the store held only what had been read by
// then, whatever was read afterwards. Each case varies 80 days of daily history, then 40 to 80 reads
// a few minutes apart in random order - an instrument id resolved at a random point, open flags
// (open, closed or missing), quotes, revisions of today's daily bar, 5-minute bars, news items (some
// repeated) and filings - and the moment T among them. The expected answer is the snapshot built at
// T itself; the rebuild must equal it.
test('Formal replay: a snapshot rebuilt at its moment equals the one built then, whatever was read later', () => {
  const random = seeded(20261205);
  const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)];
  const between = (low: number, high: number) => low + random() * (high - low);
  const cents = (value: number) => Math.round(value * 100) / 100;
  const store = openMarketStore(':memory:');
  try {
    for (let n = 0; n < 200; n++) {
      resetMarketStore(store);
      const start = Date.parse('2026-12-03T14:00:00Z');
      const history: Candle[] = [];
      let close = between(220, 250);
      for (let d = 80; d >= 1; d--) {
        const open = cents(close + between(-3, 3));
        const high = cents(Math.max(open, close) + between(0, 5));
        const low = cents(Math.min(open, close) - between(0, 5));
        close = cents(between(low, high));
        history.push({ fromDate: new Date(Date.parse('2026-12-03T00:00:00Z') - d * DAY_MS).toISOString(), open, high, low, close, volume: Math.round(between(4e6, 5e7)) });
      }
      const reads: ((store: MarketStore, at: string) => void)[] = [(s, at) => s.putCandles(ID, 'OneDay', history, at)];
      const count = 40 + Math.floor(random() * 41);
      const resolveAt = Math.floor(random() * count);
      const seen: { headline: string; minutesBefore: number }[] = [];
      for (let r = 0; r < count; r++) {
        if (r === resolveAt) { reads.push((s, at) => s.putInstrument('AAPL', ID, 'Apple', at)); continue; }
        const kind = pick(['flag', 'rate', 'rate', 'daily', 'five', 'news', 'filing'] as const);
        const price = cents(between(228, 244));
        if (kind === 'flag') { const open = pick([true, false, null]); reads.push((s, at) => noteSearchFlag(s, { instrumentId: ID, isCurrentlyTradable: open }, at)); }
        if (kind === 'rate') reads.push((s, at) => s.putRates([{ instrumentId: ID, ask: cents(price + 0.01), bid: price, lastExecution: random() < 0.8 ? price : null, date: at }], at));
        if (kind === 'daily') {
          const low = cents(price - between(0, 4)), high = cents(price + between(0, 4)), volume = Math.round(between(1e6, 3e7));
          reads.push((s, at) => s.putCandles(ID, 'OneDay', [{ fromDate: `${at.slice(0, 10)}T00:00:00Z`, open: cents(close + 0.5), high, low, close: price, volume }], at));
        }
        if (kind === 'five') {
          const volume = Math.round(between(5e4, 6e5));
          reads.push((s, at) => s.putCandles(ID, 'FiveMinutes', [{ fromDate: new Date(Math.floor(Date.parse(at) / 300_000) * 300_000).toISOString(), open: price, high: cents(price + 0.3), low: cents(price - 0.3), close: price, volume }], at));
        }
        if (kind === 'news') {
          const story = seen.length > 0 && random() < 0.3 ? pick(seen) : { headline: `Apple story ${n}-${r}`, minutesBefore: Math.floor(between(0, 600)) };
          seen.push(story);
          reads.push((s, at) => s.putNews({ source: 'finnhub', externalId: story.headline, headline: story.headline, summary: null, url: null, publisher: 'Reuters',
            publishedAt: new Date(Date.parse(at) - story.minutesBefore * 60_000).toISOString() }, 'AAPL', at));
        }
        if (kind === 'filing') {
          const accession = `0000320193-26-${String(n * 100 + r).padStart(6, '0')}`;
          reads.push((s, at) => s.putFiling({ accession, cik: 320193, symbol: 'AAPL', form: pick(['4', '8-K', '10-Q']), filedOn: at.slice(0, 10), acceptedAt: at, description: null,
            url: `https://www.sec.gov/Archives/edgar/data/320193/${accession.replace(/-/g, '')}/doc.htm` }, at));
        }
      }
      let time = start;
      const times = reads.map(() => (time += Math.floor(between(1, 8)) * 60_000));
      const moment = 1 + Math.floor(random() * (reads.length - 1));
      for (let r = 0; r < moment; r++) reads[r](store, new Date(times[r]).toISOString());
      const at = new Date(times[moment - 1] + Math.floor(between(0, 60)) * 1000);
      const then = JSON.parse(JSON.stringify(buildSnapshot(store, AAPL, at)));
      for (let r = moment; r < reads.length; r++) reads[r](store, new Date(times[r]).toISOString());
      const rebuilt = JSON.parse(JSON.stringify(buildSnapshot(store, AAPL, at)));
      assert.deepEqual(rebuilt, then, `case ${n}`);
    }
  } finally { store.close(); }
});

// The fixture holds the generated AAPL and VOD.L bars, cut at noon New York and noon London on Friday
// 4 Dec; the quote, news item and filing are shaped as eToro, Finnhub and the SEC return them.
const bars = JSON.parse(readFileSync(new URL('../fixtures/generated-candles.json', import.meta.url), 'utf8')) as { cases: Record<string, { daily: Candle[]; fiveMinute: Candle[] }> };

test('Spec snapshot: the price is the last trade, else the bid-ask midpoint, and news and filings carry their age in minutes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-snapshot-'));
  const store = openMarketStore(join(dir, 'market.sqlite'));
  try {
    store.putInstrument('AAPL', ID, 'Apple', '2026-12-04T16:00:00.000Z');
    store.putCandles(ID, 'OneDay', bars.cases.AAPL.daily, '2026-12-04T16:59:00.000Z');
    store.putCandles(ID, 'FiveMinutes', bars.cases.AAPL.fiveMinute, '2026-12-04T16:59:00.000Z');
    noteSearchFlag(store, { instrumentId: ID, isCurrentlyTradable: true }, '2026-12-04T16:58:00.000Z');
    store.putRates([{ instrumentId: ID, ask: 239.21, bid: 239.19, lastExecution: 239.2, date: '2026-12-04T16:59:20.000Z' }], '2026-12-04T16:59:30.000Z');
    store.putNews({ source: 'finnhub', externalId: '137000001', headline: 'Apple supplier raises forecast', summary: null, url: 'https://www.reuters.com/technology/apple-supplier/',
      publisher: 'Reuters', publishedAt: '2026-12-04T16:48:00.000Z' }, 'AAPL', '2026-12-04T16:55:00.000Z');
    store.putFiling({ accession: '0000320193-26-000101', cik: 320193, symbol: 'AAPL', form: '8-K', filedOn: '2026-12-03', acceptedAt: '2026-12-03T21:30:00.000Z',
      description: 'Current report', url: 'https://www.sec.gov/Archives/edgar/data/320193/000032019326000101/aapl-8k.htm' }, '2026-12-04T10:00:00.000Z');
    const noon = buildSnapshot(store, AAPL, new Date('2026-12-04T17:00:00.000Z'));
    assert.equal(noon.indicators!.price, 239.2);
    assert.equal(noon.session, 'open');
    assert.equal(noon.buckets!.quote, 'quote fresh');
    // 239.20 sits 1.40 over Thursday's 237.80 high.
    assert.equal(noon.buckets!.priorHigh, 'above prior-day high');
    assert.deepEqual(noon.news, [{ headline: 'Apple supplier raises forecast', publisher: 'Reuters', url: 'https://www.reuters.com/technology/apple-supplier/', ageMinutes: 12, age: 'breaking, under 15 minutes old' }]);
    assert.deepEqual(noon.filings, [{ headline: '8-K: Current report', publisher: 'SEC EDGAR', url: 'https://www.sec.gov/Archives/edgar/data/320193/000032019326000101/aapl-8k.htm', ageMinutes: 1170, age: 'earlier today or overnight' }]);

    store.putRates([{ instrumentId: ID, ask: 239.31, bid: 239.25, lastExecution: null, date: '2026-12-04T17:00:10.000Z' }], '2026-12-04T17:00:15.000Z');
    const later = buildSnapshot(store, AAPL, new Date('2026-12-04T17:01:30.000Z'));
    assert.equal(later.indicators!.price, 239.28);
    assert.equal(later.buckets!.quote, 'quote stale');
    // A last trade of 0 is no price: the midpoint stands in.
    store.putRates([{ instrumentId: ID, ask: 239.31, bid: 239.25, lastExecution: 0, date: '2026-12-04T17:01:40.000Z' }], '2026-12-04T17:01:45.000Z');
    assert.equal(buildSnapshot(store, AAPL, new Date('2026-12-04T17:02:00.000Z')).indicators!.price, 239.28);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('Spec snapshot: a UK stock gets chart figures and the chart-and-plan-only note instead of news and filings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-snapshot-'));
  const store = openMarketStore(join(dir, 'market.sqlite'));
  try {
    store.putInstrument('VOD.L', 7078, 'Vodafone Group PLC', '2026-12-04T08:00:00.000Z');
    store.putCandles(7078, 'OneDay', bars.cases['VOD.L'].daily, '2026-12-04T11:59:00.000Z');
    store.putCandles(7078, 'FiveMinutes', bars.cases['VOD.L'].fiveMinute, '2026-12-04T11:59:00.000Z');
    const vod = buildSnapshot(store, { symbol: 'VOD.L', market: 'UK' }, new Date('2026-12-04T12:00:00.000Z'));
    assert.equal(vod.news, UK_NEWS_NOTE);
    assert.equal(vod.filings, UK_NEWS_NOTE);
    assert.equal(vod.indicators!.priorClose, 68.95);
    assert.equal(vod.buckets!.quote, 'no quote');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

// Intent: a London stock reads closed whenever LSE is shut, even before eToro has named its instrument; inside
// the hours nothing yet says whether it trades, so it stays unknown. LSE closes at 12:30 on Thursday 24 Dec
// 2026 and is shut on Friday 25 Dec; London is on GMT.
test('Spec snapshot: a London stock with no instrument id yet reads unknown at 12:00 on the 24 Dec half day, and closed from 12:30 and on 25 Dec', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-snapshot-'));
  const store = openMarketStore(join(dir, 'market.sqlite'));
  try {
    const session = (at: string) => buildSnapshot(store, { symbol: 'VOD.L', market: 'UK' }, new Date(at)).session;
    assert.deepEqual(['2026-12-24T12:00:00.000Z', '2026-12-24T12:30:00.000Z', '2026-12-25T10:00:00.000Z'].map(session), ['unknown', 'closed', 'closed']);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

// Intent: a London stock's snapshot follows LSE's real hours. On the 24 Dec 2026 half day the session ends at
// 12:30, so the 12:25 bar counts and neither the 12:30 closing-auction bar nor a trade at 12:40 does; on
// Tuesday 29 Dec, the next regular day after the 25 and 28 Dec holidays, the volume history counts the half
// day as a whole session of 08:00 to 12:30 and leaves out bars sent on the 28 Dec holiday. London is on GMT.
// Prices sit at VOD.L's level in the fixture (around 69 to 71), volumes at a few hundred thousand shares a
// 5-minute bar, with millions in the closing auction.
test('Spec snapshot: on the 24 Dec half day a London session ends with the 12:25 bar, and on 29 Dec the volume history counts the half day but not the holiday', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-snapshot-'));
  const store = openMarketStore(join(dir, 'market.sqlite'));
  const cents = (value: number) => Math.round(value * 100) / 100;
  const slots = (date: string, count: number, bar: (slot: number) => Omit<Candle, 'fromDate'>) =>
    Array.from({ length: count }, (_, slot) => ({ fromDate: new Date(Date.parse(`${date}T08:00:00Z`) + slot * 300_000).toISOString(), ...bar(slot) }));
  const ordinary = () => ({ open: 69.8, high: 69.85, low: 69.75, close: 69.8, volume: 600_000 });
  try {
    store.putInstrument('VOD.L', 7078, 'Vodafone Group PLC', '2026-12-21T07:55:00.000Z');
    for (const date of ['2026-12-21', '2026-12-22', '2026-12-23']) store.putCandles(7078, 'FiveMinutes', slots(date, 102, ordinary), `${date}T16:35:00.000Z`);
    // 08:00 to 12:25 rising a penny a bar, then the 12:30 closing auction and a 12:35 bar after the close.
    const halfDay = slots('2026-12-24', 56, slot => {
      if (slot === 54) return { open: 70.6, high: 70.9, low: 70.55, close: 70.85, volume: 5_000_000 };
      if (slot === 55) return { open: 70.85, high: 70.95, low: 70.8, close: 70.9, volume: 20_000 };
      const open = cents(70 + slot * 0.01);
      return { open, high: cents(open + 0.05), low: cents(open - 0.05), close: open, volume: 400_000 };
    });
    store.putCandles(7078, 'FiveMinutes', halfDay, '2026-12-24T12:44:30.000Z');
    store.putRates([{ instrumentId: 7078, ask: 71.25, bid: 71.15, lastExecution: 71.2, date: '2026-12-24T12:40:00.000Z' }], '2026-12-24T12:40:05.000Z');
    const halfDaySnapshot = buildSnapshot(store, { symbol: 'VOD.L', market: 'UK' }, new Date('2026-12-24T12:45:00.000Z'));
    const i = halfDaySnapshot.indicators!;
    // The 12:25 bar is slot 53: high 70.53 + 0.05. 54 bars of 400,000 from 08:00 to 12:25, 270 minutes.
    assert.deepEqual([halfDaySnapshot.session, i.sessionOpen, i.sessionHigh, i.sessionLow, i.volumeToday, i.minutesSinceOpen, i.sessionComplete],
      ['closed', 70, 70.58, 69.95, 21_600_000, 270, true]);

    store.putCandles(7078, 'FiveMinutes', slots('2026-12-28', 102, () => ({ open: 70, high: 70, low: 70, close: 70, volume: 1_000 })), '2026-12-28T16:35:00.000Z');
    store.putCandles(7078, 'FiveMinutes', slots('2026-12-29', 24, ordinary), '2026-12-29T10:00:20.000Z');
    const next = buildSnapshot(store, { symbol: 'VOD.L', market: 'UK' }, new Date('2026-12-29T10:00:30.000Z')).indicators!;
    // Three sessions of 102 bars of 600,000 and the half day's 21,600,000: (3 x 61,200,000 + 21,600,000) / 4.
    assert.deepEqual([next.volumeDays, next.averageVolume20, next.volumeToday], [4, 51_300_000, 14_400_000]);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('Spec snapshot: a quote stamped well after it was read has a broken time and is not fresh', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-snapshot-'));
  const store = openMarketStore(join(dir, 'market.sqlite'));
  try {
    store.putInstrument('AAPL', ID, 'Apple', '2026-12-04T16:00:00.000Z');
    store.putCandles(ID, 'OneDay', bars.cases.AAPL.daily, '2026-12-04T17:00:05.000Z');
    store.putCandles(ID, 'FiveMinutes', bars.cases.AAPL.fiveMinute, '2026-12-04T17:00:05.000Z');
    store.putRates([{ instrumentId: ID, ask: 242.01, bid: 241.99, lastExecution: 242, date: '2026-12-04T17:05:00.000Z' }], '2026-12-04T17:00:10.000Z');
    const future = buildSnapshot(store, AAPL, new Date('2026-12-04T17:00:30.000Z'));
    assert.equal(future.buckets!.quote, 'no quote');
    assert.equal(future.indicators!.price, 239.4);
    // Within a minute of the read, eToro's clock running ahead stands for the read itself, 20 s old.
    store.putRates([{ instrumentId: ID, ask: 242.01, bid: 241.99, lastExecution: 242, date: '2026-12-04T17:00:50.000Z' }], '2026-12-04T17:00:20.000Z');
    const ahead = buildSnapshot(store, AAPL, new Date('2026-12-04T17:00:40.000Z'));
    assert.deepEqual([ahead.indicators!.price, ahead.buckets!.quote], [242, 'quote fresh']);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('Spec snapshot: quotes are chosen by the moment they stand for, and one whose time cannot be read is not used', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-snapshot-'));
  const store = openMarketStore(join(dir, 'market.sqlite'));
  try {
    store.putInstrument('AAPL', ID, 'Apple', '2026-12-04T16:00:00.000Z');
    store.putCandles(ID, 'OneDay', bars.cases.AAPL.daily, '2026-12-04T17:00:05.000Z');
    store.putCandles(ID, 'FiveMinutes', bars.cases.AAPL.fiveMinute, '2026-12-04T17:00:05.000Z');
    // Read at 17:00:00 with eToro's clock 45 s ahead: it stands for 17:00:00.
    store.putRates([{ instrumentId: ID, ask: 240.01, bid: 239.99, lastExecution: 240, date: '2026-12-04T17:00:45.000Z' }], '2026-12-04T17:00:00.000Z');
    // Read at 17:00:30 and quoted at 17:00:25: the newer of the two.
    store.putRates([{ instrumentId: ID, ask: 241.01, bid: 240.99, lastExecution: 241, date: '2026-12-04T17:00:25.000Z' }], '2026-12-04T17:00:30.000Z');
    // Read last, with a time that cannot be read.
    store.putRates([{ instrumentId: ID, ask: 289.01, bid: 288.99, lastExecution: 289, date: 'not a time' }], '2026-12-04T17:00:40.000Z');
    const snapshot = buildSnapshot(store, AAPL, new Date('2026-12-04T17:00:50.000Z'));
    assert.deepEqual([snapshot.indicators!.price, snapshot.buckets!.quote], [241, 'quote fresh']);
    // 61 s after 17:00:25 the chosen quote is stale; the 17:00:45 stamp would still have read fresh.
    const later = buildSnapshot(store, AAPL, new Date('2026-12-04T17:01:26.000Z'));
    assert.deepEqual([later.indicators!.price, later.buckets!.quote], [241, 'quote stale']);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('Spec snapshot: a quote time eToro sends as a number or an object is a broken time, unlike a quote sent with no time', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-snapshot-'));
  const store = openMarketStore(join(dir, 'market.sqlite'));
  const MSFT = 1002;
  let answer: unknown[] = [];
  const broker = createEtoroBroker({ vault: { read: async () => ({ app: 'example-public-key', user: 'example-demo-read-key' }), write: async () => { throw new Error('read only'); } }, send: async () => ({ rates: answer }) });
  try {
    store.putInstrument('AAPL', ID, 'Apple', '2026-12-04T16:00:00.000Z');
    store.putCandles(ID, 'OneDay', bars.cases.AAPL.daily, '2026-12-04T17:00:05.000Z');
    store.putCandles(ID, 'FiveMinutes', bars.cases.AAPL.fiveMinute, '2026-12-04T17:00:05.000Z');
    store.putRates([{ instrumentId: ID, ask: 241.01, bid: 240.99, lastExecution: 241, date: '2026-12-04T17:00:25.000Z' }], '2026-12-04T17:00:30.000Z');
    // 17:00:39 as epoch milliseconds, then as an object: neither is the text time eToro documents.
    for (const [date, at] of [[1796403639000, '2026-12-04T17:00:40.000Z'], [{ seconds: 1796403639 }, '2026-12-04T17:00:41.000Z']] as const) {
      answer = [{ instrumentID: ID, ask: 289.01, bid: 288.99, lastExecution: 289, date },
        { instrumentID: MSFT, ask: 480.02, bid: 479.98, lastExecution: 480, date: '2026-12-04T17:00:39Z' }];
      const rates = await broker.rates([ID, MSFT]);
      assert.deepEqual(rates.map(rate => [rate.instrumentId, rate.lastExecution, rate.date]), [[ID, 289, ''], [MSFT, 480, '2026-12-04T17:00:39Z']]);
      store.putRates(rates, at);
    }
    const snapshot = buildSnapshot(store, AAPL, new Date('2026-12-04T17:00:50.000Z'));
    assert.deepEqual([snapshot.indicators!.price, snapshot.buckets!.quote], [241, 'quote fresh']);
    assert.deepEqual([store.latestRate(MSFT, '2026-12-04T17:00:50.000Z')?.lastExecution, store.latestRate(MSFT, '2026-12-04T17:00:50.000Z')?.quotedAt], [480, '2026-12-04T17:00:39.000Z']);
    // A quote with no time stands for the moment it was read.
    answer = [{ instrumentID: ID, ask: 242.01, bid: 241.99, lastExecution: 242 }];
    const untimed = await broker.rates([ID]);
    assert.equal(untimed[0].date, null);
    store.putRates(untimed, '2026-12-04T17:00:45.000Z');
    const after = buildSnapshot(store, AAPL, new Date('2026-12-04T17:00:50.000Z'));
    assert.deepEqual([after.indicators!.price, after.buckets!.quote], [242, 'quote fresh']);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

// AAPL opens at 237.13 on 4 Dec in the generated bars, 0.12 ATR above its prior close of 236.40, short of a
// gap. With the 3 Dec close moved down to 234.00 the open is a gap up, and every 4 Dec bar stays above it
// (the lowest, 236.62, is the 09:30 New York bar). With the 10:50 New York bar missing, a quote at 233.90
// in its slot decides the gap bucket: a trade there shows the gap filled, a bid-ask midpoint shows nothing traded.
// The fixture is a file the version before rule versions wrote with its own code: AAPL's generated bars for
// 4 Dec and a newest quote at 17:00:08 with no trade, its bid-ask midpoint 236.20 below every bar's low.
// That version counted the midpoint in the session low; today's rules count only trades (236.62).
test('Spec replay: a snapshot built under earlier calculation rules is kept as saved and reported apart from one that no longer rebuilds the same', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-snapshot-'));
  const file = join(dir, 'market.sqlite');
  try {
    const old = new DatabaseSync(file);
    old.exec(readFileSync(new URL('../fixtures/market-before-rule-versions.sql', import.meta.url), 'utf8'));
    old.close();
    const store = openMarketStore(file);
    try {
      const at = '2026-12-04T17:00:10.000Z';
      const [legacy] = store.snapshots('AAPL');
      assert.deepEqual([legacy.rules, (legacy.data as any).indicators.sessionLow], [0, 236.2]);
      assert.equal(replayOutcome(store, AAPL, legacy), 'earlier rules');
      store.putSnapshot('AAPL', at, SNAPSHOT_RULES, () => buildSnapshot(store, AAPL, new Date(at)));
      const [kept, current] = store.snapshots('AAPL');
      assert.deepEqual(kept, legacy);
      assert.deepEqual([current.rules, (current.data as any).indicators.sessionLow], [SNAPSHOT_RULES, 236.62]);
      assert.equal(replayOutcome(store, AAPL, current), 'same');
      assert.equal(replayOutcome(store, AAPL, { ...current, data: { ...(current.data as object), session: 'closed' } }), 'differs');
    } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The fixture is a file the version before finished bars were preferred wrote with its own code: AAPL's
// generated 4 Dec bars to the 09:40 New York bar, read finished at 14:45:02, then a forming 09:40 version with a
// close 0.50 lower, asked at 14:44:58 and saved at 14:45:03, and a snapshot at 14:45:04 that took it.
test('Spec replay: a snapshot that took a forming bar saved after the finished one is reported as built under earlier rules, and kept as saved', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-snapshot-'));
  const file = join(dir, 'market.sqlite');
  try {
    const old = new DatabaseSync(file);
    old.exec(readFileSync(new URL('../fixtures/market-before-finished-bars-preferred.sql', import.meta.url), 'utf8'));
    old.close();
    const store = openMarketStore(file);
    try {
      const at = '2026-12-04T14:45:04.000Z';
      const [earlier] = store.snapshots('AAPL');
      const figures = (saved: { data: unknown }) => {
        const { price, sessionComplete } = (saved.data as { indicators: { price: number; sessionComplete: boolean } }).indicators;
        return [price, sessionComplete];
      };
      assert.deepEqual([earlier.rules, ...figures(earlier)], [1, 236.71, false]);
      assert.equal(replayOutcome(store, AAPL, earlier), 'earlier rules');
      store.putSnapshot('AAPL', at, SNAPSHOT_RULES, () => buildSnapshot(store, AAPL, new Date(at)));
      const [kept, current] = store.snapshots('AAPL');
      assert.deepEqual(kept, earlier);
      assert.deepEqual(figures(current), [237.21, true]);
      assert.equal(replayOutcome(store, AAPL, current), 'same');
    } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Spec snapshot: only a traded price back through the prior close fills the gap, not a bid-ask midpoint', () => {
  for (const [lastExecution, expected] of [[233.9, 'gap up filled'], [null, 'gap up, fill unknown']] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'agent-trader-snapshot-'));
    const store = openMarketStore(join(dir, 'market.sqlite'));
    try {
      store.putInstrument('AAPL', ID, 'Apple', '2026-12-04T14:00:00.000Z');
      store.putCandles(ID, 'OneDay', bars.cases.AAPL.daily.map(bar => bar.fromDate.startsWith('2026-12-03') ? { ...bar, close: 234 } : bar), '2026-12-04T17:00:05.000Z');
      store.putCandles(ID, 'FiveMinutes', bars.cases.AAPL.fiveMinute.filter(bar => Date.parse(bar.fromDate) !== Date.parse('2026-12-04T15:50:00Z')), '2026-12-04T17:00:05.000Z');
      store.putRates([{ instrumentId: ID, ask: 233.95, bid: 233.85, lastExecution, date: '2026-12-04T15:52:00.000Z' }], '2026-12-04T15:52:01.000Z');
      store.putRates([{ instrumentId: ID, ask: 238.01, bid: 237.99, lastExecution: 238, date: '2026-12-04T17:00:10.000Z' }], '2026-12-04T17:00:10.000Z');
      const snapshot = buildSnapshot(store, AAPL, new Date('2026-12-04T17:00:20.000Z'));
      assert.equal(snapshot.buckets!.gap, expected, String(lastExecution));
      assert.equal(snapshot.indicators!.price, 238);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  }
});

test('Spec snapshot: today\'s volume needs the 5-minute bar that just ended, read after it ended', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-snapshot-'));
  const store = openMarketStore(join(dir, 'market.sqlite'));
  try {
    const vod = { symbol: 'VOD.L', market: 'UK' as const };
    const isLast = (bar: Candle) => Date.parse(bar.fromDate) === Date.parse('2026-12-04T11:55:00Z');
    store.putInstrument('VOD.L', 7078, 'Vodafone Group PLC', '2026-12-04T08:00:00.000Z');
    store.putCandles(7078, 'OneDay', bars.cases['VOD.L'].daily, '2026-12-04T11:56:00.000Z');
    store.putCandles(7078, 'FiveMinutes', bars.cases['VOD.L'].fiveMinute.filter(bar => !isLast(bar)), '2026-12-04T11:56:00.000Z');
    const read = () => buildSnapshot(store, vod, new Date('2026-12-04T12:00:30.000Z')).indicators!;
    assert.deepEqual([read().volumeRatio, read().sessionComplete], [null, false]);
    store.putCandles(7078, 'FiveMinutes', bars.cases['VOD.L'].fiveMinute.filter(isLast), '2026-12-04T11:57:00.000Z');
    assert.deepEqual([read().volumeRatio, read().sessionComplete], [null, false]);
    store.putCandles(7078, 'FiveMinutes', bars.cases['VOD.L'].fiveMinute.filter(isLast), '2026-12-04T12:00:05.000Z');
    assert.equal(read().sessionComplete, true);
    assert.notEqual(read().volumeRatio, null);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('Spec snapshot: a 5-minute bar asked for before it ended stays unfinished even when the answer arrives after it ended', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-snapshot-'));
  const store = openMarketStore(join(dir, 'market.sqlite'));
  try {
    const vod = { symbol: 'VOD.L', market: 'UK' as const };
    const isLast = (bar: Candle) => Date.parse(bar.fromDate) === Date.parse('2026-12-04T11:55:00Z');
    store.putInstrument('VOD.L', 7078, 'Vodafone Group PLC', '2026-12-04T08:00:00.000Z');
    store.putCandles(7078, 'OneDay', bars.cases['VOD.L'].daily, '2026-12-04T11:56:00.000Z');
    store.putCandles(7078, 'FiveMinutes', bars.cases['VOD.L'].fiveMinute.filter(bar => !isLast(bar)), '2026-12-04T11:56:00.000Z');
    // Asked at 11:59:58, two seconds before the bar ended; the answer arrived at 12:00:02.
    store.putCandles(7078, 'FiveMinutes', bars.cases['VOD.L'].fiveMinute.filter(isLast), '2026-12-04T12:00:02.000Z', '2026-12-04T11:59:58.000Z');
    const read = (at: string) => buildSnapshot(store, vod, new Date(at)).indicators!;
    assert.deepEqual([read('2026-12-04T12:00:30.000Z').volumeRatio, read('2026-12-04T12:00:30.000Z').sessionComplete], [null, false]);
    // The answer joins snapshots only from the moment it arrived.
    assert.equal(store.candles(7078, 'FiveMinutes', '2026-12-04T12:00:01.000Z').some(isLast), false);
    // The same bar asked for again after it ended is kept as the finished version.
    assert.equal(store.putCandles(7078, 'FiveMinutes', bars.cases['VOD.L'].fiveMinute.filter(isLast), '2026-12-04T12:00:06.000Z', '2026-12-04T12:00:05.000Z'), 1);
    assert.equal(read('2026-12-04T12:00:30.000Z').sessionComplete, true);
    assert.notEqual(read('2026-12-04T12:00:30.000Z').volumeRatio, null);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('Spec snapshot: a forming bar read again unchanged after a newer quote is kept, so the price is its close, not the older quote', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-snapshot-'));
  const store = openMarketStore(join(dir, 'market.sqlite'));
  try {
    // AAPL's 4 Dec bars to the 09:30 New York opening bar, which ends at 14:35 UTC.
    const opening = bars.cases.AAPL.fiveMinute.find(bar => Date.parse(bar.fromDate) === Date.parse('2026-12-04T14:30:00Z'))!;
    const upToOpen = bars.cases.AAPL.fiveMinute.filter(bar => Date.parse(bar.fromDate) <= Date.parse(opening.fromDate));
    store.putInstrument('AAPL', ID, 'Apple', '2026-12-04T14:00:00.000Z');
    store.putCandles(ID, 'OneDay', bars.cases.AAPL.daily, '2026-12-04T14:00:00.000Z');
    store.putCandles(ID, 'FiveMinutes', upToOpen, '2026-12-04T14:31:01.000Z', '2026-12-04T14:31:00.000Z');
    // A trade quoted at 14:32, a dollar above the bar's close.
    store.putRates([{ instrumentId: ID, ask: opening.close + 1.01, bid: opening.close + 0.99, lastExecution: opening.close + 1, date: '2026-12-04T14:32:00.000Z' }], '2026-12-04T14:32:01.000Z');
    const save = (at: string) => store.putSnapshot('AAPL', at, SNAPSHOT_RULES, () => buildSnapshot(store, AAPL, new Date(at)));
    save('2026-12-04T14:32:30.000Z');
    // The opening bar asked for again at 14:33, still forming and unchanged.
    assert.equal(store.putCandles(ID, 'FiveMinutes', [opening], '2026-12-04T14:33:01.000Z', '2026-12-04T14:33:00.000Z'), 1);
    save('2026-12-04T14:33:30.000Z');
    const saved = store.snapshots('AAPL');
    assert.deepEqual(saved.map(row => (row.data as { indicators: { price: number } }).indicators.price), [opening.close + 1, opening.close]);
    for (const row of saved) assert.equal(replayOutcome(store, AAPL, row), 'same');
    // A finished bar read again unchanged adds no version.
    assert.equal(store.putCandles(ID, 'FiveMinutes', [opening], '2026-12-04T14:35:02.000Z', '2026-12-04T14:35:01.000Z'), 1);
    assert.equal(store.putCandles(ID, 'FiveMinutes', [opening], '2026-12-04T14:36:02.000Z', '2026-12-04T14:36:01.000Z'), 0);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

// Intent: the chosen warm-up rule - Jev gets a volume label once 20 earlier sessions are stored,
// however many incomplete sessions sit between them and today. AAPL's 3 Dec bars, a whole UTC day of
// near round-the-clock trading as eToro's US bars run, stand in for each earlier November weekday (New York on
// UTC-5, as in December); the newest four copies miss their 10:00 New York bar.
test('Spec snapshot: the 5-minute history is read further back until 20 complete earlier sessions are found', () => {
  const template = bars.cases.AAPL.fiveMinute.filter(bar => bar.fromDate.startsWith('2026-12-03'));
  const weekdays = [30, 27, 26, 25, 24, 23, 20, 19, 18, 17, 16, 13, 12, 11, 10, 9, 6, 5, 4, 3, 2];
  const copies = (days: readonly number[]) => days.flatMap((day, index) => template
    .map(bar => ({ ...bar, fromDate: `2026-11-${String(day).padStart(2, '0')}${bar.fromDate.slice(10)}` }))
    .filter(bar => index >= 4 || Date.parse(bar.fromDate) !== Date.parse(`2026-11-${String(day).padStart(2, '0')}T15:00:00Z`)));
  for (const [days, expected, label] of [[weekdays, 20, 'volume below usual'], [weekdays.slice(0, -1), 19, 'volume unknown']] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'agent-trader-snapshot-'));
    const store = openMarketStore(join(dir, 'market.sqlite'));
    try {
      store.putInstrument('AAPL', ID, 'Apple', '2026-11-01T00:00:00.000Z');
      store.putCandles(ID, 'OneDay', bars.cases.AAPL.daily, '2026-12-04T17:00:05.000Z');
      store.putCandles(ID, 'FiveMinutes', [...copies(days), ...bars.cases.AAPL.fiveMinute], '2026-12-04T17:00:05.000Z');
      // The first 6,000 bars hold fewer than 20 complete earlier sessions.
      const first = computeIndicators({ market: 'US', daily: store.candles(ID, 'OneDay', '2026-12-04T17:00:30.000Z', 300),
        fiveMinute: store.candles(ID, 'FiveMinutes', '2026-12-04T17:00:30.000Z', FIVE_MINUTE_HISTORY), quote: null, now: new Date('2026-12-04T17:00:30.000Z') });
      assert.ok(first.volumeDays < 20, String(first.volumeDays));
      const snapshot = buildSnapshot(store, AAPL, new Date('2026-12-04T17:00:30.000Z'));
      assert.equal(snapshot.indicators!.volumeDays, expected);
      assert.equal(snapshot.buckets!.volume, label);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  }
});

// Intent: if eToro serves a US daily bar dated an NYSE holiday or a weekend, the market indicators treat no
// session as in progress that day and leave that bar out of the prior day, the daily averages and the ATR.
// The fixture's generated AAPL daily bars hold one dated Thanksgiving, 26 Nov 2026, as eToro Demo's daily
// bars read on 5 Dec 2026 did; Wednesday 25 Nov's bar is 233.50 high, 229.92 low and 233.24 close. The
// averages and the ATR for the Friday after were worked out from the 54 bars of 11 Sep to 25 Nov, by Wilder's
// smoothing as TA-Lib seeds it, not by this code. The Friday 4 Dec bar and the Saturday 5 Dec bar after it
// are made up to follow the fixture. Each bar is read at 09:00 New York on its own day, and again at 00:05 UTC
// the next day, after it ended, as the poller's next daily read does.
test('Spec snapshot: a US daily bar dated Thanksgiving or a Saturday is no session, and is left out of the prior day, the averages and the ATR', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-snapshot-'));
  const store = openMarketStore(join(dir, 'market.sqlite'));
  const friday: Candle = { fromDate: '2026-12-04T00:00:00Z', open: 236.52, high: 240.15, low: 236.16, close: 239.02, volume: 52310000 };
  const saturday: Candle = { fromDate: '2026-12-05T00:00:00Z', open: 239.1, high: 239.4, low: 238.8, close: 239.05, volume: 1250000 };
  const near = (actual: number | null, expected: number) => assert.ok(actual !== null && Math.abs(actual - expected) < 5e-7, `${actual} is not ${expected}`);
  try {
    store.putInstrument('AAPL', ID, 'Apple', '2026-09-11T13:00:00.000Z');
    for (const bar of [...bars.cases.AAPL.daily, friday, saturday]) {
      store.putCandles(ID, 'OneDay', [bar], `${bar.fromDate.slice(0, 10)}T14:00:00.000Z`);
      store.putCandles(ID, 'OneDay', [bar], new Date(Date.parse(bar.fromDate) + DAY_MS + 5 * 60_000).toISOString());
    }
    const at = (time: string) => buildSnapshot(store, AAPL, new Date(time));
    // Noon New York on Thursday 26 Nov, with no quote and no 5-minute bars.
    const thanksgiving = at('2026-11-26T17:00:00.000Z');
    const t = thanksgiving.indicators!;
    assert.deepEqual([t.sessionToday, t.price, t.sessionHigh, t.sessionLow, t.dayMovePct, thanksgiving.buckets!.gap], [false, null, null, null, null, 'no session today']);
    assert.deepEqual([t.priorHigh, t.priorLow, t.priorClose, t.completedDays], [233.5, 229.92, 233.24, 54]);
    // Noon New York on Friday 27 Nov, whose daily bar is the session in progress.
    const f = at('2026-11-27T17:00:00.000Z').indicators!;
    assert.deepEqual([f.sessionToday, f.price, f.priorHigh, f.priorLow, f.priorClose, f.completedDays], [true, 240.23, 233.5, 229.92, 233.24, 54]);
    near(f.average20, 247.9115);
    near(f.average50, 236.3816);
    near(f.atr14, 5.931061);
    // 10:00 New York on Saturday 5 Dec: 59 sessions from 11 Sep to 3 Dec without Thanksgiving, and Friday 4 Dec.
    const weekend = at('2026-12-05T15:00:00.000Z');
    const s = weekend.indicators!;
    assert.deepEqual([s.sessionToday, s.price, s.priorHigh, s.priorLow, s.priorClose, s.completedDays, weekend.buckets!.gap], [false, null, 240.15, 236.16, 239.02, 60, 'no session today']);
    // 10:00 New York on Monday 7 Dec, before Monday's daily bar is read.
    const m = at('2026-12-07T15:00:00.000Z').indicators!;
    assert.deepEqual([m.priorHigh, m.priorLow, m.priorClose, m.completedDays], [240.15, 236.16, 239.02, 60]);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

// Rule: a snapshot's daily figures use only bars dated days the stock's exchange opens, NYSE for a US stock
// and LSE for a London one: a daily bar dated a weekend or a holiday of that exchange is never today's session
// in progress, the prior day, or a day of the 20- and 50-day averages or the ATR, and does not take a session's
// place among the daily bars the snapshot reads.
//
// Formal verification (bounded check, every day of 2026 to 2028, for each exchange): the store holds a daily
// bar for every calendar day from 1 Jan 2026, weekends and holidays included, each read before the exchange
// opens on its own day and again at 00:05 UTC the next day, after it ended, as the poller's next daily read
// does, with its own close and range, so a bar let in or left out moves the prior day, the
// averages and the ATR. On each day the snapshot at noon (17:00 UTC for New York, 12:00 UTC for London, an
// hour later on summer time and before a half day's 12:30 close) is compared with figures worked out here
// from the typed holidays and weekdays: the newest 300 sessions, as docs/operator-reference.md says a snapshot reads, today's
// among them when the exchange opens, and Wilder's ATR over the finished ones by the lab's own tested formula.
function dailyBarsEveryDay(stock: WatchedStock, holidays: readonly string[], readAt: string, noon: string) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-snapshot-'));
  const store = openMarketStore(join(dir, 'market.sqlite'));
  const closed = new Set(holidays);
  const opens = (date: string) => {
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    return weekday !== 0 && weekday !== 6 && !closed.has(date);
  };
  const mean = (values: number[]) => values.reduce((total, value) => total + value, 0) / values.length;
  // The mean of the last count closes, or null with fewer, as early in 2026 when less history was served.
  const last = (values: number[], count: number) => values.length < count ? null : mean(values.slice(-count));
  const near = (actual: number | null, expected: number | null) => expected === null ? actual === null : actual !== null && Math.abs(actual - expected) < 1e-9;
  const wrong: string[] = [];
  let days = 0;
  let sessions = 0;
  try {
    store.putInstrument(stock.symbol, ID, stock.symbol, '2025-12-31T14:00:00.000Z');
    const sessionsBefore: Candle[] = [];
    let yesterday: Candle | null = null;
    for (let at = Date.parse('2026-01-01T00:00:00Z'), k = 0; at <= Date.parse('2028-12-31T00:00:00Z'); at += DAY_MS, k++) {
      const date = new Date(at).toISOString().slice(0, 10);
      const close = 100 + (k % 37) * 0.5 + (k % 11) * 0.25;
      const bar: Candle = { fromDate: `${date}T00:00:00.000Z`, open: close - 0.2, high: close + 1 + (k % 5), low: close - 1 - (k % 3), close, volume: 1000 + k };
      if (yesterday) store.putCandles(ID, 'OneDay', [yesterday], `${date}T00:05:00.000Z`);
      store.putCandles(ID, 'OneDay', [bar], `${date}T${readAt}`);
      yesterday = bar;
      const figures = buildSnapshot(store, stock, new Date(`${date}T${noon}`)).indicators!;
      const finished = sessionsBefore.slice(-(300 - (opens(date) ? 1 : 0)));
      const prior = finished.length > 0 ? finished[finished.length - 1] : null;
      const closes = finished.map(session => session.close);
      const today = [figures.sessionToday, figures.price, figures.priorHigh, figures.priorLow, figures.priorClose, figures.completedDays];
      const expected = [opens(date), opens(date) ? close : null, prior?.high ?? null, prior?.low ?? null, prior?.close ?? null, finished.length];
      if (JSON.stringify(today) !== JSON.stringify(expected)) wrong.push(`${date} ${JSON.stringify(today)} expected ${JSON.stringify(expected)}`);
      if (!near(figures.average20, last(closes, 20)) || !near(figures.average50, last(closes, 50))) {
        wrong.push(`${date} averages ${figures.average20} and ${figures.average50}, expected ${last(closes, 20)} and ${last(closes, 50)}`);
      }
      if (!near(figures.atr14, latestAtr(finished, 14))) wrong.push(`${date} ATR ${figures.atr14}, expected ${latestAtr(finished, 14)}`);
      if (opens(date)) { sessionsBefore.push(bar); sessions++; }
      days++;
    }
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  return { wrong: wrong.slice(0, 20), days, sessions };
}

test('Formal daily bars: on every New York day of 2026 to 2028 a US snapshot leaves out a daily bar dated a weekend or an NYSE holiday', () => {
  // 261, 261 and 260 weekdays, less 10, 10 and 9 weekday holidays.
  assert.deepEqual(dailyBarsEveryDay(AAPL, NYSE_HOLIDAYS, '14:00:00.000Z', '17:00:00.000Z'), { wrong: [], days: 1096, sessions: 753 });
});

test('Formal daily bars: on every London day of 2026 to 2028 a London snapshot leaves out a daily bar dated a weekend or an LSE holiday', () => {
  // 261, 261 and 260 weekdays, less 8 weekday holidays a year.
  assert.deepEqual(dailyBarsEveryDay({ symbol: 'VOD.L', market: 'UK' }, LSE_HOLIDAYS, '06:00:00.000Z', '12:00:00.000Z'), { wrong: [], days: 1096, sessions: 758 });
});

// Rule, from the defect where Monday's snapshot took Friday's daily bar, read only at noon New York, as Friday's
// close: a snapshot's prior-day high, low and close, 20- and 50-day averages, ATR and completed days use only
// earlier daily bars whose newest read was asked for once a whole day from the bar's actual start had passed,
// and none at or before the newest earlier bar read only while it was forming; today's bar is the session in
// progress whenever it was read.
//
// Formal verification (bounded check, 2,048 cases): at noon on Friday 4 Dec 2026, New York for AAPL and London
// for VOD.L, each of the four sessions before it, 30 Nov to 3 Dec, is last asked for at one of four moments -
// noon on its own day, a millisecond before a day from its start has passed, exactly then, or a millisecond
// after - in every combination, each answer arriving 2 ms after its request. Those four bars and today's start
// at midnight UTC or at the exchange's open, and today's bar, built from the generated 5-minute bars to noon,
// is read at noon or not at all. The older generated bars are read after they ended. The expected figures are
// worked out here from each case's chosen moments and the typed holidays: the sessions after the newest one
// asked for too early, the last of them as the prior day, plain means of their last 20 and 50 closes, and
// Wilder's ATR by the lab's own tested formula.
test('Formal daily bars: a past day last read while forming gives no prior day, averages or ATR, and no day before it does', () => {
  const store = openMarketStore(':memory:');
  const mean = (values: number[]) => values.reduce((total, value) => total + value, 0) / values.length;
  const last = (values: number[], count: number) => values.length < count ? null : mean(values.slice(-count));
  const near = (actual: number | null, expected: number | null) => expected === null ? actual === null : actual !== null && Math.abs(actual - expected) < 1e-9;
  const exchanges = [[AAPL, NYSE_HOLIDAYS, '17:00', '14:30'], [{ symbol: 'VOD.L', market: 'UK' }, LSE_HOLIDAYS, '12:00', '08:00']] as const;
  const wrong: string[] = [];
  let cases = 0;
  try {
    for (const [stock, holidays, noon, open] of exchanges) {
      const closed = new Set<string>(holidays);
      const opens = (bar: Candle) => ![0, 6].includes(new Date(bar.fromDate).getUTCDay()) && !closed.has(bar.fromDate.slice(0, 10));
      const { daily, fiveMinute } = bars.cases[stock.symbol];
      const recent = daily.filter(opens).slice(-4);
      const older = daily.filter(bar => !recent.includes(bar));
      const soFar = fiveMinute.filter(bar => bar.fromDate.startsWith('2026-12-04'));
      const todayBar = { open: soFar[0].open, high: Math.max(...soFar.map(bar => bar.high)), low: Math.min(...soFar.map(bar => bar.low)),
        close: soFar[soFar.length - 1].close, volume: soFar.reduce((total, bar) => total + bar.volume!, 0) };
      const now = new Date(`2026-12-04T${noon}:00.000Z`);
      for (const start of ['00:00', open]) {
        const shifted = recent.map(bar => ({ ...bar, fromDate: `${bar.fromDate.slice(0, 10)}T${start}:00.000Z` }));
        for (let combination = 0; combination < 4 ** shifted.length; combination++) {
          const moments = shifted.map((_, i) => Math.floor(combination / 4 ** i) % 4);
          for (const readToday of [false, true]) {
            resetMarketStore(store);
            store.putInstrument(stock.symbol, ID, stock.symbol, '2026-09-10T00:00:00.000Z');
            store.putCandles(ID, 'OneDay', older, '2026-12-04T06:00:00.000Z');
            shifted.forEach((bar, i) => {
              const ends = Date.parse(bar.fromDate) + DAY_MS;
              const asked = [Date.parse(`${bar.fromDate.slice(0, 10)}T${noon}:00.000Z`), ends - 1, ends, ends + 1][moments[i]];
              store.putCandles(ID, 'OneDay', [bar], new Date(asked + 2).toISOString(), new Date(asked).toISOString());
            });
            if (readToday) store.putCandles(ID, 'OneDay', [{ fromDate: `2026-12-04T${start}:00.000Z`, ...todayBar }], now.toISOString());
            const figures = buildSnapshot(store, stock, now).indicators!;

            const early = moments.findLastIndex(moment => moment < 2);
            const finished = early < 0 ? [...older.filter(opens), ...shifted] : shifted.slice(early + 1);
            const prior = finished.length > 0 ? finished[finished.length - 1] : null;
            const closes = finished.map(bar => bar.close);
            const label = `${stock.symbol} ${start} moments ${moments.join('')} today ${readToday}`;
            const actual = [figures.sessionToday, figures.price, figures.sessionHigh, figures.sessionLow, figures.priorHigh, figures.priorLow, figures.priorClose, figures.completedDays];
            const expected = [readToday, readToday ? todayBar.close : null, readToday ? todayBar.high : null, readToday ? todayBar.low : null,
              prior?.high ?? null, prior?.low ?? null, prior?.close ?? null, finished.length];
            if (JSON.stringify(actual) !== JSON.stringify(expected)) wrong.push(`${label} ${JSON.stringify(actual)} expected ${JSON.stringify(expected)}`);
            if (!near(figures.average20, last(closes, 20)) || !near(figures.average50, last(closes, 50)) || !near(figures.atr14, latestAtr(finished, 14))) {
              wrong.push(`${label} averages ${figures.average20} and ${figures.average50}, ATR ${figures.atr14}`);
            }
            cases++;
          }
        }
      }
    }
  } finally { store.close(); }
  assert.deepEqual({ wrong: wrong.slice(0, 20), cases }, { wrong: [], cases: 2048 });
});

// The defect as it was shown: the generated AAPL bars read at 04:00 New York on Friday 4 Dec, after the
// older days ended, and Friday's own bar read only at noon, its close then 239.40 and its high 239.66. On
// Monday at 10:00 New York, before the next daily read, nothing is known of the prior day; a read of Friday
// asked for at 10:05, after it ended, gives Friday's whole range, made up to follow the fixture. The
// snapshot saved before that read still rebuilds as it was.
test('Spec snapshot: Monday takes nothing from a Friday bar read only at noon until Friday is read again after it ended, and replay keeps the earlier answer', () => {
  const store = openMarketStore(':memory:');
  try {
    const soFar = bars.cases.AAPL.fiveMinute.filter(bar => bar.fromDate.startsWith('2026-12-04'));
    const noonRead: Candle = { fromDate: '2026-12-04T00:00:00.000Z', open: soFar[0].open, high: Math.max(...soFar.map(bar => bar.high)),
      low: Math.min(...soFar.map(bar => bar.low)), close: soFar[soFar.length - 1].close, volume: soFar.reduce((total, bar) => total + bar.volume!, 0) };
    store.putInstrument('AAPL', ID, 'Apple', '2026-09-11T13:00:00.000Z');
    store.putCandles(ID, 'OneDay', bars.cases.AAPL.daily, '2026-12-04T09:00:00.000Z');
    store.putCandles(ID, 'OneDay', [noonRead], '2026-12-04T17:00:00.000Z');
    store.putRates([{ instrumentId: ID, ask: 240.11, bid: 240.09, lastExecution: 240.1, date: '2026-12-07T15:00:00.000Z' }], '2026-12-07T15:00:01.000Z');
    const prior = (at: string) => {
      const { indicators: i, buckets: b } = buildSnapshot(store, AAPL, new Date(at));
      return [i!.priorHigh, i!.priorLow, i!.priorClose, i!.average20 !== null, i!.average50 !== null, i!.atr14 !== null, i!.completedDays, b!.priorHigh];
    };
    assert.deepEqual([noonRead.high, noonRead.close], [239.66, 239.4]);
    assert.deepEqual(prior('2026-12-07T15:00:30.000Z'), [null, null, null, false, false, false, 0, 'prior-day high unknown']);
    store.putSnapshot('AAPL', '2026-12-07T15:00:30.000Z', SNAPSHOT_RULES, () => buildSnapshot(store, AAPL, new Date('2026-12-07T15:00:30.000Z')));

    store.putCandles(ID, 'OneDay', [{ ...noonRead, high: 240.15, low: 236.16, close: 239.02, volume: 52310000 }], '2026-12-07T15:05:01.000Z', '2026-12-07T15:05:00.000Z');
    // 59 sessions from 11 Sep to 3 Dec without Thanksgiving, and Friday.
    assert.deepEqual(prior('2026-12-07T15:10:00.000Z'), [240.15, 236.16, 239.02, true, true, true, 60, 'just below prior-day high']);
    const [saved] = store.snapshots('AAPL');
    assert.equal(replayOutcome(store, AAPL, saved), 'same');
  } finally { store.close(); }
});
