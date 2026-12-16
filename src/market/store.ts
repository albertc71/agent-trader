import { DatabaseSync } from 'node:sqlite';
import { cacheStatements } from '../sqlite.ts';
import { initializeLegacyStore } from '../environment.ts';
import { createHash } from 'node:crypto';
import type { Candle, CandleInterval, Rate } from '../broker/adapter.ts';

// Everything the market data and news pollers read is kept here, stamped with the time it was read,
// so a later run can rebuild exactly what the trader knew at any past moment. Candles are kept as
// versions: a bar still forming changes between reads, and replay must see it as it was then.
//
// Each write also takes the next number of one counter kept in the file (ord), whichever connection
// or process makes it. A snapshot records the counter as it read (through), and a replay reads only
// rows numbered up to it, so no later write joins a past snapshot, even one stamped with the same
// millisecond or an earlier one after the clock went back. The read times stay as they were observed,
// and the newest version of anything is the one written last, except that a bar's finished version is
// preferred over a forming one written after it.

const SCHEMA = `
CREATE TABLE IF NOT EXISTS write_order (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  n INTEGER NOT NULL
);
INSERT OR IGNORE INTO write_order (id, n) VALUES (1, 0);
CREATE TABLE IF NOT EXISTS instruments (
  symbol TEXT PRIMARY KEY,
  instrument_id INTEGER NOT NULL,
  display_name TEXT,
  resolved_at TEXT NOT NULL,
  ord INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS session_flags (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  instrument_id INTEGER NOT NULL,
  open INTEGER,
  source TEXT NOT NULL,
  at TEXT NOT NULL,
  ord INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS session_flags_by_instrument ON session_flags (instrument_id, at);
CREATE TABLE IF NOT EXISTS rates (
  instrument_id INTEGER NOT NULL,
  fetched_at TEXT NOT NULL,
  -- The moment the quote stands for: eToro's quote time, or the moment it was read if that is earlier
  -- or the quote has no time. NULL when its time is unreadable or too far after the read to trust.
  quoted_at TEXT,
  ask REAL NOT NULL,
  bid REAL NOT NULL,
  last REAL,
  quote_at TEXT,
  ord INTEGER NOT NULL,
  PRIMARY KEY (instrument_id, ord)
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
  ord INTEGER NOT NULL,
  -- When the request that read this version was sent; NULL in a file from before it was kept, where
  -- the read time stands in. Only a version asked for after its bar ended shows the bar finished.
  asked_at TEXT,
  PRIMARY KEY (instrument_id, interval, from_date, ord)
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
  ord INTEGER NOT NULL DEFAULT 0,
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
  first_seen_at TEXT NOT NULL,
  ord INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS fetch_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  source TEXT NOT NULL,
  target TEXT NOT NULL,
  ok INTEGER NOT NULL,
  detail TEXT,
  -- The number the poller gave the call, which its request starts carry too; 0 for a row that is no call.
  call_id INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS snapshots (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  at TEXT NOT NULL,
  data TEXT NOT NULL,
  -- The write counter when it was built: it saw the rows numbered up to this.
  through INTEGER NOT NULL,
  -- The version of the calculation rules that built it; 0 for a snapshot from before versions were kept.
  rules INTEGER NOT NULL
);
`;
// Reads walk these from the newest row back and stop at the first that counts, so their work does not
// grow with the stored history.
const INDEXES = `
CREATE INDEX IF NOT EXISTS rates_by_quote_order ON rates (instrument_id, quoted_at, ord);
CREATE INDEX IF NOT EXISTS session_flags_by_order ON session_flags (instrument_id, ord);
CREATE INDEX IF NOT EXISTS candles_by_read ON candles (instrument_id, interval, from_date, fetched_at, ord);
`;
// Files written before the write counter: their rows are numbered 0 or below and their snapshots
// through 0, so an old snapshot sees every old row and no new one, as the old time cutoff kept it.
// Rates and candles are copied into tables keyed by ord, numbered newest read highest, since their
// old keys merged two reads stamped with the same millisecond.
const COUNTER = 'INTEGER NOT NULL DEFAULT 0';
const ADDED_COLUMNS: readonly [table: string, column: string, type: string][] = [
  ['instruments', 'ord', COUNTER], ['session_flags', 'ord', COUNTER], ['news_symbols', 'ord', COUNTER], ['filings', 'ord', COUNTER],
  ['snapshots', 'through', COUNTER], ['snapshots', 'rules', COUNTER], ['fetch_log', 'call_id', COUNTER], ['candles', 'asked_at', 'TEXT'],
];
const RATES_TABLE = `CREATE TABLE rates (instrument_id INTEGER NOT NULL, fetched_at TEXT NOT NULL, quoted_at TEXT, ask REAL NOT NULL, bid REAL NOT NULL,
  last REAL, quote_at TEXT, ord INTEGER NOT NULL, PRIMARY KEY (instrument_id, ord));`;
