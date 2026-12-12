// Faster startup must preserve news ids kept in loop.sqlite's screened_news and the newest
// session flag, since the buy and close gates could otherwise trust an older open flag.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StatementSync } from 'node:sqlite';
import { parseCompanyNews } from '../news/finnhub.ts';
import { noteOrderState, noteSearchFlag } from './sessions.ts';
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

const operations: Record<string, [level: 1 | 2 | null, write: (store: MarketStore) => void]> = {
  first: [2, s => s.putNews(fitch, 'AAPL', at)],
  second: [2, s => s.putNews(forecast, 'AAPL', at)],
  otherSymbol: [2, s => s.putNews(fitch, 'MSFT', at)],
  badDate: [null, s => assert.throws(() => s.putNews({ ...fitch, publishedAt: 'not a date' }, 'AAPL', at), RangeError)],
  flag: [2, s => s.putSessionFlag(1001, true, 'search-tradable', at)],
  waiting: [2, s => noteOrderState(s, 1001, { state: 'pending', waitingForMarket: true }, at)],
  closed: [2, s => noteSearchFlag(s, { instrumentId: 1001, isCurrentlyTradable: false }, at)],
  instrument: [1, s => s.putInstrument('AAPL', 1001, 'Apple Inc', at)],
  rates: [1, s => s.putRates([rate], at)],
  candles: [1, s => s.putCandles(1001, 'FiveMinutes', [bar], at)],
  log: [1, s => s.log('etoro', 'rates AAPL', true, null, at)],
  snapshot: [1, s => s.putSnapshot('AAPL', at, SNAPSHOT_RULES, () => ({ price: rate.lastExecution }))],
  filing: [1, s => s.putFiling(filing, at)],
};

function check(store: MarketStore, sequence: string[]) {
  const { db } = store;
  const proto = StatementSync.prototype;
  const { run, get, all } = proto;
  const exec = db.exec;
  const read = (sql: string) => Reflect.apply(get, db.prepare(sql), []);
  const level = () => read('PRAGMA synchronous').synchronous;
  const changes = () => read('SELECT total_changes() AS n').n;
  const commits: number[] = [];
  let previous = changes();
  let rolledBack = false;

  // An autocommit write has no COMMIT statement, and total_changes includes rolled-back writes.
  function observe(rollback = false) {
    if (db.isTransaction) return;
    const total = changes();
    if (!rollback && total > previous) commits.push(level());
    previous = total;
  }

  try {
    assert.equal(read('PRAGMA journal_mode').journal_mode, 'wal');
    assert.equal(level(), 1);
    for (const method of ['run', 'get', 'all'] as const) {
      const original = proto[method];
      proto[method] = function(this: StatementSync, ...args: unknown[]) {
        const result = Reflect.apply(original, this, args);
        observe();
        return result;
      };
    }
    db.exec = sql => {
      const rollback = sql === 'ROLLBACK' && db.isTransaction;
      exec.call(db, sql);
      if (rollback) rolledBack = true;
      observe(rollback);
    };
    for (const name of sequence) {
      const [expected, write] = operations[name];
      const context = `${sequence.join(' then ')} at ${name}`;
      commits.length = 0;
      rolledBack = false;
      write(store);
      assert.equal(level(), 1, context);
      assert.equal(rolledBack, expected === null, context);
      assert.equal(commits.length > 0, expected !== null, context);
      for (const actual of commits) assert.equal(actual, expected, context);
    }
  } finally {
    Object.assign(proto, { run, get, all });
    db.exec = exec;
  }
}

test('WAL commits use FULL for news and session flags and NORMAL otherwise, returning to NORMAL after each call in sequences up to length two', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-flush-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const blank = join(dir, 'blank.sqlite');
  openMarketStore(blank).close();
  function visit(sequence: string[]) {
    const file = join(dir, `${sequence.join('-') || 'empty'}.sqlite`);
    copyFileSync(blank, file);
    const store = openMarketStore(file);
    try { check(store, sequence); } finally { store.close(); }
    if (sequence.length < 2) for (const name of Object.keys(operations)) visit([...sequence, name]);
  }
  visit([]);
});
