// Intent: the approved market data part - de-duplicate news items, store everything in SQLite for
// replay. News items follow Finnhub's company-news reference example; bars are AAPL's eToro Demo
// daily bars read on 5 Dec 2026.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMarketStore } from './store.ts';
import type { NewsInput } from './store.ts';
import { parseCompanyNews } from '../news/finnhub.ts';

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-store-'));
  const store = openMarketStore(join(dir, 'market.sqlite'));
  return { store, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

// Finnhub's company-news reference example, as parsed.
const [fitch] = parseCompanyNews([{ category: 'company news', datetime: 1569550360, headline: 'More sops needed to boost economic growth: Fitch',
  id: 25286, image: '', related: 'AAPL', source: 'The Economic Times', summary: 'Fitch says more measures are needed to support growth.',
  url: 'https://economictimes.indiatimes.com/news/economy/policy/more-sops-needed-to-boost-economic-growth-fitch/articleshow/71321308.cms' }]);

test('Spec news de-dup: the same story again, under another feed id, link tracking or headline case, is stored once', () => {
  const { store, cleanup } = tempStore();
  try {
    const at = '2026-12-05T10:00:00.000Z';
    assert.equal(store.putNews(fitch, 'AAPL', at).added, true);
    assert.equal(store.putNews(fitch, 'AAPL', at).added, false);
    // A reworded headline under another id is still the same story when its link differs only in tracking.
    assert.equal(store.putNews({ ...fitch, externalId: '99999', headline: 'Fitch: more sops needed for growth', url: `${fitch.url}?utm_source=feed` }, 'AAPL', at).added, false);
    assert.equal(store.putNews({ ...fitch, externalId: '99998', url: null, headline: 'MORE SOPS NEEDED TO BOOST ECONOMIC GROWTH - FITCH' }, 'AAPL', at).added, false);
    assert.equal(store.putNews({ ...fitch, externalId: '99997', url: null, headline: 'Fitch keeps its growth forecast' }, 'AAPL', at).added, true);
    assert.equal(store.counts().news_items, 2);
  } finally { cleanup(); }
});

test('Spec news de-dup: one story about two watchlist companies is stored once and listed under both', () => {
  const { store, cleanup } = tempStore();
  try {
    const at = '2026-12-05T10:00:00.000Z';
    store.putNews(fitch, 'AAPL', at);
    store.putNews(fitch, 'MSFT', at);
    assert.equal(store.counts().news_items, 1);
    const asOf = '2019-09-27T12:00:00.000Z';
    // The story was first seen on 5 Dec 2026, so a replay of 2019 must not list it.
    assert.deepEqual(store.news('AAPL', asOf, 86_400_000), []);
    assert.equal(store.news('MSFT', '2026-12-05T10:00:00.000Z', 3e12)[0].headline, fitch.headline);
  } finally { cleanup(); }
});

test('Spec replay: a bar read again with new values is kept as a new version, and each time sees its own', () => {
  const { store, cleanup } = tempStore();
  try {
    const bar = { fromDate: '2026-12-04T00:00:00Z', open: 236.52, high: 348, low: 236.16, close: 347, volume: 1_000_000 };
    assert.equal(store.putCandles(1001, 'OneDay', [bar], '2026-12-04T15:00:00.000Z'), 1);
    assert.equal(store.putCandles(1001, 'OneDay', [bar], '2026-12-04T15:30:00.000Z'), 0);
    assert.equal(store.putCandles(1001, 'OneDay', [{ ...bar, high: 240.15, close: 236.40, volume: 52310000 }], '2026-12-04T21:00:00.000Z'), 1);
    assert.equal(store.candles(1001, 'OneDay', '2026-12-04T16:00:00.000Z')[0].close, 347);
    assert.equal(store.candles(1001, 'OneDay', '2026-12-04T21:00:00.000Z')[0].close, 236.40);
    assert.deepEqual(store.candles(1001, 'OneDay', '2026-12-04T14:00:00.000Z'), []);
  } finally { cleanup(); }
});

test('Spec filings de-dup: a filing read twice is stored once', () => {
  const { store, cleanup } = tempStore();
  try {
    const filing = { accession: '0001104659-26-134848', cik: 1018724, symbol: 'AMZN', form: '8-K', filedOn: '2026-12-04', acceptedAt: '2026-12-04T22:05:07.000Z',
      description: 'FORM 8-K', url: 'https://www.sec.gov/Archives/edgar/data/1018724/000110465926134848/tm2631152d1_8k.htm' };
    assert.equal(store.putFiling(filing, '2026-12-05T10:00:00.000Z'), true);
    assert.equal(store.putFiling(filing, '2026-12-05T10:10:00.000Z'), false);
    assert.equal(store.filings('AMZN', '2026-12-05T10:00:00.000Z', 7 * 86_400_000)[0].firstSeenAt, '2026-12-05T10:00:00.000Z');
  } finally { cleanup(); }
});

test('Spec replay: a moment written without milliseconds or with an offset is the same moment', () => {
  const { store, cleanup } = tempStore();
  try {
    const bar = { fromDate: '2026-12-04T00:00:00Z', open: 236.52, high: 348, low: 236.16, close: 347, volume: 1_000_000 };
    store.putCandles(1001, 'OneDay', [bar], '2026-12-04T15:00:00.500Z');
    // 15:00:00 is half a second before the read, and 10:00:01 New York is half a second after it.
    assert.deepEqual(store.candles(1001, 'OneDay', '2026-12-04T15:00:00Z'), []);
    assert.equal(store.candles(1001, 'OneDay', '2026-12-04T10:00:01-05:00')[0].close, 347);
    // 04:00 New York is 09:00 UTC; as text it would sort before 08:59 UTC.
    store.putInstrument('AAPL', 1001, 'Apple', '2026-12-04T04:00:00-05:00');
    assert.equal(store.instrumentId('AAPL', '2026-12-04T08:59:59.999Z'), null);
    assert.equal(store.instrumentId('AAPL', '2026-12-04T09:00:00.000Z'), 1001);
  } finally { cleanup(); }
});

test('Spec filings: a filing with no acceptance time counts from midnight UTC of its filing date, and ties list the later accession first', () => {
  const { store, cleanup } = tempStore();
  try {
    const base = { cik: 1018724, symbol: 'AMZN', form: '4', acceptedAt: null, description: null, url: 'https://www.sec.gov/Archives/edgar/data/1018724/doc.htm' };
    store.putFiling({ ...base, accession: '0001104659-26-134848', filedOn: '2026-12-04' }, '2026-12-05T10:00:00.000Z');
    store.putFiling({ ...base, accession: '0001104659-26-134849', filedOn: '2026-12-04' }, '2026-12-05T10:00:00.000Z');
    store.putFiling({ ...base, accession: '0001104659-26-134700', filedOn: '2026-12-03' }, '2026-12-05T10:00:00.000Z');
    // The window from 4 Dec 00:00 UTC takes both 4 Dec filings and leaves out 3 Dec.
    const since4Dec = Date.parse('2026-12-05T10:00:00.000Z') - Date.parse('2026-12-04T00:00:00.000Z');
    assert.deepEqual(store.filings('AMZN', '2026-12-05T10:00:00.000Z', since4Dec).map(filing => filing.accession), ['0001104659-26-134849', '0001104659-26-134848']);
  } finally { cleanup(); }
});

// Formal verification (property test, seed 20261205, 400 cases): however many times a story is
// fetched, under however many watchlist symbols, with whatever link tracking, headline case or
// punctuation, the store keeps it once and links it to each symbol it was fetched under. Each case
// varies the number of fetches (1-6), the symbols, the feed id, the tracking parameters, the
// headline's case and punctuation, and whether the link is missing; the expected answer is worked
// out from the case itself: one stored story and the set of symbols used.
function seeded(seed: number) {
  let state = seed >>> 0;
  return () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 2 ** 32; };
}

