// Intent: the approved market data part - de-duplicate news items, store everything in SQLite for
// replay. News items follow Finnhub's company-news reference example; bars and quotes are made-up
// values at the level of the generated AAPL bars in src/fixtures/generated-candles.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { observe, openMarketStore } from './store.ts';
import type { NewsInput } from './store.ts';
import { parseCompanyNews } from '../news/finnhub.ts';
import { SNAPSHOT_RULES } from './snapshot.ts';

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
    const bar = { fromDate: '2026-12-04T00:00:00Z', open: 236.52, high: 238, low: 236.16, close: 237, volume: 1_000_000 };
    assert.equal(store.putCandles(1001, 'OneDay', [bar], '2026-12-04T15:00:00.000Z'), 1);
    // Unchanged while the day is still forming: kept, since its close now stands for 15:30.
    assert.equal(store.putCandles(1001, 'OneDay', [bar], '2026-12-04T15:30:00.000Z'), 1);
    assert.equal(store.putCandles(1001, 'OneDay', [{ ...bar, high: 240.15, close: 239.02, volume: 52310000 }], '2026-12-04T21:00:00.000Z'), 1);
    assert.equal(store.candles(1001, 'OneDay', '2026-12-04T16:00:00.000Z')[0].close, 237);
    assert.equal(store.candles(1001, 'OneDay', '2026-12-04T21:00:00.000Z')[0].close, 239.02);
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
    const bar = { fromDate: '2026-12-04T00:00:00Z', open: 236.52, high: 238, low: 236.16, close: 237, volume: 1_000_000 };
    store.putCandles(1001, 'OneDay', [bar], '2026-12-04T15:00:00.500Z');
    // 15:00:00 is half a second before the read, and 10:00:01 New York is half a second after it.
    assert.deepEqual(store.candles(1001, 'OneDay', '2026-12-04T15:00:00Z'), []);
    assert.equal(store.candles(1001, 'OneDay', '2026-12-04T10:00:01-05:00')[0].close, 237);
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

// Each bar uses the last visible finished version, or the last visible forming one
// when none has finished. Visibility depends on both the read time and the write order.
test('Formal verification (bounded, all six orders of three AAPL revisions at every read and write cutoff): the last visible finished bar wins over forming bars', t => {
  const time = (seconds: number) => new Date(Date.UTC(2026, 11, 4, 14, 35, seconds)).toISOString();
  const revisions = [-1, 0, 1].map((sent, i) => ({
    fromDate: time(-300), open: 236.8, high: 237.2, low: 236.6, close: 237 + i / 100,
    volume: 960_000 + i, askedAt: time(sent), fetchedAt: time(i + 1),
  }));
  let compared = 0;
  for (const first of revisions) for (const second of revisions) {
    if (first === second) continue;
    const order = [first, second, revisions.find(r => r !== first && r !== second)!];
    const store = openMarketStore(':memory:');
    t.after(() => store.close());
    for (const bar of order) store.putCandles(1001, 'FiveMinutes', [bar], bar.fetchedAt, bar.askedAt);
    for (let written = 0; written <= 3; written++) for (let elapsed = 0; elapsed <= 3; elapsed++) {
      const at = time(elapsed);
      const visible = order.slice(0, written).filter(bar => bar.fetchedAt <= at);
      const expected = visible.findLast(bar => bar.askedAt >= time(0)) ?? visible.at(-1);
      const actual = store.readThrough(written, () => store.candles(1001, 'FiveMinutes', at));
      assert.deepEqual(actual, expected ? [expected] : []);
      compared++;
    }
  }
  assert.equal(compared, 96);
});

test('Spec replay: a candle limit returns the newest bars as they stood at the moment asked', () => {
  const { store, cleanup } = tempStore();
  try {
    const bar = (day: string, close: number) => ({ fromDate: `2026-12-0${day}T00:00:00Z`, open: 235, high: 241, low: 229, close, volume: 52310000 });
    store.putCandles(1001, 'OneDay', [bar('1', 231.34), bar('2', 232.8), bar('3', 236.4)], '2026-12-04T15:00:00.000Z');
    store.putCandles(1001, 'OneDay', [bar('3', 237), bar('4', 239.02)], '2026-12-04T21:00:00.000Z');
    assert.deepEqual(store.candles(1001, 'OneDay', '2026-12-04T16:00:00.000Z', 2).map(c => [c.fromDate.slice(0, 10), c.close]), [['2026-12-02', 232.8], ['2026-12-03', 236.4]]);
    assert.deepEqual(store.candles(1001, 'OneDay', '2026-12-04T21:00:00.000Z', 2).map(c => [c.fromDate.slice(0, 10), c.close]), [['2026-12-03', 237], ['2026-12-04', 239.02]]);
  } finally { cleanup(); }
});

