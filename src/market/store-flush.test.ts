// Intent: the app starts faster because market.sqlite no longer flushes each write, and a news item's
// id still may never be reused: loop.sqlite keeps it in screened_news.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCompanyNews } from '../news/finnhub.ts';
import { SNAPSHOT_RULES } from './snapshot.ts';
import { openMarketStore, type MarketStore } from './store.ts';

const at = '2026-12-04T17:00:00.000Z';
const [fitch, forecast] = parseCompanyNews([
  { category: 'company news', datetime: 1569550360, headline: 'More sops needed to boost economic growth: Fitch',
    id: 25286, image: '', related: 'AAPL', source: 'The Economic Times', summary: 'Fitch says more measures are needed to support growth.',
    url: 'https://economictimes.indiatimes.com/news/economy/policy/more-sops-needed-to-boost-economic-growth-fitch/articleshow/71321308.cms' },
  { id: 25287, datetime: 1569553960, headline: 'Fitch keeps its growth forecast', source: 'The Economic Times' },
]);
const rate = { instrumentId: 1001, ask: 239.43, bid: 239.42, lastExecution: 239.425, date: '2026-12-04T16:59:58.000Z' };
const bar = { fromDate: '2026-12-04T16:55:00Z', open: 238.98, high: 239.66, low: 238.94, close: 239.4, volume: 374739 };
const filing = { accession: '0000320193-26-000101', cik: 320193, symbol: 'AAPL', form: '8-K', filedOn: '2026-12-03',
  acceptedAt: '2026-12-03T16:30:00.000Z', description: 'Current report', url: 'https://www.sec.gov/Archives/edgar/data/320193/000032019326000101/aapl-8k.htm' };

const operations: Record<string, (store: MarketStore) => void> = {
  first: s => s.putNews(fitch, 'AAPL', at),
  second: s => s.putNews(forecast, 'AAPL', at),
  otherSymbol: s => s.putNews(fitch, 'MSFT', at),
  badDate: s => assert.throws(() => s.putNews({ ...fitch, publishedAt: 'not a date' }, 'AAPL', at), RangeError),
  rates: s => s.putRates([rate], at),
  candles: s => s.putCandles(1001, 'FiveMinutes', [bar], at),
  log: s => s.log('etoro', 'rates AAPL', true, null, at),
  snapshot: s => s.putSnapshot('AAPL', at, SNAPSHOT_RULES, () => ({ price: rate.lastExecution })),
  flag: s => s.putSessionFlag(1001, true, 'search', at),
  filing: s => s.putFiling(filing, at),
};

function check(sequence: string[]) {
  const store = openMarketStore(':memory:');
  const { db } = store;
  const exec = db.exec.bind(db);
  const level = () => db.prepare('PRAGMA synchronous').get()!.synchronous;
  const newsCount = () => Number(db.prepare('SELECT COUNT(*) AS n FROM news_items').get()!.n);
  const context = sequence.join(' then ');
  let committed = 0;
  try {
    assert.equal(level(), 1);
    for (const name of sequence) {
      let rolledBack = false;
      db.exec = sql => {
        if (sql === 'COMMIT') {
          const count = newsCount();
          const newsWrite = name === 'first' || name === 'second' || name === 'otherSymbol';
          assert.equal(level(), count > committed || newsWrite ? 2 : 1, context);
          committed = count;
        }
        if (sql === 'ROLLBACK') rolledBack = db.isTransaction;
        exec(sql);
      };
      operations[name](store);
      assert.equal(rolledBack, name === 'badDate', context);
      assert.equal(level(), 1, context);
      assert.equal(newsCount(), committed, context);
    }
  } finally { store.close(); }
}

test('Market store flushes news at commit and returns to NORMAL after every call in sequences up to length three', () => {
  function visit(sequence: string[]) {
    check(sequence);
    if (sequence.length < 3) for (const name of Object.keys(operations)) visit([...sequence, name]);
  }
  visit([]);
});

test('Market store uses WAL on disk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-flush-'));
  try {
    const store = openMarketStore(join(dir, 'market.sqlite'));
    try { assert.equal(store.db.prepare('PRAGMA journal_mode').get()!.journal_mode, 'wal'); }
    finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
