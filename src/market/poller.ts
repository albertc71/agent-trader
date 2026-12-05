import type { EtoroBroker } from '../broker/etoro.ts';
import type { CandleInterval } from '../broker/routes.ts';
import { BrokerStatusError, systemClock } from '../broker/transport.ts';
import type { Clock } from '../broker/transport.ts';
import type { Edgar } from '../news/edgar.ts';
import type { Finnhub } from '../news/finnhub.ts';
import { FeedStatusError } from '../news/http.ts';
import { hasNewsFeed } from '../watchlist.ts';
import type { WatchedStock } from '../watchlist.ts';
import { buildSnapshot } from './snapshot.ts';
import { noteSearchFlag, sessionState } from './sessions.ts';
import type { MarketStore } from './store.ts';

// Polls eToro market data, Finnhub news and SEC filings for the watchlist into the store. Each job
// runs on its own interval; a failed call is logged and the next round tries again, so one bad
// answer never stops the others. eToro calls share the transport's 60 a minute market data budget:
// a full round of these jobs uses about 7 a minute for ten stocks.

export const INTERVALS = Object.freeze({
  rates: 30_000,
  sessions: 5 * 60_000,
  fiveMinute: 5 * 60_000,
  daily: 30 * 60_000,
  news: 5 * 60_000,
  filings: 10 * 60_000,
  snapshots: 5 * 60_000,
});
export type Job = keyof typeof INTERVALS;

export const MAX_CANDLES = 1000;
const BAR_MS: Record<'FiveMinutes' | 'OneDay', number> = { FiveMinutes: 5 * 60_000, OneDay: 24 * 60 * 60_000 };
const NEWS_LOOKBACK_MS = 24 * 60 * 60_000;
const FILINGS_LOOKBACK_MS = 30 * 24 * 60 * 60_000;

const reason = (error: unknown) => error instanceof BrokerStatusError ? `HTTP ${error.status} ${error.detail}`
  : error instanceof FeedStatusError || error instanceof Error ? error.message : 'failed';

export type MarketBroker = Pick<EtoroBroker, 'search' | 'rates' | 'candles'>;

export interface PollerOptions {
  broker: MarketBroker;
  store: MarketStore;
  stocks: readonly WatchedStock[];
  finnhub: Finnhub | null;
  edgar: Edgar | null;
  clock?: Clock;
}