const REKEYED: Readonly<Record<'rates' | 'candles', string>> = {
  rates: `
ALTER TABLE rates RENAME TO rates_before_order;
${RATES_TABLE}
INSERT INTO rates SELECT instrument_id, fetched_at, NULL, ask, bid, last, quote_at,
  -ROW_NUMBER() OVER (PARTITION BY instrument_id ORDER BY fetched_at DESC) FROM rates_before_order;
DROP TABLE rates_before_order;`,
  candles: `
ALTER TABLE candles RENAME TO candles_before_order;
CREATE TABLE candles (instrument_id INTEGER NOT NULL, interval TEXT NOT NULL, from_date TEXT NOT NULL, fetched_at TEXT NOT NULL, open REAL NOT NULL,
  high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL, volume REAL, ord INTEGER NOT NULL, PRIMARY KEY (instrument_id, interval, from_date, ord));
INSERT INTO candles SELECT instrument_id, interval, from_date, fetched_at, open, high, low, close, volume,
  -ROW_NUMBER() OVER (PARTITION BY instrument_id, interval, from_date ORDER BY fetched_at DESC) FROM candles_before_order;
DROP TABLE candles_before_order;`,
};
// Files written with the write counter but before a quote's time could be marked unusable: quoted_at
// held eToro's stamp, or the read time, and could not be empty. Rows keep their numbers, so snapshots
// keep their cutoffs; the moment each stands for is filled in again below.
const QUOTE_TIME_NULLABLE = `
ALTER TABLE rates RENAME TO rates_before_quote_time;
${RATES_TABLE}
INSERT INTO rates (instrument_id, fetched_at, quoted_at, ask, bid, last, quote_at, ord)
  SELECT instrument_id, fetched_at, NULL, ask, bid, last, quote_at, ord FROM rates_before_quote_time;
DROP TABLE rates_before_quote_time;`;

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

export interface SavedSnapshot {
  at: string;
  through: number;
  rules: number;
  data: unknown;
}

export interface StoredRate extends Rate {
  fetchedAt: string;
  // The moment the quote stands for, as representedTime gives it.
  quotedAt: string;
}

// A quote's trade price, else its bid-ask midpoint, and the moment it stands for. traded says the price
// is a trade: a midpoint is no evidence that anything traded at that price.
export interface Observation {
  price: number;
  at: string;
  traded: boolean;
}

// eToro's clock and this computer's can differ by seconds; a quote stamped later than this after it
// was read has a broken time and is not used.
export const QUOTE_CLOCK_SLACK_MS = 60_000;

// The moment a quote read at `fetched` stands for: its own time, or the read if that is earlier or it
// has none. null when its time cannot be read or lies past the slack, so the quote is not used.
export function representedTime(date: string | null, fetched: string): string | null {
  if (date === null) return iso(fetched);
  const quoted = Date.parse(date);
  if (!Number.isFinite(quoted) || quoted > Date.parse(fetched) + QUOTE_CLOCK_SLACK_MS) return null;
  return new Date(Math.min(quoted, Date.parse(fetched))).toISOString();
}

export function observe(rate: StoredRate): Observation {
  const traded = rate.lastExecution !== null && rate.lastExecution > 0;
  return { price: traded ? rate.lastExecution! : (rate.ask + rate.bid) / 2, at: rate.quotedAt, traded };
}

