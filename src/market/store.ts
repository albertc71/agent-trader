import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import type { Candle, Rate } from '../broker/etoro.ts';
import type { CandleInterval } from '../broker/routes.ts';

// Everything the market data and news pollers read is kept here, stamped with the time it was read,
// so a later run can rebuild exactly what the trader knew at any past moment. Candles are kept as
// versions: a bar still forming changes between reads, and replay must see it as it was then.

const SCHEMA = `
CREATE TABLE IF NOT EXISTS instruments (
  symbol TEXT PRIMARY KEY,
  instrument_id INTEGER NOT NULL,
  display_name TEXT,
  resolved_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS session_flags (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  instrument_id INTEGER NOT NULL,
  open INTEGER,
  source TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS session_flags_by_instrument ON session_flags (instrument_id, at);
CREATE TABLE IF NOT EXISTS rates (
  instrument_id INTEGER NOT NULL,
  fetched_at TEXT NOT NULL,
  ask REAL NOT NULL,
  bid REAL NOT NULL,
  last REAL,
  quote_at TEXT,
  PRIMARY KEY (instrument_id, fetched_at)
);
CREATE TABLE IF NOT EXISTS candles (
  instrument_id INTEGER NOT NULL,
  interval TEXT NOT NULL,
  from_date TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  volume REAL,
  PRIMARY KEY (instrument_id, interval, from_date, fetched_at)
);
CREATE TABLE IF NOT EXISTS news_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  external_id TEXT NOT NULL,
  headline TEXT NOT NULL,
  summary TEXT,
  url TEXT,
  publisher TEXT,
  published_at TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  url_key TEXT UNIQUE,
  headline_key TEXT NOT NULL UNIQUE,
  UNIQUE (source, external_id)
);
-- Every key a story has been seen under: its feed ids, its links and its headlines by day.
CREATE TABLE IF NOT EXISTS news_aliases (
  key TEXT PRIMARY KEY,
  item_id INTEGER NOT NULL REFERENCES news_items(id)
);
CREATE TABLE IF NOT EXISTS news_symbols (
  item_id INTEGER NOT NULL REFERENCES news_items(id),
  symbol TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  PRIMARY KEY (item_id, symbol)
);
CREATE TABLE IF NOT EXISTS filings (
  accession TEXT PRIMARY KEY,
  cik INTEGER NOT NULL,
  symbol TEXT NOT NULL,
  form TEXT NOT NULL,
  filed_on TEXT NOT NULL,
  accepted_at TEXT,
  description TEXT,
  url TEXT NOT NULL,
  first_seen_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS fetch_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  source TEXT NOT NULL,
  target TEXT NOT NULL,
  ok INTEGER NOT NULL,
  detail TEXT
);
CREATE TABLE IF NOT EXISTS snapshots (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  at TEXT NOT NULL,
  data TEXT NOT NULL
);
`;

export interface NewsInput {
  source: string;
  externalId: string;
  headline: string;
  summary: string | null;
  url: string | null;
  publisher: string | null;
  publishedAt: string;
}

export interface StoredNews {
  id: number;
  source: string;
  headline: string;
  summary: string | null;
  url: string | null;
  publisher: string | null;
  publishedAt: string;
  firstSeenAt: string;
}

export interface FilingInput {
  accession: string;
  cik: number;
  symbol: string;
  form: string;
  filedOn: string;
  acceptedAt: string | null;
  description: string | null;
  url: string;
}

export interface StoredFiling extends FilingInput {
  firstSeenAt: string;
}

export interface SessionFlag {
  seq: number;
  open: boolean | null;
  source: string;
  at: string;
}

export interface StoredRate extends Rate {
  fetchedAt: string;
}

// A bar as it stood at some moment, and when that version of it was read.
export interface StoredCandle extends Candle {
  fetchedAt: string;
}

// Two reports of one story often differ only in case, punctuation or tracking parameters, so
// duplicates are found by these keys rather than by each feed's own id.
export function headlineKey(headline: string, publishedAt: string): string {
  const words = headline.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim();
  return sha(`${words}|${publishedAt.slice(0, 10)}`);
}