export function createPoller({ broker, store, stocks, finnhub, edgar, clock = systemClock }: PollerOptions) {
  const nextRun = new Map<Job, number>();
  // Set by each sessions round, so the next rates round also quotes stocks whose state is unknown.
  let unknownDue = false;
  const stamp = () => new Date(clock.now()).toISOString();

  async function attempt<T>(source: string, target: string, run: () => Promise<T>, describe: (value: T) => string): Promise<T | null> {
    try {
      const value = await run();
      store.log(source, target, true, describe(value), stamp());
      return value;
    } catch (error) {
      store.log(source, target, false, reason(error), stamp());
      return null;
    }
  }

  const resolved = () => stocks.map(stock => ({ stock, id: store.instrumentId(stock.symbol) })).filter((item): item is { stock: WatchedStock; id: number } => item.id !== null);

  // Instrument ids are looked up once and kept; the search that finds one also gives its open flag,
  // so it returns the symbols it resolved and the same round's session poll skips them.
  async function resolveInstruments(): Promise<Set<string>> {
    const resolvedNow = new Set<string>();
    for (const stock of stocks) {
      if (store.instrumentId(stock.symbol) !== null) continue;
      const found = await attempt('etoro', `resolve ${stock.symbol}`, () => broker.search(stock.symbol), items => `${items.length} exact matches`);
      if (!found) continue;
      const ids = [...new Set(found.map(item => item.instrumentId))];
      if (ids.length !== 1) { store.log('etoro', `resolve ${stock.symbol}`, false, `expected one instrument, found ${ids.length}`, stamp()); continue; }
      const at = stamp();
      store.putInstrument(stock.symbol, ids[0], found[0].displayName?.trim() || null, at);
      noteSearchFlag(store, found[0], at);
      resolvedNow.add(stock.symbol);
    }
    return resolvedNow;
  }

  async function pollSessions(skip: ReadonlySet<string> = new Set()) {
    for (const { stock, id } of resolved()) {
      if (skip.has(stock.symbol)) continue;
      const found = await attempt('etoro', `session ${stock.symbol}`, () => broker.search(stock.symbol),
        items => { const item = items.find(entry => entry.instrumentId === id); return item ? `isOpen ${item.isOpen} isExchangeOpen ${item.isExchangeOpen}` : 'instrument missing'; });
      const item = found?.find(entry => entry.instrumentId === id);
      if (item) noteSearchFlag(store, item, stamp());
    }
  }

  // Quotes every 30 s for stocks whose exchange is open, and on the 5-minute round for stocks whose
  // state is unknown. A stock whose exchange is closed gets none.
  async function pollRates(includeUnknown: boolean) {
    const now = stamp();
    const ids = resolved().filter(({ id }) => { const state = sessionState(store, id, now); return state === 'open' || (includeUnknown && state === 'unknown'); }).map(item => item.id);
    if (ids.length === 0) return;
    const rates = await attempt('etoro', `rates ${ids.join(',')}`, () => broker.rates(ids), items => `${items.length} quotes`);
    if (rates) store.putRates(rates.filter(rate => ids.includes(rate.instrumentId)), stamp());
  }

  // The first read of a stock takes the full 1,000 bars; later reads take what is missing plus two.
  async function pollCandles(interval: 'FiveMinutes' | 'OneDay', onlyTrading: boolean) {
    const now = stamp();
    for (const { stock, id } of resolved()) {
      const newest = store.newestCandleDate(id, interval);
      if (newest !== null && onlyTrading && sessionState(store, id, now) === 'closed') continue;
      const count = newest === null ? MAX_CANDLES : Math.min(MAX_CANDLES, Math.max(1, Math.ceil((Date.parse(now) - Date.parse(newest)) / BAR_MS[interval])) + 2);
      const candles = await attempt('etoro', `candles ${stock.symbol} ${interval} ${count}`, () => broker.candles(id, interval as CandleInterval, count), items => `${items.length} bars`);
      if (candles) {
        const added = store.putCandles(id, interval, candles, stamp());
        store.log('store', `candles ${stock.symbol} ${interval}`, true, `${added} new versions`, stamp());
      }
    }
  }

  async function pollNews() {
    if (!finnhub) return;
    const now = clock.now();
    for (const stock of stocks.filter(hasNewsFeed)) {
      const items = await attempt('finnhub', `company-news ${stock.symbol}`, () => finnhub.companyNews(stock.symbol, new Date(now - NEWS_LOOKBACK_MS), new Date(now)), list => `${list.length} items`);
      if (!items) continue;
      const at = stamp();
      const added = items.filter(item => store.putNews(item, stock.symbol, at).added).length;
      store.log('store', `news ${stock.symbol}`, true, `${added} new of ${items.length}`, at);
    }
  }

  async function pollFilings() {
    if (!edgar) return;
    const now = clock.now();
    for (const stock of stocks.filter(hasNewsFeed)) {
      if (stock.cik === undefined) continue;
      const cik = stock.cik;
      const filings = await attempt('sec', `submissions ${stock.symbol}`, () => edgar.recentFilings({ symbol: stock.symbol, cik }, new Date(now - FILINGS_LOOKBACK_MS)), list => `${list.length} filings`);
      if (!filings) continue;
      const at = stamp();
      const added = filings.filter(filing => store.putFiling(filing, at)).length;
      store.log('store', `filings ${stock.symbol}`, true, `${added} new of ${filings.length}`, at);
    }
  }

  function takeSnapshots() {
    const now = new Date(clock.now());
    for (const stock of stocks) store.putSnapshot(stock.symbol, now.toISOString(), buildSnapshot(store, stock, now));
  }

  const jobs: Record<Job, () => Promise<void> | void> = {
    sessions: async () => { await pollSessions(await resolveInstruments()); unknownDue = true; },
    rates: async () => { const includeUnknown = unknownDue; unknownDue = false; await pollRates(includeUnknown); },
    fiveMinute: () => pollCandles('FiveMinutes', true),
    daily: () => pollCandles('OneDay', false),
    news: pollNews,
    filings: pollFilings,
    snapshots: takeSnapshots,
  };
  // Order within one round: sessions first, so the rates and candles jobs read fresh open flags,
  // and snapshots last, so they see everything this round read.
  const ORDER: Job[] = ['sessions', 'rates', 'fiveMinute', 'daily', 'news', 'filings', 'snapshots'];

  async function runDue(): Promise<Job[]> {
    const ran: Job[] = [];
    for (const job of ORDER) {
      const now = clock.now();
      if ((nextRun.get(job) ?? 0) > now) continue;
      nextRun.set(job, now + INTERVALS[job]);
      await jobs[job]();
      ran.push(job);
    }
    return ran;
  }

  // Runs rounds until the clock passes `until`, checking every second which jobs are due.
  async function runUntil(until: number) {
    while (clock.now() < until) {
      await runDue();
      await clock.sleep(1000);
    }
  }

  return { runDue, runUntil, resolveInstruments, pollSessions, pollRates, pollCandles, pollNews, pollFilings, takeSnapshots };
}