// A bar as it stood at some moment: when that version's answer arrived, and when its request was sent.
// The bar was finished only if the request was sent after the bar ended.
export interface StoredCandle extends Candle {
  fetchedAt: string;
  askedAt: string;
  // Older files kept only the answer time. Replay uses it as askedAt, but it cannot confirm a close.
  inferredRequestTime?: true;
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

const codeOnlyStores = new WeakSet<object>();
export const isCodeOnlyMarketStore = (store: unknown): boolean => typeof store === 'object' && store !== null && codeOnlyStores.has(store);

export function openMarketStore(path: string, owner?: 'ibkr-recorded' | 'saxo-sim') {
  const db = new DatabaseSync(path);
  cacheStatements(db);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  initializeLegacyStore(db, path, SCHEMA, owner);
  db.exec('PRAGMA journal_mode = WAL;');

  function transaction<T>(run: () => T): T {
    const nested = db.isTransaction;
    db.exec(nested ? 'SAVEPOINT market_write' : 'BEGIN IMMEDIATE');
    try {
      const result = run();
      db.exec(nested ? 'RELEASE market_write' : 'COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec(nested ? 'ROLLBACK TO market_write; RELEASE market_write' : 'ROLLBACK');
      throw error;
    }
  }

  transaction(() => {
    const columns = (table: string) => db.prepare(`PRAGMA table_info(${table})`).all() as { name: string; notnull: number }[];
    const has = (table: string, column: string) => columns(table).some(row => row.name === column);
    for (const table of ['rates', 'candles'] as const) {
      const rekey = !has(table, 'ord');
      const quoteTimeRequired = table === 'rates' && !rekey && columns('rates').some(row => row.name === 'quoted_at' && row.notnull === 1);
      if (!rekey && !quoteTimeRequired) continue;
      db.exec(rekey ? REKEYED[table] : QUOTE_TIME_NULLABLE);
      // The moment each copied quote stands for comes from the same function new reads use, so the two agree.
      if (table === 'rates') {
        const fill = db.prepare('UPDATE rates SET quoted_at = ? WHERE instrument_id = ? AND ord = ?');
        for (const row of db.prepare('SELECT instrument_id, ord, fetched_at, quote_at FROM rates').all() as Record<string, any>[]) fill.run(representedTime(row.quote_at, row.fetched_at), row.instrument_id, row.ord);
      }
    }
    // After the copies above, which build their tables without the later columns.
    for (const [table, column, type] of ADDED_COLUMNS) if (!has(table, column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    db.exec(INDEXES);
  });

  // Files written before aliases were kept get the keys their stories were stored under, once:
  // user_version 1 marks a file whose aliases are complete.
  transaction(() => {
    if ((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version >= 1) return;
    db.exec(`INSERT OR IGNORE INTO news_aliases (key, item_id) SELECT 'id:' || source || ':' || external_id, id FROM news_items;
      INSERT OR IGNORE INTO news_aliases (key, item_id) SELECT 'url:' || url_key, id FROM news_items WHERE url_key IS NOT NULL;
      INSERT OR IGNORE INTO news_aliases (key, item_id) SELECT 'headline:' || headline_key, id FROM news_items;
      PRAGMA user_version = 1;`);
  });

  // The next number of the file's write counter. Callers run it inside the write's transaction, so
  // a number is visible only together with the rows written under it.
  const bump = db.prepare('UPDATE write_order SET n = n + 1 WHERE id = 1 RETURNING n');
  const nextOrd = () => (bump.get() as { n: number }).n;
  const counter = db.prepare('SELECT n FROM write_order WHERE id = 1');
  // Reads see rows numbered up to this; a replay narrows it to what its snapshot saw.
  let through = Number.MAX_SAFE_INTEGER;
  function readThrough<T>(n: number, read: () => T): T {
    const outer = through;
    through = n;
    try { return read(); } finally { through = outer; }
  }

  const instrumentRow = db.prepare('SELECT instrument_id, display_name FROM instruments WHERE symbol = ? AND resolved_at <= ? AND ord <= ?');
  const putInstrument = db.prepare('INSERT INTO instruments (symbol, instrument_id, display_name, resolved_at, ord) VALUES (?, ?, ?, ?, ?) ON CONFLICT (symbol) DO NOTHING');
  const latestCandle = db.prepare('SELECT fetched_at, asked_at, open, high, low, close, volume FROM candles WHERE instrument_id = ? AND interval = ? AND from_date = ? ORDER BY ord DESC LIMIT 1');
  const insertCandle = db.prepare('INSERT OR IGNORE INTO candles (instrument_id, interval, from_date, fetched_at, asked_at, open, high, low, close, volume, ord) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  // A quote counts when it has a price and a time it can stand for.
  const validQuote = 'quoted_at IS NOT NULL AND (last > 0 OR (ask > 0 AND bid > 0))';
  const toRate = (row: Record<string, any>): StoredRate => ({ instrumentId: row.instrument_id, ask: row.ask, bid: row.bid, lastExecution: row.last, date: row.quote_at, fetchedAt: row.fetched_at, quotedAt: row.quoted_at });

  const store = {
    // Other stores keep news IDs, so commit before yielding. Keep earlier writes only if the
    // transaction survives the failed write.
    batch(run: () => undefined) {
      const failure = transaction(() => {
        try { run(); } catch (error) {
          if (!db.isTransaction) throw error;
          return { error };
        }
      });
      if (failure) throw failure.error;
    },
    // asOf leaves out an id resolved later, so a replayed snapshot sees only what was known then.
    instrumentId(symbol: string, asOf = '9999-12-31T23:59:59.999Z'): number | null {
      asOf = iso(asOf);
      const row = instrumentRow.get(symbol, asOf, through) as { instrument_id: number } | undefined;
      return row ? row.instrument_id : null;
    },
    // The first id resolved for a symbol is kept: replacing it would make snapshots taken under it
    // rebuild without it.
    putInstrument(symbol: string, instrumentId: number, displayName: string | null, at: string) {
      transaction(() => { putInstrument.run(symbol, instrumentId, displayName, iso(at), nextOrd()); });
    },

    putSessionFlag(instrumentId: number, open: boolean | null, source: string, at: string) {
      transaction(() => {
        db.prepare('INSERT INTO session_flags (instrument_id, open, source, at, ord) VALUES (?, ?, ?, ?, ?)').run(instrumentId, open === null ? null : open ? 1 : 0, source, iso(at), nextOrd());
      });
    },
    // The flag written last that said open or closed, from one of the given sources when they are
    // named; a search answering neither is kept but skipped here.
    sessionFlag(instrumentId: number, asOf: string, only: { source?: readonly string[]; open?: boolean } = {}): SessionFlag | null {
      asOf = iso(asOf);
      const sources = only.source ?? [];
      const row = db.prepare(`SELECT seq, open, source, at FROM session_flags WHERE instrument_id = ? AND at <= ? AND ord <= ? AND open IS NOT NULL${only.source === undefined ? '' : ` AND source IN (${sources.map(() => '?').join(', ')})`}${only.open === undefined ? '' : ' AND open = ?'} ORDER BY ord DESC, seq DESC LIMIT 1`)
        .get(instrumentId, asOf, through, ...sources, ...(only.open === undefined ? [] : [only.open ? 1 : 0])) as Record<string, any> | undefined;
      return row ? { seq: row.seq, open: row.open === null ? null : row.open === 1, source: row.source, at: row.at } : null;
    },

    putRates(rates: readonly Rate[], at: string) {
      transaction(() => {
        at = iso(at);
        const ord = nextOrd();
        const insert = db.prepare('INSERT INTO rates (instrument_id, fetched_at, quoted_at, ask, bid, last, quote_at, ord) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
        for (const rate of rates) {
          insert.run(rate.instrumentId, at, representedTime(rate.date, at), rate.ask, rate.bid, rate.lastExecution, rate.date, ord);
        }
      });
    },
    // The valid quote that stands for the newest moment among those read by asOf: a later read
    // repeating an older quote, or one with a broken time, does not hide it.
    latestRate(instrumentId: number, asOf: string): StoredRate | null {
      asOf = iso(asOf);
      // +ord keeps SQLite off the primary key's ord range, which would read and sort every quote of the
      // stock; the quote-time index finds the newest first.
      const row = db.prepare(`SELECT * FROM rates WHERE instrument_id = ? AND quoted_at <= ? AND fetched_at <= ? AND +ord <= ? AND ${validQuote}
        ORDER BY quoted_at DESC, ord DESC LIMIT 1`).get(instrumentId, asOf, asOf, through) as Record<string, any> | undefined;
      return row ? toRate(row) : null;
    },
    // Every valid quote read by asOf that was quoted within the window before it, oldest first, as
    // observed trades for the session's low and high.
    observations(instrumentId: number, asOf: string, sinceMs: number): Observation[] {
      asOf = iso(asOf);
      const since = new Date(Date.parse(asOf) - sinceMs).toISOString();
      return (db.prepare(`SELECT * FROM rates WHERE instrument_id = ? AND quoted_at >= ? AND quoted_at <= ? AND fetched_at <= ? AND +ord <= ? AND ${validQuote}
        ORDER BY quoted_at, ord`).all(instrumentId, since, asOf, asOf, through) as Record<string, any>[]).map(row => observe(toRate(row)));
    },

    // Saves a candle when it differs from the newest saved version of the same bar, when that version
    // stands for an earlier moment than this one, or when that version was read later than this one, as
    // after the clock went back: a reader at this read's moment cannot see it. A version stands for the
    // moment its request was sent while the bar was forming, and for the bar's end once it was asked
    // for after it ended (readers tell a finished bar by the moment its request was sent, since an answer
    // can arrive after the close yet describe the bar before it), so an unchanged forming bar read again
    // later is kept: a quote is weighed against the moment its close stands for. An unchanged read of a
    // finished bar adds nothing, except to confirm a daily close from a file that kept no request times.
    // `at` is when the answer arrived, `asked` when its request was sent.
    // Returns how many versions were added.
    putCandles(instrumentId: number, interval: CandleInterval, candles: readonly Candle[], at: string, asked: string = at): number {
      return transaction(() => {
        at = iso(at);
        asked = iso(asked);
        const requestMs = Date.parse(asked);
        const ord = nextOrd();
        let added = 0;
        for (const candle of candles) {
          const from = iso(candle.fromDate);
          const last = latestCandle.get(instrumentId, interval, from) as Record<string, any> | undefined;
          const ends = Date.parse(from) + INTERVAL_MS[interval];
          const standsFor = (sent: number) => Math.min(sent, ends);
          const later = last !== undefined && standsFor(requestMs) > standsFor(Date.parse(last.asked_at ?? last.fetched_at));
          const confirmsDaily = interval === 'OneDay' && last?.asked_at === null && requestMs >= ends;
          const visible = last !== undefined && Date.parse(last.fetched_at) <= Date.parse(at);
          if (last && visible && !later && !confirmsDaily && last.open === candle.open && last.high === candle.high && last.low === candle.low && last.close === candle.close && last.volume === candle.volume) continue;
          added += Number(insertCandle.run(instrumentId, interval, from, at, asked, candle.open, candle.high, candle.low, candle.close, candle.volume, ord).changes);
        }
        return added;
      });
    },
    // Each bar as it stood at asOf, oldest first: among the versions read by then, the one written last
    // that was asked for after the bar ended, else the one written last. A forming version stored after
    // a finished one, as from a slower reader, is kept for replay but does not replace the finished bar.
    // before, when given, reads the next older page: bars that began before that bar date.
    candles(instrumentId: number, interval: CandleInterval, asOf: string, limit = 1000, before?: string): StoredCandle[] {
      asOf = iso(asOf);
      const upTo = before === undefined ? asOf : new Date(Math.min(Date.parse(asOf), Date.parse(before) - 1)).toISOString();
      // The index gives the newest bar dates first, starting at upTo because a bar read by asOf began
      // by then, so later history is never walked. CROSS JOIN keeps those dates as the outer loop:
      // with a plain JOIN SQLite walks every kept bar of the stock and matches each against them.
      // A single visible version wins regardless of when it was requested. Only revisions need ranking.
      const rows = db.prepare(`SELECT c.from_date, c.fetched_at, c.asked_at, c.open, c.high, c.low, c.close, c.volume
        FROM (SELECT from_date, CASE WHEN COUNT(*) = 1 THEN MAX(ord) END AS only_ord FROM candles
          WHERE instrument_id = ? AND interval = ? AND from_date <= ? AND fetched_at <= ? AND ord <= ?
          GROUP BY from_date ORDER BY from_date DESC LIMIT ?) d
        CROSS JOIN candles c ON c.instrument_id = ? AND c.interval = ? AND c.from_date = d.from_date
          AND c.ord = COALESCE(d.only_ord, (SELECT ord FROM candles WHERE instrument_id = ? AND interval = ? AND from_date = d.from_date AND fetched_at <= ? AND ord <= ?
            ORDER BY COALESCE(asked_at, fetched_at) >= strftime('%Y-%m-%dT%H:%M:%fZ', from_date, ?) DESC, ord DESC LIMIT 1))
        ORDER BY c.from_date DESC`).all(instrumentId, interval, upTo, asOf, through, limit, instrumentId, interval, instrumentId, interval, asOf, through, `+${INTERVAL_MS[interval] / 1000} seconds`) as Record<string, any>[];
      return rows.reverse().map(row => {
        const bar: StoredCandle = {
          fromDate: row.from_date, open: row.open, high: row.high, low: row.low, close: row.close, volume: row.volume,
          fetchedAt: row.fetched_at, askedAt: row.asked_at ?? row.fetched_at,
        };
        if (row.asked_at === null) bar.inferredRequestTime = true;
        return bar;
      });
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
        at = iso(at);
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
        db.prepare('INSERT OR IGNORE INTO news_symbols (item_id, symbol, first_seen_at, ord) VALUES (?, ?, ?, ?)').run(id, symbol, at, nextOrd());
        return { id, added: !existing };
      });
    },
    // News for a symbol known by asOf and published within the window before it, newest first.
    news(symbol: string, asOf: string, sinceMs: number): StoredNews[] {
      asOf = iso(asOf);
      const since = new Date(Date.parse(asOf) - sinceMs).toISOString();
      return (db.prepare(`SELECT n.* FROM news_items n JOIN news_symbols s ON s.item_id = n.id
        WHERE s.symbol = ? AND s.first_seen_at <= ? AND s.ord <= ? AND n.published_at >= ? AND n.published_at <= ? ORDER BY n.published_at DESC, n.id DESC`)
        .all(symbol, asOf, through, since, asOf) as Record<string, any>[]).map(row => ({ id: row.id, source: row.source, headline: row.headline,
        summary: row.summary, url: row.url, publisher: row.publisher, publishedAt: row.published_at, firstSeenAt: row.first_seen_at }));
    },

    putFiling(filing: FilingInput, at: string): boolean {
      return transaction(() => Number(db.prepare(`INSERT OR IGNORE INTO filings (accession, cik, symbol, form, filed_on, accepted_at, description, url, first_seen_at, ord)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(filing.accession, filing.cik, filing.symbol, filing.form, filing.filedOn,
        filing.acceptedAt === null ? null : iso(filing.acceptedAt), filing.description, filing.url, iso(at), nextOrd()).changes) === 1);
    },
    filings(symbol: string, asOf: string, sinceMs: number): StoredFiling[] {
      asOf = iso(asOf);
      const since = new Date(Date.parse(asOf) - sinceMs).toISOString();
      return (db.prepare(`SELECT * FROM filings WHERE symbol = ? AND first_seen_at <= ? AND ord <= ? AND COALESCE(accepted_at, filed_on || 'T00:00:00.000Z') >= ?
        ORDER BY COALESCE(accepted_at, filed_on || 'T00:00:00.000Z') DESC, accession DESC`).all(symbol, asOf, through, since) as Record<string, any>[]).map(row => ({
        accession: row.accession, cik: row.cik, symbol: row.symbol, form: row.form, filedOn: row.filed_on, acceptedAt: row.accepted_at,
        description: row.description, url: row.url, firstSeenAt: row.first_seen_at }));
    },

    log(source: string, target: string, ok: boolean, detail: string | null, at: string, call = 0) {
      at = iso(at);
      db.prepare('INSERT INTO fetch_log (at, source, target, ok, detail, call_id) VALUES (?, ?, ?, ?, ?, ?)').run(at, source, target, ok ? 1 : 0, detail === null ? null : detail.slice(0, 500), call);
    },
    // Builds a snapshot from the rows written so far and saves it with that point of the counter.
    // Rows written while it builds have later numbers, so it needs no write lock to build.
    putSnapshot(symbol: string, at: string, rules: number, build: () => unknown) {
      at = iso(at);
      const seen = (counter.get() as { n: number }).n;
      const data = JSON.stringify(readThrough(seen, build));
      db.prepare('INSERT INTO snapshots (symbol, at, data, through, rules) VALUES (?, ?, ?, ?, ?)').run(symbol, at, data, seen, rules);
    },
    // Runs read with only the rows numbered up to n visible, as a snapshot saved through n saw them.
    readThrough,
    snapshots(symbol: string): SavedSnapshot[] {
      return (db.prepare('SELECT at, through, rules, data FROM snapshots WHERE symbol = ? ORDER BY at, seq').all(symbol) as Record<string, any>[])
        .map(row => ({ at: row.at, through: row.through, rules: row.rules, data: JSON.parse(row.data) }));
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
  if (owner === 'saxo-sim') codeOnlyStores.add(store);
  return store;
}

export type MarketStore = ReturnType<typeof openMarketStore>;
