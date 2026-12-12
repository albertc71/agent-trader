import { DatabaseSync } from 'node:sqlite';
import { cacheStatements } from '../sqlite.ts';
import type { StoredCandle } from './store.ts';
import type { TiingoBars, TiingoNews, TiingoPrice } from './tiingo.ts';
import type { openFeedCopyRegistry } from './feed-copy-registry.ts';

function assertFeedSymbol(symbol: string): void {
  if (!/^[A-Z][A-Z0-9-]{0,9}$/.test(symbol)) throw new TypeError('Invalid US feed symbol');
}

export function openRegisteredTiingoStore(registry: ReturnType<typeof openFeedCopyRegistry>) {
  return openStore(registry.registerSqlite('feed.sqlite'));
}

export function openTiingoStore(path: ':memory:') {
  if (path !== ':memory:') throw new TypeError('Persistent feed stores must be registered');
  return openStore(path);
}

function openStore(path: string) {
  const db = new DatabaseSync(path);
  cacheStatements(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS bars (
      symbol TEXT NOT NULL, interval TEXT NOT NULL, at TEXT NOT NULL,
      open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL,
      volume REAL NOT NULL, asked_at TEXT NOT NULL, fetched_at TEXT NOT NULL,
      PRIMARY KEY(symbol, interval, at, fetched_at)
    );
    CREATE TABLE IF NOT EXISTS quotes (
      symbol TEXT NOT NULL, at TEXT NOT NULL, price REAL NOT NULL, fetched_at TEXT NOT NULL,
      PRIMARY KEY(symbol, at, fetched_at)
    );
    CREATE TABLE IF NOT EXISTS news (
      symbol TEXT NOT NULL, id TEXT NOT NULL, headline TEXT NOT NULL, description TEXT,
      published_at TEXT NOT NULL, fetched_at TEXT NOT NULL,
      PRIMARY KEY(symbol, id, fetched_at)
    );
    CREATE TABLE IF NOT EXISTS dataset_reads (
      symbol TEXT NOT NULL, dataset TEXT NOT NULL, fetched_at TEXT NOT NULL, success INTEGER NOT NULL,
      PRIMARY KEY(symbol, dataset, fetched_at)
    );
  `);
  return {
    putBars(input: TiingoBars, fetchedAt: string) {
      assertFeedSymbol(input.symbol);
      if (input.source !== 'tiingo') throw new TypeError('Only Tiingo data may enter this store');
      if (input.bars.length === 0) throw new TypeError('No feed bars');
      const insert = db.prepare('INSERT OR REPLACE INTO bars VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      const previous = db.prepare('SELECT open, high, low, close, volume, asked_at FROM bars WHERE symbol = ? AND interval = ? AND at = ? AND fetched_at <= ? ORDER BY fetched_at DESC LIMIT 1');
      db.exec('BEGIN');
      try {
        for (const bar of input.bars) {
          const old = previous.get(input.symbol, input.interval, bar.fromDate, fetchedAt) as { open: number; high: number; low: number; close: number; volume: number; asked_at: string } | undefined;
          const wasComplete = input.interval === 'daily' || (old && Date.parse(old.asked_at) >= Date.parse(bar.fromDate) + 300_000);
          const isComplete = input.interval === 'daily' || Date.parse(input.askedAt) >= Date.parse(bar.fromDate) + 300_000;
          if (old && old.open === bar.open && old.high === bar.high && old.low === bar.low && old.close === bar.close && old.volume === bar.volume && (wasComplete || !isComplete)) continue;
          insert.run(input.symbol, input.interval, bar.fromDate, bar.open, bar.high, bar.low, bar.close, bar.volume, input.askedAt, fetchedAt);
        }
        db.prepare('INSERT OR REPLACE INTO dataset_reads VALUES (?, ?, ?, 1)').run(input.symbol, input.interval === 'daily' ? 'daily-bars' : 'five-minute-bars', fetchedAt);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    putPrice(input: TiingoPrice, fetchedAt: string) {
      assertFeedSymbol(input.symbol);
      if (input.source !== 'tiingo') throw new TypeError('Only Tiingo data may enter this store');
      db.prepare('INSERT OR REPLACE INTO quotes VALUES (?, ?, ?, ?)').run(input.symbol, input.at, input.price, fetchedAt);
      db.prepare('INSERT OR REPLACE INTO dataset_reads VALUES (?, ?, ?, 1)').run(input.symbol, 'latest-price', fetchedAt);
    },
    putNews(symbol: string, items: readonly TiingoNews[], fetchedAt: string) {
      assertFeedSymbol(symbol);
      if (items.some(item => item.source !== 'tiingo')) throw new TypeError('Only Tiingo data may enter this store');
      const insert = db.prepare('INSERT OR IGNORE INTO news VALUES (?, ?, ?, ?, ?, ?)');
      const previous = db.prepare('SELECT headline, description, published_at FROM news WHERE symbol = ? AND id = ? AND fetched_at <= ? ORDER BY fetched_at DESC LIMIT 1');
      db.exec('BEGIN');
      try {
        for (const item of items) {
          const old = previous.get(symbol, item.id, fetchedAt) as { headline: string; description: string | null; published_at: string } | undefined;
          if (old && old.headline === item.headline && old.description === item.description && old.published_at === item.publishedAt) continue;
          insert.run(symbol, item.id, item.headline, item.description, item.publishedAt, fetchedAt);
        }
        db.prepare('INSERT OR REPLACE INTO dataset_reads VALUES (?, ?, ?, 1)').run(symbol, 'company-news', fetchedAt);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    bars(symbol: string, interval: TiingoBars['interval']) {
      return db.prepare("SELECT 'tiingo' AS source, symbol, interval, at, open, high, low, close, volume, asked_at, fetched_at FROM bars WHERE symbol = ? AND interval = ? ORDER BY at, fetched_at").all(symbol, interval);
    },
    latestBarAt(symbol: string, interval: TiingoBars['interval']): string | null {
      const row = db.prepare('SELECT MAX(at) AS at FROM bars WHERE symbol = ? AND interval = ?').get(symbol, interval) as { at: string | null };
      return row.at;
    },
    snapshotBars(symbol: string, interval: TiingoBars['interval'], asOf: string): StoredCandle[] {
      const now = Date.parse(asOf);
      if (!Number.isFinite(now)) throw new TypeError('Invalid snapshot time');
      const since = new Date(now - (interval === 'daily' ? 500 : 50) * 86_400_000).toISOString();
      const rows = db.prepare(`SELECT at, open, high, low, close, volume, asked_at, fetched_at FROM (
        SELECT at, open, high, low, close, volume, asked_at, fetched_at,
          ROW_NUMBER() OVER (PARTITION BY at ORDER BY
            CASE WHEN interval = 'daily' OR unixepoch(asked_at) >= unixepoch(at) + 300 THEN 1 ELSE 0 END DESC,
            fetched_at DESC) AS rank
        FROM bars WHERE symbol = ? AND interval = ? AND at >= ? AND at <= ? AND fetched_at <= ?
          AND asked_at <= ? AND asked_at <= fetched_at AND julianday(at) IS NOT NULL AND julianday(asked_at) IS NOT NULL AND julianday(fetched_at) IS NOT NULL
      ) WHERE rank = 1 ORDER BY at`).all(symbol, interval, since, asOf, asOf, asOf) as Array<{ at: string; open: number; high: number; low: number; close: number; volume: number; asked_at: string; fetched_at: string }>;
      const selected = new Map<string, StoredCandle>();
      for (const row of rows) {
        const at = Date.parse(row.at), asked = Date.parse(row.asked_at), fetched = Date.parse(row.fetched_at);
        if (!Number.isFinite(at) || !Number.isFinite(asked) || !Number.isFinite(fetched) || at > now || asked > now || fetched > now || asked > fetched) continue;
        const previous = selected.get(row.at);
        const complete = interval === 'daily' || asked >= at + 300_000;
        const previousComplete = previous && (interval === 'daily' || Date.parse(previous.askedAt) >= at + 300_000);
        if (previousComplete && !complete) continue;
        selected.set(row.at, { fromDate: row.at, open: row.open, high: row.high, low: row.low, close: row.close, volume: row.volume, askedAt: row.asked_at, fetchedAt: row.fetched_at });
      }
      return [...selected.values()];
    },
    markDatasetRead(symbol: string, dataset: 'daily-bars' | 'five-minute-bars' | 'latest-price' | 'company-news', fetchedAt: string, success: boolean) {
      assertFeedSymbol(symbol);
      db.prepare('INSERT OR REPLACE INTO dataset_reads VALUES (?, ?, ?, ?)').run(symbol, dataset, fetchedAt, success ? 1 : 0);
    },
    latestDatasetRead(symbol: string, dataset: 'daily-bars' | 'five-minute-bars' | 'latest-price' | 'company-news', asOf: string): string | null {
      const row = db.prepare('SELECT fetched_at, success FROM dataset_reads WHERE symbol = ? AND dataset = ? AND fetched_at <= ? ORDER BY fetched_at DESC LIMIT 1').get(symbol, dataset, asOf) as { fetched_at: string; success: number } | undefined;
      return row?.success === 1 ? row.fetched_at : null;
    },
    latestNewsRead(symbol: string, asOf: string): string | null {
      const row = db.prepare("SELECT fetched_at, success FROM dataset_reads WHERE symbol = ? AND dataset = 'company-news' AND fetched_at <= ? ORDER BY fetched_at DESC LIMIT 1").get(symbol, asOf) as { fetched_at: string; success: number } | undefined;
      return row?.success === 1 ? row.fetched_at : null;
    },
    priceAt(symbol: string, asOf: string): TiingoPrice | null {
      const row = db.prepare('SELECT at, price FROM quotes WHERE symbol = ? AND at <= ? AND fetched_at <= ? ORDER BY at DESC, fetched_at DESC LIMIT 1').get(symbol, asOf, asOf) as { at: string; price: number } | undefined;
      return row ? { symbol, at: row.at, price: row.price, source: 'tiingo' } : null;
    },
    newsAt(symbol: string, asOf: string): (TiingoNews & { observedAt: string })[] {
      const now = Date.parse(asOf);
      if (!Number.isFinite(now)) throw new TypeError('Invalid snapshot time');
      const since = new Date(now - 24 * 60 * 60_000).toISOString();
      const rows = db.prepare(`SELECT n.id, n.headline, n.description, n.published_at, n.fetched_at FROM news n
        WHERE n.symbol = ? AND n.fetched_at <= ? AND n.published_at >= ? AND n.published_at <= ?
          AND n.fetched_at = (SELECT MAX(v.fetched_at) FROM news v WHERE v.symbol = n.symbol AND v.id = n.id AND v.fetched_at <= ?)
        ORDER BY n.published_at`).all(symbol, asOf, since, asOf, asOf) as Array<{ id: string; headline: string; description: string | null; published_at: string; fetched_at: string }>;
      return rows.map(row => ({ id: row.id, headline: row.headline, description: row.description, publishedAt: row.published_at, observedAt: row.fetched_at, source: 'tiingo' }));
    },
    latestPrice(symbol: string) {
      return db.prepare("SELECT 'tiingo' AS source, symbol, at, price, fetched_at FROM quotes WHERE symbol = ? ORDER BY at DESC, fetched_at DESC LIMIT 1").get(symbol) ?? null;
    },
    news(symbol: string) {
      return db.prepare("SELECT 'tiingo' AS source, symbol, id, headline, description, published_at, fetched_at FROM news WHERE symbol = ? ORDER BY published_at").all(symbol);
    },
    close() { db.close(); },
  };
}