export function urlKey(url: string | null): string | null {
  if (!url) return null;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  for (const name of [...parsed.searchParams.keys()]) if (/^utm_/i.test(name)) parsed.searchParams.delete(name);
  parsed.searchParams.sort();
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const path = parsed.pathname.replace(/\/+$/, '');
  return sha(`${host}${path}?${parsed.searchParams.toString()}`);
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
// SQLite compares the stored moments as text, so every moment saved or compared goes through iso():
// '2026-12-04T15:00:00Z' sorts after '2026-12-04T15:00:00.500Z', and an offset sorts by its local clock.
const iso = (value: string) => new Date(value).toISOString();
const MINUTE_MS = 60_000;
const INTERVAL_MS: Record<CandleInterval, number> = {
  OneMinute: MINUTE_MS, FiveMinutes: 5 * MINUTE_MS, TenMinutes: 10 * MINUTE_MS, FifteenMinutes: 15 * MINUTE_MS, ThirtyMinutes: 30 * MINUTE_MS,
  OneHour: 60 * MINUTE_MS, FourHours: 240 * MINUTE_MS, OneDay: 1440 * MINUTE_MS, OneWeek: 7 * 1440 * MINUTE_MS,
};

export function openMarketStore(path: string) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);

  function transaction<T>(run: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try { const result = run(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  // Files written before aliases were kept get the keys their stories were stored under, once:
  // user_version 1 marks a file whose aliases are complete.
  transaction(() => {
    if ((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version >= 1) return;
    db.exec(`INSERT OR IGNORE INTO news_aliases (key, item_id) SELECT 'id:' || source || ':' || external_id, id FROM news_items;
      INSERT OR IGNORE INTO news_aliases (key, item_id) SELECT 'url:' || url_key, id FROM news_items WHERE url_key IS NOT NULL;
      INSERT OR IGNORE INTO news_aliases (key, item_id) SELECT 'headline:' || headline_key, id FROM news_items;
      PRAGMA user_version = 1;`);
  });

  // A snapshot taken at T was built, under the write lock, from what was stored by T. Every write
  // after it, from this connection or any other, is stamped after the newest snapshot, so on replay
  // no write can join a snapshot it was not part of. Callers run this inside the write's transaction.
  const newestSnapshot = db.prepare('SELECT MAX(at) AS at FROM snapshots');
  function stampAfterSnapshots(at: string): string {
    at = iso(at);
    const newest = (newestSnapshot.get() as { at: string | null }).at;
    return newest !== null && at <= newest ? new Date(Date.parse(newest) + 1).toISOString() : at;
  }

  const instrumentRow = db.prepare('SELECT instrument_id, display_name FROM instruments WHERE symbol = ? AND resolved_at <= ?');
  const putInstrument = db.prepare('INSERT INTO instruments (symbol, instrument_id, display_name, resolved_at) VALUES (?, ?, ?, ?) ON CONFLICT (symbol) DO NOTHING');
  const latestCandle = db.prepare('SELECT fetched_at, open, high, low, close, volume FROM candles WHERE instrument_id = ? AND interval = ? AND from_date = ? ORDER BY fetched_at DESC LIMIT 1');
  const insertCandle = db.prepare('INSERT OR IGNORE INTO candles (instrument_id, interval, from_date, fetched_at, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');

  return {
    // asOf leaves out an id resolved later, so a replayed snapshot sees only what was known then.
    instrumentId(symbol: string, asOf = '9999-12-31T23:59:59.999Z'): number | null {
      asOf = iso(asOf);
      const row = instrumentRow.get(symbol, asOf) as { instrument_id: number } | undefined;
      return row ? row.instrument_id : null;
    },
    // The first id resolved for a symbol is kept: replacing it would make snapshots taken under it
    // rebuild without it.
    putInstrument(symbol: string, instrumentId: number, displayName: string | null, at: string) {
      transaction(() => { putInstrument.run(symbol, instrumentId, displayName, stampAfterSnapshots(at)); });
    },

    putSessionFlag(instrumentId: number, open: boolean | null, source: string, at: string) {
      transaction(() => {
        db.prepare('INSERT INTO session_flags (instrument_id, open, source, at) VALUES (?, ?, ?, ?)').run(instrumentId, open === null ? null : open ? 1 : 0, source, stampAfterSnapshots(at));
      });
    },
    // The newest flag that said open or closed; a search answering neither is kept but skipped here.
    sessionFlag(instrumentId: number, asOf: string, only: { source?: string; open?: boolean } = {}): SessionFlag | null {
      asOf = iso(asOf);
      const row = db.prepare(`SELECT seq, open, source, at FROM session_flags WHERE instrument_id = ? AND at <= ? AND open IS NOT NULL${only.source === undefined ? '' : ' AND source = ?'}${only.open === undefined ? '' : ' AND open = ?'} ORDER BY at DESC, seq DESC LIMIT 1`)
        .get(instrumentId, asOf, ...(only.source === undefined ? [] : [only.source]), ...(only.open === undefined ? [] : [only.open ? 1 : 0])) as Record<string, any> | undefined;
      return row ? { seq: row.seq, open: row.open === null ? null : row.open === 1, source: row.source, at: row.at } : null;
    },

    putRates(rates: readonly Rate[], at: string) {
      transaction(() => {
        at = stampAfterSnapshots(at);
        const insert = db.prepare('INSERT OR IGNORE INTO rates (instrument_id, fetched_at, ask, bid, last, quote_at) VALUES (?, ?, ?, ?, ?, ?)');
        for (const rate of rates) insert.run(rate.instrumentId, at, rate.ask, rate.bid, rate.lastExecution, rate.date);
      });
    },
    latestRate(instrumentId: number, asOf: string): StoredRate | null {
      asOf = iso(asOf);
      const row = db.prepare('SELECT * FROM rates WHERE instrument_id = ? AND fetched_at <= ? ORDER BY fetched_at DESC LIMIT 1').get(instrumentId, asOf) as Record<string, any> | undefined;
      return row ? { instrumentId: row.instrument_id, ask: row.ask, bid: row.bid, lastExecution: row.last, date: row.quote_at, fetchedAt: row.fetched_at } : null;
    },

    // Saves a candle when it differs from the newest saved version of the same bar, or when that
    // version was read before the bar ended and this one after: readers tell a finished bar by the
    // moment it was read. Returns how many versions were added.
    putCandles(instrumentId: number, interval: CandleInterval, candles: readonly Candle[], at: string): number {
      return transaction(() => {
        at = stampAfterSnapshots(at);
        let added = 0;
        for (const candle of candles) {
          const from = iso(candle.fromDate);
          const last = latestCandle.get(instrumentId, interval, from) as Record<string, any> | undefined;
          const ends = Date.parse(from) + INTERVAL_MS[interval];
          const finishes = last !== undefined && Date.parse(last.fetched_at) < ends && Date.parse(at) >= ends;
          if (last && !finishes && last.open === candle.open && last.high === candle.high && last.low === candle.low && last.close === candle.close && last.volume === candle.volume) continue;
          added += Number(insertCandle.run(instrumentId, interval, from, at, candle.open, candle.high, candle.low, candle.close, candle.volume).changes);
        }
        return added;
      });
    },
    // Each bar as it stood at asOf, oldest first: its newest version read by then.
    candles(instrumentId: number, interval: CandleInterval, asOf: string, limit = 1000): StoredCandle[] {
      asOf = iso(asOf);
      // The key order gives the newest bar dates first, starting at asOf because a bar read by then
      // began by then, so the work stays within `limit` bars however much history lies after asOf.
      const rows = db.prepare(`SELECT c.from_date, c.fetched_at, c.open, c.high, c.low, c.close, c.volume
        FROM (SELECT DISTINCT from_date FROM candles WHERE instrument_id = ? AND interval = ? AND from_date <= ? AND fetched_at <= ? ORDER BY from_date DESC LIMIT ?) d
        JOIN candles c ON c.instrument_id = ? AND c.interval = ? AND c.from_date = d.from_date
          AND c.fetched_at = (SELECT MAX(fetched_at) FROM candles WHERE instrument_id = ? AND interval = ? AND from_date = d.from_date AND fetched_at <= ?)
        ORDER BY c.from_date DESC`).all(instrumentId, interval, asOf, asOf, limit, instrumentId, interval, instrumentId, interval, asOf) as Record<string, any>[];
      return rows.reverse().map(row => ({ fromDate: row.from_date, open: row.open, high: row.high, low: row.low, close: row.close, volume: row.volume, fetchedAt: row.fetched_at }));
    },
    newestCandleDate(instrumentId: number, interval: CandleInterval): string | null {
      const row = db.prepare('SELECT MAX(from_date) AS newest FROM candles WHERE instrument_id = ? AND interval = ?').get(instrumentId, interval) as { newest: string | null };
      return row.newest;
    },

    // Stores a news item once and links it to the symbol. A story already seen under the same feed
    // id, link or headline on the same day is not stored again; it gains the symbol and this read's
    // keys, unless the read matches two stored stories, when which one its keys belong to is unclear.
    putNews(item: NewsInput, symbol: string, at: string): { id: number; added: boolean } {
      return transaction(() => {
        at = stampAfterSnapshots(at);
        const published = iso(item.publishedAt);
        const keys = { url: urlKey(item.url), headline: headlineKey(item.headline, published) };
        const aliases = [`id:${item.source}:${item.externalId}`, ...(keys.url ? [`url:${keys.url}`] : []), `headline:${keys.headline}`];
        const matches = db.prepare(`SELECT DISTINCT item_id FROM news_aliases WHERE key IN (${aliases.map(() => '?').join(', ')}) ORDER BY item_id`)
          .all(...aliases) as { item_id: number }[];
        const existing = matches.length > 0;
        let id: number;
        if (existing) id = matches[0].item_id;
        else {
          id = Number(db.prepare(`INSERT INTO news_items (source, external_id, headline, summary, url, publisher, published_at, first_seen_at, url_key, headline_key)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(item.source, item.externalId, item.headline, item.summary, item.url, item.publisher, published, at, keys.url, keys.headline).lastInsertRowid);
        }
        if (matches.length <= 1) for (const alias of aliases) db.prepare('INSERT OR IGNORE INTO news_aliases (key, item_id) VALUES (?, ?)').run(alias, id);
        db.prepare('INSERT OR IGNORE INTO news_symbols (item_id, symbol, first_seen_at) VALUES (?, ?, ?)').run(id, symbol, at);
        return { id, added: !existing };
      });
    },
    // News for a symbol known by asOf and published within the window before it, newest first.
    news(symbol: string, asOf: string, sinceMs: number): StoredNews[] {
      asOf = iso(asOf);
      const since = new Date(Date.parse(asOf) - sinceMs).toISOString();
      return (db.prepare(`SELECT n.* FROM news_items n JOIN news_symbols s ON s.item_id = n.id
        WHERE s.symbol = ? AND s.first_seen_at <= ? AND n.published_at >= ? AND n.published_at <= ? ORDER BY n.published_at DESC, n.id DESC`)
        .all(symbol, asOf, since, asOf) as Record<string, any>[]).map(row => ({ id: row.id, source: row.source, headline: row.headline,
        summary: row.summary, url: row.url, publisher: row.publisher, publishedAt: row.published_at, firstSeenAt: row.first_seen_at }));
    },

    putFiling(filing: FilingInput, at: string): boolean {
      return transaction(() => Number(db.prepare(`INSERT OR IGNORE INTO filings (accession, cik, symbol, form, filed_on, accepted_at, description, url, first_seen_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(filing.accession, filing.cik, filing.symbol, filing.form, filing.filedOn,
        filing.acceptedAt === null ? null : iso(filing.acceptedAt), filing.description, filing.url, stampAfterSnapshots(at)).changes) === 1);
    },
    filings(symbol: string, asOf: string, sinceMs: number): StoredFiling[] {
      asOf = iso(asOf);
      const since = new Date(Date.parse(asOf) - sinceMs).toISOString();
      return (db.prepare(`SELECT * FROM filings WHERE symbol = ? AND first_seen_at <= ? AND COALESCE(accepted_at, filed_on || 'T00:00:00.000Z') >= ?
        ORDER BY COALESCE(accepted_at, filed_on || 'T00:00:00.000Z') DESC, accession DESC`).all(symbol, asOf, since) as Record<string, any>[]).map(row => ({
        accession: row.accession, cik: row.cik, symbol: row.symbol, form: row.form, filedOn: row.filed_on, acceptedAt: row.accepted_at,
        description: row.description, url: row.url, firstSeenAt: row.first_seen_at }));
    },

    log(source: string, target: string, ok: boolean, detail: string | null, at: string) {
      at = iso(at);
      db.prepare('INSERT INTO fetch_log (at, source, target, ok, detail) VALUES (?, ?, ?, ?, ?)').run(at, source, target, ok ? 1 : 0, detail === null ? null : detail.slice(0, 500));
    },
    // Builds and saves a snapshot under the write lock, so no write can land between what it read and
    // the moment it is saved under.
    putSnapshot(symbol: string, at: string, build: () => unknown) {
      at = iso(at);
      transaction(() => { db.prepare('INSERT INTO snapshots (symbol, at, data) VALUES (?, ?, ?)').run(symbol, at, JSON.stringify(build())); });
    },
    snapshots(symbol: string): { at: string; data: unknown }[] {
      return (db.prepare('SELECT at, data FROM snapshots WHERE symbol = ? ORDER BY at, seq').all(symbol) as Record<string, any>[])
        .map(row => ({ at: row.at, data: JSON.parse(row.data) }));
    },
    counts(): Record<string, number> {
      const result: Record<string, number> = {};
      for (const table of ['instruments', 'session_flags', 'rates', 'candles', 'news_items', 'news_symbols', 'filings', 'fetch_log', 'snapshots']) {
        result[table] = (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
      }
      return result;
    },
    db,
    close: () => db.close(),
  };
}

export type MarketStore = ReturnType<typeof openMarketStore>;
