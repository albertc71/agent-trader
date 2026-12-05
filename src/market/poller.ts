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

// A refusal is logged by its status only: a provider's error body can echo the request, key included,
// and the fetch log is kept in the file and printed. The other errors carry this project's own fixed text.
const reason = (error: unknown) => error instanceof BrokerStatusError || error instanceof FeedStatusError ? `HTTP ${error.status}`
  : error instanceof Error ? error.message : 'failed';

export type MarketBroker = Pick<EtoroBroker, 'search' | 'rates' | 'candles'>;

export interface PollerOptions {
  broker: MarketBroker;
  store: MarketStore;
  stocks: readonly WatchedStock[];
  finnhub: Finnhub | null;
  edgar: Edgar | null;
  clock?: Clock;
}

// Three lanes run side by side, so neither slow open-flag searches nor slow candle, news or filings
// reads hold up the 30-second quotes. Within the feed lane snapshots run last, so they see what that
// lane read. A lane never overlaps itself.
const SESSION_LANE: readonly Job[] = ['sessions'];
const RATE_LANE: readonly Job[] = ['rates'];
const FEED_LANE: readonly Job[] = ['fiveMinute', 'daily', 'news', 'filings', 'snapshots'];

export function createPoller({ broker, store, stocks, finnhub, edgar, clock = systemClock }: PollerOptions) {
  const nextRun = new Map<Job, number>();
  // Set by each sessions round, so the next rates round also quotes stocks whose state is unknown.
  let unknownDue = false;
  const stamp = () => new Date(clock.now()).toISOString();

  // Logs each call under the moment it started; an answer that arrived but lacks something asked for
  // is logged as failed with what was missing, and its usable part is still returned.
  async function attempt<T>(source: string, target: string, run: () => Promise<T>, describe: (value: T) => string, missing?: (value: T) => string | null): Promise<T | null> {
    const started = stamp();
    try {
      const value = await run();
      const gap = missing?.(value) ?? null;
      store.log(source, target, gap === null, gap ?? describe(value), started);
      return value;
    } catch (error) {
      store.log(source, target, false, reason(error), started);
      return null;
    }
  }

  const resolved = () => stocks.map(stock => ({ stock, id: store.instrumentId(stock.symbol) })).filter((item): item is { stock: WatchedStock; id: number } => item.id !== null);

  // One search per stock gives its open flag; for a stock not yet resolved it also gives the
  // instrument id, which is kept and read from the store afterwards.
  async function refreshSessions() {
    for (const stock of stocks) {
      const cached = store.instrumentId(stock.symbol);
      const target = `${cached === null ? 'resolve' : 'session'} ${stock.symbol}`;
      const idOf = (items: readonly { instrumentId: number }[]) => {
        if (cached !== null) return items.some(item => item.instrumentId === cached) ? cached : null;
        const ids = [...new Set(items.map(item => item.instrumentId))];
        return ids.length === 1 ? ids[0] : null;
      };
      const found = await attempt('etoro', target, () => broker.search(stock.symbol), items => `${items.length} exact matches`,
        items => idOf(items) !== null ? null : cached !== null ? `instrument ${cached} missing from the answer` : `expected one instrument, found ${new Set(items.map(item => item.instrumentId)).size}`);
      const id = found ? idOf(found) : null;
      if (!found || id === null) continue;
      const item = found.find(entry => entry.instrumentId === id)!;
      const at = stamp();
      if (cached === null) store.putInstrument(stock.symbol, id, item.displayName?.trim() || null, at);
      noteSearchFlag(store, item, at);
    }
  }

  // Quotes every 30 s for stocks whose exchange is open, and on the 5-minute round for stocks whose
  // state is unknown. A stock whose exchange is closed gets none.
  async function pollRates(includeUnknown: boolean) {
    const now = stamp();
    const ids = resolved().filter(({ id }) => { const state = sessionState(store, id, now); return state === 'open' || (includeUnknown && state === 'unknown'); }).map(item => item.id);
    if (ids.length === 0) return;
    const rates = await attempt('etoro', `rates ${ids.join(',')}`, () => broker.rates(ids), items => `${items.length} quotes`,
      items => { const absent = ids.filter(id => !items.some(rate => rate.instrumentId === id)); return absent.length > 0 ? `no quote for ${absent.join(',')}` : null; });
    if (rates) store.putRates(rates.filter(rate => ids.includes(rate.instrumentId)), stamp());
  }

  // The first read of a stock takes the full 1,000 bars; later reads take what is missing plus two.
  async function pollCandles(interval: 'FiveMinutes' | 'OneDay', onlyTrading: boolean) {
    const now = stamp();
    for (const { stock, id } of resolved()) {
      const newest = store.newestCandleDate(id, interval);
      if (newest !== null && onlyTrading && sessionState(store, id, now) === 'closed') continue;
      const count = newest === null ? MAX_CANDLES : Math.min(MAX_CANDLES, Math.max(1, Math.ceil((Date.parse(now) - Date.parse(newest)) / BAR_MS[interval])) + 2);
      const candles = await attempt('etoro', `candles ${stock.symbol} ${interval} ${count}`, () => broker.candles(id, interval as CandleInterval, count), reply => `${reply.bars.length} bars`,
        reply => reply.rejected > 0 ? `${reply.rejected} unreadable bars dropped, ${reply.bars.length} kept` : reply.bars.length === 0 ? 'no bars for this instrument' : null);
      if (candles && candles.bars.length > 0) {
        const added = store.putCandles(id, interval, candles.bars, stamp());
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
    for (const stock of stocks) store.putSnapshot(stock.symbol, now.toISOString(), () => buildSnapshot(store, stock, now));
  }

  const jobs: Record<Job, () => Promise<void> | void> = {
    sessions: async () => { await refreshSessions(); unknownDue = true; },
    rates: async () => { const includeUnknown = unknownDue; unknownDue = false; await pollRates(includeUnknown); },
    fiveMinute: () => pollCandles('FiveMinutes', true),
    daily: () => pollCandles('OneDay', false),
    news: pollNews,
    filings: pollFilings,
    snapshots: takeSnapshots,
  };

  // The sessions round in flight, if any. On a fresh start it resolves the instrument ids, so the
  // rates lane waits for it while no id is known, and the feed lane always waits for it.
  let sessionsRun: Promise<void> = Promise.resolve();

  async function runLane(lane: readonly Job[], ran: Job[]) {
    for (const job of lane) {
      const now = clock.now();
      if ((nextRun.get(job) ?? 0) > now) continue;
      nextRun.set(job, now + INTERVALS[job]);
      const run = (async () => { await jobs[job](); })();
      if (job === 'sessions') sessionsRun = run.catch(() => {});
      try { await run; } catch (error) { store.log('poller', job, false, reason(error), stamp()); }
      ran.push(job);
    }
  }

  const running = new Map<readonly Job[], Promise<void>>();
  function startLanes(ran: Job[]): Promise<unknown> {
    if (!running.has(SESSION_LANE)) running.set(SESSION_LANE, runLane(SESSION_LANE, ran).finally(() => running.delete(SESSION_LANE)));
    if (!running.has(RATE_LANE)) running.set(RATE_LANE, (async () => { if (resolved().length === 0) await sessionsRun; await runLane(RATE_LANE, ran); })().finally(() => running.delete(RATE_LANE)));
    if (!running.has(FEED_LANE)) running.set(FEED_LANE, (async () => { await sessionsRun; await runLane(FEED_LANE, ran); })().finally(() => running.delete(FEED_LANE)));
    return Promise.all(running.values());
  }

  // Starts every due job whose lane is free and waits for both lanes.
  async function runDue(): Promise<Job[]> {
    const ran: Job[] = [];
    await startLanes(ran);
    return ran;
  }

  // Runs until the clock passes `until`, checking every second which jobs are due, without waiting
  // for a busy lane.
  async function runUntil(until: number) {
    while (clock.now() < until) {
      void startLanes([]);
      await clock.sleep(1000);
    }
    await Promise.all(running.values());
  }

  return { runDue, runUntil, refreshSessions, pollRates, pollCandles, pollNews, pollFilings, takeSnapshots };
}