test('Formal news de-dup: a story fetched in any variation is stored once and listed under each symbol', () => {
  const random = seeded(20261205);
  const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)];
  const symbols = ['AAPL', 'MSFT', 'NVDA', 'AMZN', 'GOOGL'];
  const headlines = [fitch.headline, 'Apple to open a new campus in Austin', 'Nvidia\'s results beat forecasts; shares jump 5%'];
  const recase = (text: string) => [...text].map(ch => random() < 0.5 ? ch.toUpperCase() : ch.toLowerCase()).join('');
  // Feeds differ in apostrophe style and in the separator before a source name.
  const repunct = (text: string) => text.replace(/'/g, () => pick(["'", '’'])).replace(/[:;,.]/g, () => pick([':', ' -', ',', '', ' |']));
  for (let n = 0; n < 400; n++) {
    const { store, cleanup } = tempStore();
    try {
      const headline = pick(headlines);
      const base: NewsInput = { ...fitch, headline, url: `https://news.example.org/story/${n}` };
      const fetches = 1 + Math.floor(random() * 6);
      const used = new Set<string>();
      for (let f = 0; f < fetches; f++) {
        const symbol = pick(symbols);
        used.add(symbol);
        const variant: NewsInput = {
          ...base,
          externalId: random() < 0.5 ? base.externalId : String(100000 + Math.floor(random() * 900000)),
          headline: f === 0 ? base.headline : random() < 0.5 ? recase(base.headline) : repunct(base.headline),
          url: f > 0 && random() < 0.3 ? null : `${base.url}${random() < 0.5 ? `?utm_source=${pick(['rss', 'app'])}&utm_medium=x` : ''}`,
        };
        store.putNews(variant, symbol, '2026-12-05T10:00:00.000Z');
      }
      assert.equal(store.counts().news_items, 1, `case ${n}`);
      const linked = (store.db.prepare('SELECT symbol FROM news_symbols ORDER BY symbol').all() as { symbol: string }[]).map(row => row.symbol);
      assert.deepEqual(linked, [...used].sort(), `case ${n}`);
    } finally { cleanup(); }
  }
});