test('Spec replay: each bar comes back with the moment its version was read, and a bar read unchanged after it ended is kept as finished', () => {
  const { store, cleanup } = tempStore();
  try {
    const bar = { fromDate: '2026-12-04T16:55:00Z', open: 238.98, high: 239.66, low: 238.94, close: 239.4, volume: 374739 };
    store.putCandles(1001, 'FiveMinutes', [bar], '2026-12-04T16:57:00.000Z');
    // Unchanged and still forming at 16:59: kept, since its close now stands for 16:59.
    assert.equal(store.putCandles(1001, 'FiveMinutes', [bar], '2026-12-04T16:59:00.000Z'), 1);
    // The same values after 17:00, when the bar ended, are its finished version.
    assert.equal(store.putCandles(1001, 'FiveMinutes', [bar], '2026-12-04T17:00:05.000Z'), 1);
    assert.equal(store.putCandles(1001, 'FiveMinutes', [bar], '2026-12-04T17:05:05.000Z'), 0);
    assert.deepEqual(store.candles(1001, 'FiveMinutes', '2026-12-04T16:58:30.000Z').map(c => [c.close, c.fetchedAt]), [[239.4, '2026-12-04T16:57:00.000Z']]);
    assert.deepEqual(store.candles(1001, 'FiveMinutes', '2026-12-04T16:59:30.000Z').map(c => [c.close, c.fetchedAt]), [[239.4, '2026-12-04T16:59:00.000Z']]);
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

const AAPL_1655 = { fromDate: '2026-12-04T16:55:00Z', open: 238.98, high: 239.66, low: 238.94, close: 239.4, volume: 374739 };

// The owner's ruling requires full crash protection even while writes share a commit.
test('a batch of up to three market writes publishes its successful prefix in one commit', () => {
  const { store, cleanup } = tempStore();
  const reader = new DatabaseSync(store.db.location()!, { readOnly: true });
  try {
    const at = '2026-12-04T17:00:00.000Z';
    let id = 1000;
    const write = {
      instruments: (time: string) => store.putInstrument(`S${id}`, id, null, time),
      session_flags: (time: string) => store.putSessionFlag(id, true, 'search-tradable', time),
      rates: (time: string) => store.putRates([{ instrumentId: id, ask: 239.43, bid: 239.42, lastExecution: 239.425, date: at }], time),
      // A bad second bar makes the writer fail after its first insert.
      candles: (time: string) => store.putCandles(id, 'FiveMinutes', time === at ? [AAPL_1655] : [AAPL_1655, { ...AAPL_1655, fromDate: time }], at),
      news_items: (time: string) => store.putNews({ ...fitch, externalId: String(id), headline: `${fitch.headline} ${id}`, url: null }, 'AAPL', time),
      filings: (time: string) => store.putFiling({ accession: `0001104659-26-${id}`, cik: 1018724, symbol: 'AMZN', form: '8-K',
        filedOn: '2026-12-04', acceptedAt: null, description: 'FORM 8-K', url: 'https://www.sec.gov/Archives/edgar/data/1018724/' }, time),
      fetch_log: (time: string) => store.log('etoro', 'rates AAPL', true, '1 quotes', time),
      snapshots: (time: string) => store.putSnapshot('AAPL', time, SNAPSHOT_RULES, () => ({ price: 239.425 })),
    };
    type Writer = keyof typeof write;
    const writers = Object.keys(write) as Writer[];
    const counts = reader.prepare('SELECT ' + writers.map(table => `(SELECT count(*) FROM ${table}) AS ${table}`).join(', '));
    const version = reader.prepare('PRAGMA data_version');
    const expected = Object.fromEntries(writers.map(table => [table, 0]));

    function assertDurability() {
      assert.equal(store.db.prepare('PRAGMA synchronous').get()!.synchronous, 2);
      assert.equal(store.db.prepare('PRAGMA journal_mode').get()!.journal_mode, 'wal');
    }

    function check(sequence: Writer[]) {
      for (let end = sequence.length; end >= 0; end--) {
        const before = Number(version.get()!.data_version);
        assertDurability();
        const batch = () => store.batch(() => {
          assertDurability();
          for (const [i, writer] of sequence.entries()) {
            id++;
            write[writer](i === end ? 'invalid' : at);
            assert.deepEqual({ ...counts.get() }, expected);
          }
        });
        if (end === sequence.length) batch();
        else assert.throws(batch, RangeError);
        for (const writer of sequence.slice(0, end)) expected[writer]++;
        assert.deepEqual({ ...counts.get() }, expected);
        // With no successful writes, only a dirty page from a rolled-back insert can advance data_version.
        const delta = Number(version.get()!.data_version) - before;
        assert.ok(delta === 1 || (end === 0 && delta === 0), `${sequence} before index ${end}: data_version advanced by ${delta}`);
      }
      if (sequence.length < 3) for (const writer of writers) check([...sequence, writer]);
    }
    check([]);
  } finally { reader.close(); cleanup(); }
});

test('a SQLite rollback preserves the original error and leaves no part of the batch committed', () => {
  const { store, cleanup } = tempStore();
  try {
    const at = '2026-12-04T17:00:00.000Z';
    store.db.exec(`CREATE TEMP TRIGGER disk_full AFTER INSERT ON news_symbols
      BEGIN SELECT RAISE(ROLLBACK, 'database or disk is full'); END;`);
    const before = store.counts();
    assert.throws(() => store.batch(() => {
      store.log('finnhub', 'company-news AAPL', true, '1 items', at);
      store.putNews(fitch, 'AAPL', at);
    }), { message: 'database or disk is full' });
    assert.equal(store.db.isTransaction, false);
    assert.deepEqual(store.counts(), before);
  } finally { cleanup(); }
});

test('Spec replay: a bar read at 16:59:59.999 and stored after a 17:00 snapshot keeps its read time, stays unfinished and stays out of the snapshot', () => {
  const { store, cleanup } = tempStore();
  try {
    store.putSnapshot('AAPL', '2026-12-04T17:00:00.000Z', SNAPSHOT_RULES, () => null);
    store.putCandles(1001, 'FiveMinutes', [AAPL_1655], '2026-12-04T16:59:59.999Z');
    const live = store.candles(1001, 'FiveMinutes', '2026-12-04T17:00:00.000Z');
    assert.deepEqual(live.map(c => c.fetchedAt), ['2026-12-04T16:59:59.999Z']);
    const [saved] = store.snapshots('AAPL');
    assert.deepEqual(store.readThrough(saved.through, () => store.candles(1001, 'FiveMinutes', saved.at)), []);
  } finally { cleanup(); }
});

test('Spec replay: two reads stored in the same millisecond are both kept, and the one written last is the newest', () => {
  const { store, cleanup } = tempStore();
  try {
    const at = '2026-12-04T17:00:00.000Z';
    store.putRates([{ instrumentId: 1001, ask: 239.43, bid: 239.42, lastExecution: 239.425, date: '2026-12-04T16:59:58.000Z' }], at);
    store.putRates([{ instrumentId: 1001, ask: 239.53, bid: 239.52, lastExecution: 239.525, date: '2026-12-04T16:59:58.000Z' }], at);
    store.putCandles(1001, 'FiveMinutes', [AAPL_1655], at);
    store.putCandles(1001, 'FiveMinutes', [{ ...AAPL_1655, close: 239.5, volume: 380000 }], at);
    assert.deepEqual([store.counts().rates, store.counts().candles], [2, 2]);
    assert.equal(store.latestRate(1001, at)!.lastExecution, 239.525);
    assert.deepEqual(store.candles(1001, 'FiveMinutes', at).map(c => [c.close, c.volume]), [[239.5, 380000]]);
  } finally { cleanup(); }
});

test('Spec replay: after the clock goes back, the flag and bar written last are still the newest, and a quote stands for no later than its read', () => {
  const { store, cleanup } = tempStore();
  try {
    const at = '2026-12-04T17:00:00.000Z';
    const back = '2026-12-04T16:59:55.000Z';
    store.putSessionFlag(1001, true, 'search', at);
    store.putSessionFlag(1001, false, 'search', back);
    assert.equal(store.sessionFlag(1001, at)!.open, false);
    store.putRates([{ instrumentId: 1001, ask: 239.43, bid: 239.42, lastExecution: 239.425, date: '2026-12-04T16:59:59.000Z' }], at);
    store.putRates([{ instrumentId: 1001, ask: 239.53, bid: 239.52, lastExecution: 239.525, date: '2026-12-04T17:00:01.000Z' }], back);
    // The second quote was read at 16:59:55 by this computer's clock, so it stands for 16:59:55 and the
    // first, read at 17:00 and quoted at 16:59:59, is the newer one.
    assert.deepEqual(observe(store.latestRate(1001, at)!), { price: 239.425, at: '2026-12-04T16:59:59.000Z', traded: true });
    // The 16:50 bar ended before both reads, so both versions are finished and the one written last is
    // the newest, whatever the clock said.
    const bar1650 = { ...AAPL_1655, fromDate: '2026-12-04T16:50:00.000Z' };
    store.putCandles(1001, 'FiveMinutes', [bar1650], at);
    store.putCandles(1001, 'FiveMinutes', [{ ...bar1650, close: 239.5 }], back);
    assert.deepEqual(store.candles(1001, 'FiveMinutes', at).map(c => [c.close, c.fetchedAt]), [[239.5, back]]);
  } finally { cleanup(); }
});

test('Spec replay: after the clock goes back, a bar read again unchanged is kept, so a snapshot between the two reads sees it and replays the same', () => {
  const { store, cleanup } = tempStore();
  try {
    store.putCandles(1001, 'FiveMinutes', [AAPL_1655], '2026-12-04T16:59:59.000Z');
    // The clock went back 4 s; this read of the same bar is the only one made by 16:59:57.
    assert.equal(store.putCandles(1001, 'FiveMinutes', [AAPL_1655], '2026-12-04T16:59:55.000Z'), 1);
    const at = '2026-12-04T16:59:57.000Z';
    store.putSnapshot('AAPL', at, SNAPSHOT_RULES, () => store.candles(1001, 'FiveMinutes', at));
    const [saved] = store.snapshots('AAPL');
    assert.deepEqual(saved.data, [{ ...AAPL_1655, fromDate: '2026-12-04T16:55:00.000Z', fetchedAt: '2026-12-04T16:59:55.000Z', askedAt: '2026-12-04T16:59:55.000Z' }]);
    assert.deepEqual(store.readThrough(saved.through, () => store.candles(1001, 'FiveMinutes', saved.at)), saved.data);
    // Read again at 17:00:10 with the clock right, the bar is finished and later reads see that version.
    store.putCandles(1001, 'FiveMinutes', [AAPL_1655], '2026-12-04T17:00:10.000Z');
    assert.deepEqual(store.candles(1001, 'FiveMinutes', '2026-12-04T17:00:10.000Z').map(c => c.fetchedAt), ['2026-12-04T17:00:10.000Z']);
  } finally { cleanup(); }
});

test('Spec quotes: the newest valid quote is used even when a later read repeats an older quote or has a broken time or no price', () => {
  const { store, cleanup } = tempStore();
  try {
    const quote = (lastExecution: number, date: string | null, ask = 239.43, bid = 239.42) => [{ instrumentId: 1001, ask, bid, lastExecution, date }];
    store.putRates(quote(239.425, '2026-12-04T15:00:29.000Z'), '2026-12-04T15:00:30.000Z');
    // A delayed answer repeating a quote from 19 seconds earlier.
    store.putRates(quote(237.7, '2026-12-04T15:00:10.000Z'), '2026-12-04T15:01:00.000Z');
    // A quote stamped four minutes after it was read, beyond the 60-second clock slack.
    store.putRates(quote(289, '2026-12-04T15:05:00.000Z'), '2026-12-04T15:01:00.000Z');
    // No trade price and no bid or ask.
    store.putRates(quote(0, '2026-12-04T15:01:29.000Z', 0, 0), '2026-12-04T15:01:30.000Z');
    const latest = store.latestRate(1001, '2026-12-04T15:01:30.000Z')!;
    assert.equal(latest.lastExecution, 239.425);
    assert.deepEqual(observe(latest), { price: 239.425, at: '2026-12-04T15:00:29.000Z', traded: true });
    assert.deepEqual(store.observations(1001, '2026-12-04T15:01:30.000Z', 60 * 60_000).map(seen => seen.price), [237.7, 239.425]);
  } finally { cleanup(); }
});

test('Spec replay: an older page of bars holds only bars that began before the page after it', () => {
  const { store, cleanup } = tempStore();
  try {
    const bar = (day: string, close: number) => ({ fromDate: `2026-12-0${day}T00:00:00Z`, open: 235, high: 241, low: 229, close, volume: 52310000 });
    store.putCandles(1001, 'OneDay', [bar('1', 231.34), bar('2', 232.8), bar('3', 236.4), bar('4', 239.02)], '2026-12-04T21:00:00.000Z');
    const newest = store.candles(1001, 'OneDay', '2026-12-04T21:00:00.000Z', 2);
    const older = store.candles(1001, 'OneDay', '2026-12-04T21:00:00.000Z', 2, newest[0].fromDate);
    assert.deepEqual([...older, ...newest].map(c => c.close), [231.34, 232.8, 236.4, 239.02]);
  } finally { cleanup(); }
});

test('a read of the newest bars reaches kept bars only by their dates, however many are kept', (t) => {
  const store = openMarketStore(':memory:');
  t.after(() => store.close());
  // The plan SQLite makes for the statement candles() really runs: timing it would be flaky on a busy computer.
  const prepare = store.db.prepare.bind(store.db);
  let read = '';
  store.db.prepare = sql => { if (sql.includes('FROM candles')) read = sql; return prepare(sql); };
  store.candles(1001, 'FiveMinutes', '2026-12-04T17:00:00.000Z', 40);
  const steps = prepare(`EXPLAIN QUERY PLAN ${read}`).all(...Array<number>(read.split('?').length - 1).fill(1)) as { id: number; parent: number; detail: string }[];
  const reached = steps.filter(step => /^(SEARCH|SCAN) (candles|c)\b/.test(step.detail));
  assert.ok(reached.length > 0, JSON.stringify(steps));
  for (const step of reached) assert.match(step.detail, /from_date[<=]/);
  // The limit ends the walk only while the dates come off the index newest first: a sort would take them all.
  const dates = steps.find(step => /^(CO-ROUTINE|MATERIALIZE) d$/.test(step.detail))!;
  assert.deepEqual(steps.filter(step => step.parent === dates.id && step.detail.includes('TEMP B-TREE')), []);
});

test('Spec replay: a file from before the write counter keeps its reads, and its old snapshots see them and nothing written later', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-store-'));
  const file = join(dir, 'market.sqlite');
  try {
    // The tables as an older version wrote them, keyed by read time, with a snapshot taken at 17:00.
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE instruments (symbol TEXT PRIMARY KEY, instrument_id INTEGER NOT NULL, display_name TEXT, resolved_at TEXT NOT NULL);
      CREATE TABLE session_flags (seq INTEGER PRIMARY KEY AUTOINCREMENT, instrument_id INTEGER NOT NULL, open INTEGER, source TEXT NOT NULL, at TEXT NOT NULL);
      CREATE TABLE rates (instrument_id INTEGER NOT NULL, fetched_at TEXT NOT NULL, ask REAL NOT NULL, bid REAL NOT NULL, last REAL, quote_at TEXT, PRIMARY KEY (instrument_id, fetched_at));
      CREATE TABLE candles (instrument_id INTEGER NOT NULL, interval TEXT NOT NULL, from_date TEXT NOT NULL, fetched_at TEXT NOT NULL, open REAL NOT NULL, high REAL NOT NULL,
        low REAL NOT NULL, close REAL NOT NULL, volume REAL, PRIMARY KEY (instrument_id, interval, from_date, fetched_at));
      CREATE TABLE snapshots (seq INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT NOT NULL, at TEXT NOT NULL, data TEXT NOT NULL);
      INSERT INTO instruments VALUES ('AAPL', 1001, 'Apple', '2026-12-04T14:00:00.000Z');
      INSERT INTO session_flags (instrument_id, open, source, at) VALUES (1001, 1, 'search', '2026-12-04T16:55:00.000Z');
      INSERT INTO rates VALUES (1001, '2026-12-04T16:59:55.000Z', 239.43, 239.42, 239.425, '2026-12-04T16:59:54.2487422Z');
      INSERT INTO candles VALUES (1001, 'FiveMinutes', '2026-12-04T16:55:00.000Z', '2026-12-04T16:57:00.000Z', 238.98, 239.66, 238.94, 239.4, 374739);
      INSERT INTO candles VALUES (1001, 'FiveMinutes', '2026-12-04T16:55:00.000Z', '2026-12-04T16:59:00.000Z', 238.98, 239.7, 238.94, 239.6, 390000);
      INSERT INTO snapshots (symbol, at, data) VALUES ('AAPL', '2026-12-04T17:00:00.000Z', 'null');`);
    old.close();
    const store = openMarketStore(file);
    try {
      const at = '2026-12-04T17:00:00.000Z';
      // A read in the same millisecond as the old snapshot, after the update.
      store.putCandles(1001, 'FiveMinutes', [{ ...AAPL_1655, close: 239.62, volume: 400000 }], at);
      const [saved] = store.snapshots('AAPL');
      assert.equal(saved.through, 0);
      store.readThrough(saved.through, () => {
        assert.equal(store.instrumentId('AAPL', at), 1001);
        assert.equal(store.sessionFlag(1001, at)!.open, true);
        assert.deepEqual(observe(store.latestRate(1001, at)!), { price: 239.425, at: '2026-12-04T16:59:54.248Z', traded: true });
        assert.deepEqual(store.candles(1001, 'FiveMinutes', at).map(c => [c.close, c.fetchedAt]), [[239.6, '2026-12-04T16:59:00.000Z']]);
      });
      assert.deepEqual(store.candles(1001, 'FiveMinutes', at).map(c => [c.close, c.fetchedAt]), [[239.62, at]]);
    } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Spec replay: a forming version saved after the finished one, by a slower reader on another connection, is kept but does not replace the finished bar', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-store-'));
  const file = join(dir, 'market.sqlite');
  const fast = openMarketStore(file);
  const slow = openMarketStore(file);
  try {
    const finished = { fromDate: '2026-12-04T14:30:00.000Z', open: 237.13, high: 237.23, low: 236.62, close: 237.06, volume: 967_949 };
    const forming = { ...finished, high: 237.2, close: 236.9, volume: 700_000 };
    // The fast reader asked at 14:35:01, after the bar ended; the slow one asked at 14:34:58, before it.
    fast.putCandles(1001, 'FiveMinutes', [finished], '2026-12-04T14:35:02.000Z', '2026-12-04T14:35:01.000Z');
    assert.equal(slow.putCandles(1001, 'FiveMinutes', [forming], '2026-12-04T14:35:03.000Z', '2026-12-04T14:34:58.000Z'), 1);
    assert.equal(fast.db.prepare('SELECT COUNT(*) AS n FROM candles').get()!.n, 2);
    for (const store of [fast, slow]) {
      assert.deepEqual(store.candles(1001, 'FiveMinutes', '2026-12-04T14:35:10.000Z').map(c => [c.close, c.volume, c.askedAt]), [[237.06, 967_949, '2026-12-04T14:35:01.000Z']]);
    }
    // Each version is visible from the moment its answer arrived: neither was at 14:35:01.
    assert.deepEqual(fast.candles(1001, 'FiveMinutes', '2026-12-04T14:35:01.000Z'), []);
  } finally { fast.close(); slow.close(); rmSync(dir, { recursive: true, force: true }); }
});

// The two orders that decide which version of a bar a snapshot takes, on a real file with two connections.
// The first snapshot is saved between the versions, and the second version is written in that snapshot's
// own millisecond, after it.
test('Spec replay: a late forming version never replaces a finished one a saved snapshot sees, and a finished version written after a snapshot never changes it', () => {
  const finished = { fromDate: '2026-12-04T14:30:00.000Z', open: 237.13, high: 237.23, low: 236.62, close: 237.06, volume: 967_949 };
  const forming = { ...finished, high: 237.2, close: 236.9, volume: 700_000 };
  // The fast reader asks at 14:35:01, after the bar ended; the slow one at 14:34:58, before it.
  const orders = [
    { name: 'finished first', first: ['fast', finished, '2026-12-04T14:35:01.000Z'], second: ['slow', forming, '2026-12-04T14:34:58.000Z'], closes: [237.06, 237.06] },
    { name: 'forming first', first: ['slow', forming, '2026-12-04T14:34:58.000Z'], second: ['fast', finished, '2026-12-04T14:35:01.000Z'], closes: [236.9, 237.06] },
  ] as const;
  for (const order of orders) {
    const dir = mkdtempSync(join(tmpdir(), 'agent-trader-store-'));
    const file = join(dir, 'market.sqlite');
    const stores = { fast: openMarketStore(file), slow: openMarketStore(file) };
    try {
      const closes = (store: typeof stores.fast, at: string) => store.candles(1001, 'FiveMinutes', at).map(c => c.close);
      const [firstBy, firstBar, firstAsked] = order.first;
      const [secondBy, secondBar, secondAsked] = order.second;
      stores[firstBy].putCandles(1001, 'FiveMinutes', [firstBar], '2026-12-04T14:35:01.500Z', firstAsked);
      stores.fast.putSnapshot('AAPL', '2026-12-04T14:35:02.000Z', SNAPSHOT_RULES, () => closes(stores.fast, '2026-12-04T14:35:02.000Z'));
      stores[secondBy].putCandles(1001, 'FiveMinutes', [secondBar], '2026-12-04T14:35:02.000Z', secondAsked);
      stores.slow.putSnapshot('AAPL', '2026-12-04T14:35:03.000Z', SNAPSHOT_RULES, () => closes(stores.slow, '2026-12-04T14:35:03.000Z'));
      for (const store of [stores.fast, stores.slow]) {
        const saved = store.snapshots('AAPL');
        assert.deepEqual(saved.map(row => row.data), order.closes.map(close => [close]), order.name);
        for (const row of saved) store.readThrough(row.through, () => assert.deepEqual(closes(store, row.at), row.data, order.name));
      }
    } finally { stores.fast.close(); stores.slow.close(); rmSync(dir, { recursive: true, force: true }); }
  }
});

// The fixture is a file the write-counter version wrote with its own code: AAPL quotes A (read 16:59:30),
// B (read 17:00:00, stamped 17:00:45 by eToro's clock), a snapshot at 17:00:10, then C (read in the
// snapshot's millisecond, quoted 17:00:09) and D (read 17:00:20, stamped 17:05:00). That version stored
// eToro's stamp as the quote's time and could store no empty one.
test('Spec replay: a file from the write-counter version keeps its quote order and snapshot cutoffs, and each quote stands for no later than its read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-store-'));
  const file = join(dir, 'market.sqlite');
  try {
    const old = new DatabaseSync(file);
    old.exec(readFileSync(new URL('../fixtures/market-with-write-counter.sql', import.meta.url), 'utf8'));
    const written = old.prepare('SELECT ord, last FROM rates ORDER BY ord').all().map(row => [row.ord, row.last]);
    const cutoff = (old.prepare('SELECT through FROM snapshots').get() as { through: number }).through;
    old.close();
    const store = openMarketStore(file);
    try {
      assert.deepEqual(store.db.prepare('SELECT ord, last FROM rates ORDER BY ord').all().map(row => [row.ord, row.last]), written);
      assert.deepEqual(store.db.prepare('SELECT quoted_at FROM rates ORDER BY ord').all().map(row => row.quoted_at),
        ['2026-12-04T16:59:20.000Z', '2026-12-04T17:00:00.000Z', '2026-12-04T17:00:09.000Z', null]);
      const [saved] = store.snapshots('AAPL');
      assert.equal(saved.through, cutoff);
      // The snapshot's cutoff still leaves out C, read in its millisecond after it.
      store.readThrough(saved.through, () => assert.equal(store.latestRate(1001, '2026-12-04T17:00:10.000Z')!.lastExecution, 240));
      // B stands for its read at 17:00:00, so C is the newest quote; D's time is broken.
      assert.deepEqual(observe(store.latestRate(1001, '2026-12-04T17:00:50.000Z')!), { price: 241, at: '2026-12-04T17:00:09.000Z', traded: true });
      // A quote with a broken time can now be stored in the converted file.
      store.putRates([{ instrumentId: 1001, ask: 242.01, bid: 241.99, lastExecution: 242, date: 'not a time' }], '2026-12-04T17:00:55.000Z');
      assert.equal(store.latestRate(1001, '2026-12-04T17:01:00.000Z')!.lastExecution, 241);
    } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