test('Spec news de-dup: a story keeps every key it was read under, so a later read matching only a newer key is still the same story', () => {
  const { store, cleanup } = tempStore();
  try {
    const at = '2026-12-05T10:00:00.000Z';
    store.putNews(fitch, 'AAPL', at);
    // Read again under another feed id with the same link but a reworded headline.
    const reworded = 'Fitch: more sops needed for growth';
    assert.equal(store.putNews({ ...fitch, externalId: '99999', headline: reworded }, 'MSFT', at).added, false);
    // A third read has neither the first id nor a link; only the reworded headline ties it to the story.
    assert.equal(store.putNews({ ...fitch, externalId: '99998', url: null, headline: reworded }, 'GOOGL', at).added, false);
    assert.equal(store.counts().news_items, 1);
    assert.equal(store.news('GOOGL', at, 3e12)[0].headline, fitch.headline);
  } finally { cleanup(); }
});

test('Spec instrument ids: the first id kept for a symbol is never replaced, so earlier snapshots read the same instrument', () => {
  const { store, cleanup } = tempStore();
  try {
    store.putInstrument('AAPL', 1001, 'Apple', '2026-12-04T15:00:00.000Z');
    store.putInstrument('AAPL', 9999, 'Other', '2026-12-04T16:00:00.000Z');
    assert.equal(store.instrumentId('AAPL'), 1001);
    assert.equal(store.instrumentId('AAPL', '2026-12-04T15:30:00.000Z'), 1001);
  } finally { cleanup(); }
});

test('Spec replay: a candle limit returns the newest bars as they stood at the moment asked', () => {
  const { store, cleanup } = tempStore();
  try {
    const bar = (day: string, close: number) => ({ fromDate: `2026-12-0${day}T00:00:00Z`, open: 350, high: 352, low: 344, close, volume: 52310000 });
    store.putCandles(1001, 'OneDay', [bar('1', 231.34), bar('2', 232.80), bar('3', 236.40)], '2026-12-04T15:00:00.000Z');
    store.putCandles(1001, 'OneDay', [bar('3', 347), bar('4', 239.02)], '2026-12-04T21:00:00.000Z');
    assert.deepEqual(store.candles(1001, 'OneDay', '2026-12-04T16:00:00.000Z', 2).map(c => [c.fromDate.slice(0, 10), c.close]), [['2026-12-02', 232.80], ['2026-12-03', 236.40]]);
    assert.deepEqual(store.candles(1001, 'OneDay', '2026-12-04T21:00:00.000Z', 2).map(c => [c.fromDate.slice(0, 10), c.close]), [['2026-12-03', 347], ['2026-12-04', 239.02]]);
  } finally { cleanup(); }
});

test('Spec replay: each bar comes back with the moment its version was read, and a bar read unchanged after it ended is kept as finished', () => {
  const { store, cleanup } = tempStore();
  try {
    const bar = { fromDate: '2026-12-04T16:55:00Z', open: 238.98, high: 346, low: 238.94, close: 239.4, volume: 23730 };
    store.putCandles(1001, 'FiveMinutes', [bar], '2026-12-04T16:57:00.000Z');
    assert.equal(store.putCandles(1001, 'FiveMinutes', [bar], '2026-12-04T16:59:00.000Z'), 0);
    // The same values after 17:00, when the bar ended, are its finished version.
    assert.equal(store.putCandles(1001, 'FiveMinutes', [bar], '2026-12-04T17:00:05.000Z'), 1);
    assert.equal(store.putCandles(1001, 'FiveMinutes', [bar], '2026-12-04T17:05:05.000Z'), 0);
    assert.deepEqual(store.candles(1001, 'FiveMinutes', '2026-12-04T16:59:30.000Z').map(c => [c.close, c.fetchedAt]), [[239.4, '2026-12-04T16:57:00.000Z']]);
    assert.deepEqual(store.candles(1001, 'FiveMinutes', '2026-12-04T17:06:00.000Z').map(c => [c.close, c.fetchedAt]), [[239.4, '2026-12-04T17:00:05.000Z']]);
  } finally { cleanup(); }
});

test('Spec news de-dup: a file from before news aliases gets them once when it opens, never again', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-store-'));
  const file = join(dir, 'market.sqlite');
  try {
    const first = openMarketStore(file);
    first.putNews(fitch, 'AAPL', '2026-12-05T10:00:00.000Z');
    // As an older file stood: news items with no alias rows.
    first.db.exec('DELETE FROM news_aliases; PRAGMA user_version = 0;');
    first.close();
    const count = (store: ReturnType<typeof openMarketStore>) => (store.db.prepare('SELECT COUNT(*) AS n FROM news_aliases').get() as { n: number }).n;
    const reopened = openMarketStore(file);
    assert.equal(count(reopened), 3);
    assert.equal(reopened.putNews(fitch, 'AAPL', '2026-12-05T11:00:00.000Z').added, false);
    reopened.db.exec('DELETE FROM news_aliases');
    reopened.close();
    const again = openMarketStore(file);
    try { assert.equal(count(again), 0); } finally { again.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
