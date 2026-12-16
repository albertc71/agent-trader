import type { BrokerAdapter, CandleInterval } from '../broker/adapter.ts';
import { systemClock, withRequestStarts, withSendCheck } from '../broker/budget.ts';
import type { Clock } from '../broker/budget.ts';
import { BrokerStatusError, NotSentError } from '../broker/errors.ts';
import type { Edgar } from '../news/edgar.ts';
import type { Finnhub } from '../news/finnhub.ts';
import { FeedStatusError } from '../news/http.ts';
import { hasNewsFeed } from '../watchlist.ts';
import type { WatchedStock } from '../watchlist.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { buildSnapshot, SNAPSHOT_RULES } from './snapshot.ts';
import { inRegularHours, noteSearchFlag, sessionEvidence, sessionState } from './sessions.ts';
import type { MarketStore, NewsInput } from './store.ts';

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
});
export type Job = keyof typeof INTERVALS;

// A job counts as due this long before its time. The timer that starts the trading loop's 30-second
// ticks runs on Node's monotonic clock, while due times are read from the wall clock; the two disagree
// by a millisecond of rounding and by any slewing of the system clock, so a tick 30 s after the last
// quote read can read 29,999 ms. It stays well under the 1 s between runUntil's checks, so quotes there
// keep their 30-second rhythm.
const DUE_SLACK_MS = 250;

export const MAX_CANDLES = 1000;
const BAR_MS: Record<'FiveMinutes' | 'OneDay', number> = { FiveMinutes: 5 * 60_000, OneDay: 24 * 60 * 60_000 };
const NEWS_LOOKBACK_MS = 24 * 60 * 60_000;
const FILINGS_LOOKBACK_MS = 30 * 24 * 60 * 60_000;

// A refusal is logged by its status only: a provider's error body can echo the request, key included,
// and the fetch log is kept in the file and printed. The other errors carry this project's own fixed text.
// A read the poller itself stopped before sending, as no longer due, rather than one the provider
// failed: it is logged as the poller's, so it counts as no failed provider read.
class NotDueError extends NotSentError {}

const reason = (error: unknown) => error instanceof BrokerStatusError || error instanceof FeedStatusError ? `HTTP ${error.status}`
  : error instanceof Error ? error.message : 'failed';

export type MarketBroker = Pick<BrokerAdapter, 'search' | 'rates' | 'candles'> & {
  venue?: string;
  capabilities?: Pick<BrokerAdapter['capabilities'], 'historyBarCap'>;
};

export interface PollerOptions {
  broker: MarketBroker;
  store: MarketStore;
  stocks: readonly WatchedStock[];
  finnhub: Finnhub | null;
  edgar: Edgar | null;
  clock?: Clock;
}

// Four lanes run side by side, so slow open-flag searches or slow daily, news or filings reads hold
// up neither the 30-second quotes nor the 5-minute bars and snapshots. A lane never overlaps itself.
const SESSION_LANE: readonly Job[] = ['sessions'];
const RATE_LANE: readonly Job[] = ['rates'];
const FEED_LANE: readonly Job[] = ['daily', 'news', 'filings'];
const SNAPSHOT_LANE: readonly Job[] = ['fiveMinute'];
const LANES = [SESSION_LANE, RATE_LANE, FEED_LANE, SNAPSHOT_LANE] as const;

// Each call the poller makes gets the next number of this process. The number follows the call's async
// work, so a request start inside it, a repeat after a 429 included, can name the call its result is
// logged under.
const calls = new AsyncLocalStorage<number>();
let lastCall = 0;
export const currentCall = (): number | null => calls.getStore() ?? null;

export function createPoller({ broker, store, stocks, finnhub, edgar, clock = systemClock }: PollerOptions) {
  const venue = broker.venue ?? 'etoro';
  const barCap = broker.capabilities?.historyBarCap && broker.capabilities.historyBarCap > 0 ? broker.capabilities.historyBarCap : MAX_CANDLES;
  const nextRun = new Map<Job, number>();
  // When the rates job next also quotes stocks whose state is unknown: once every 5 minutes, on its own
  // timer, so a slow search round never delays it.
  let nextUnknown = 0;
  const stamp = () => new Date(clock.now()).toISOString();

  // Logs each call under the moment it started; an answer that arrived but lacks something asked for
  // is logged as failed with what was missing, and its usable part is still saved.
  async function attempt<T>(source: string, target: string, run: () => Promise<T>, describe: (value: T) => string,
    save: (value: T) => undefined, missing?: (value: T) => string | null): Promise<void> {
    const started = stamp();
    const call = ++lastCall;
    let saving = false;
    try {
      const value = await calls.run(call, run);
      const gap = missing?.(value) ?? null;
      store.batch(() => {
        store.log(source, target, gap === null, gap ?? describe(value), started, call);
        saving = true;
        save(value);
      });
    } catch (error) {
      // Leave save failures to the lane. The provider's log row survives only if the batch commits.
      if (saving) throw error;
      if (error instanceof NotDueError) store.log('poller', target, true, error.message, started, call);
      else store.log(source, target, false, reason(error), started, call);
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
      await attempt(venue, target, () => broker.search(stock.symbol), items => `${items.length} exact matches`, found => {
        const id = idOf(found);
        if (id === null) return;
        const item = found.find(entry => entry.instrumentId === id)!;
        const at = stamp();
        if (cached === null) store.putInstrument(stock.symbol, id, item.displayName?.trim() || null, at);
        noteSearchFlag(store, item, at);
      }, items => idOf(items) !== null ? null : cached !== null ? `instrument ${cached} missing from the answer` : `expected one instrument, found ${new Set(items.map(item => item.instrumentId)).size}`);
    }
  }

  // Quotes every 30 s for stocks whose exchange is open, and on the 5-minute round for stocks whose
  // state is unknown. A stock whose exchange is closed gets none. The log names each stock with the
  // state that put it in the batch and the flag that decided it. A stock quoted more than once in one
  // answer is logged as failed and none of its quotes is stored, since none can be told to be the one.
  // A batch can wait for the request budget, or a 429, past a close: each stock's state is read again
  // as each request is about to go, and a batch holding one no longer due is not sent but formed again,
  // with the poller's own log line in place of a failed eToro read. The hours are read last, after the
  // flag reads, so a close while those run still stops the request.
  async function pollRates(includeUnknown: boolean) {
    const evidence = (item: { stock: WatchedStock; id: number }, at: string) => ({ ...item, ...sessionEvidence(store, item.stock.market, item.id, at) });
    const due = ({ state }: { state: string }) => state === 'open' || (includeUnknown && state === 'unknown');
    for (;;) {
      const now = stamp();
      const batch = resolved().map(item => evidence(item, now)).filter(due);
      if (batch.length === 0) return;
      const ids = batch.map(item => item.id);
      const target = `rates ${batch.map(({ stock, id, state, flag }) => `${stock.symbol} ${id} ${state}${flag ? ` (${flag.source} at ${flag.at})` : ''}`).join(', ')}`;
      const quotes = (items: readonly { instrumentId: number }[], id: number) => items.filter(rate => rate.instrumentId === id).length;
      let lapsed = false;
      const recheck = () => {
        const read = stamp();
        const states = batch.map(item => evidence(item, read));
        const last = stamp();
        const gone = states.map(item => inRegularHours(item.stock.market, last) ? item : { ...item, state: 'closed' as const }).filter(item => !due(item));
        if (gone.length === 0) return;
        lapsed = true;
        throw new NotDueError(`Not sent: at the request ${gone.map(({ stock, state }) => `${stock.symbol} read ${state}`).join(', ')}`);
      };
      await attempt(venue, target, () => withSendCheck(recheck, () => broker.rates(ids)), items => `${items.length} quotes`, rates => {
        if (!lapsed) store.putRates(rates.filter(rate => ids.includes(rate.instrumentId) && quotes(rates, rate.instrumentId) === 1), stamp());
      }, items => {
        const absent = ids.filter(id => quotes(items, id) === 0);
        const gaps = [...(absent.length > 0 ? [`no quote for ${absent.join(',')}`] : []),
          ...ids.filter(id => quotes(items, id) > 1).map(id => `${quotes(items, id)} quotes for ${id}`)];
        return gaps.length > 0 ? gaps.join('; ') : null;
      });
      if (!lapsed) return;
    }
  }

  // The first read of a stock takes the full 1,000 bars; later reads take what is missing plus two.
  // Returns the moment the read was asked for, or null when no read was made. That moment is the start
  // of the request that answered, after any wait for the rate budget or a 429; a broker that sends no
  // request through the transport gives the moment the read began.
  async function readCandles(stock: WatchedStock, id: number, interval: 'FiveMinutes' | 'OneDay', onlyTrading: boolean): Promise<string | null> {
    const now = stamp();
    const newest = store.newestCandleDate(id, interval);
    if (newest !== null && onlyTrading && sessionState(store, stock.market, id, now) === 'closed') return null;
    let asked = now;
    const count = newest === null ? barCap : Math.min(barCap, Math.max(1, Math.ceil((Date.parse(now) - Date.parse(newest)) / BAR_MS[interval])) + 2);
    const read = async () => {
      const { value, lastStart } = await withRequestStarts(() => broker.candles(id, interval as CandleInterval, count));
      if (lastStart !== null) asked = new Date(lastStart).toISOString();
      return value;
    };
    await attempt(venue, `candles ${stock.symbol} ${interval} ${count}`, read, reply => `${reply.bars.length} bars`, candles => {
      if (candles.bars.length === 0) return;
      const added = store.putCandles(id, interval, candles.bars, stamp(), asked);
      store.log('store', `candles ${stock.symbol} ${interval}`, true, `${added} new versions`, stamp());
    }, reply => reply.rejected > 0 ? `${reply.rejected} unreadable bars dropped, ${reply.bars.length} kept` : reply.bars.length === 0 ? 'no bars for this instrument' : null);
    return asked;
  }

  async function pollCandles(interval: 'FiveMinutes' | 'OneDay', onlyTrading: boolean) {
    for (const { stock, id } of resolved()) await readCandles(stock, id, interval, onlyTrading);
  }

  async function pollNews() {
    if (!finnhub) return;
    const now = clock.now();
    for (const stock of stocks.filter(hasNewsFeed)) {
      await attempt('finnhub', `company-news ${stock.symbol}`, () => finnhub.companyNews(stock.symbol, new Date(now - NEWS_LOOKBACK_MS), new Date(now)), list => `${list.length} items`, items => {
        const at = stamp();
        const added = items.filter(item => store.putNews(item, stock.symbol, at).added);
        const seen = items.filter(item => !added.includes(item));
        // The feed ids, up to ten of each, let two runs be shown to have read the same story.
        const ids = (list: readonly NewsInput[]) => list.length === 0 ? '' : ` (feed ids ${list.slice(0, 10).map(item => item.externalId).join(', ')}${list.length > 10 ? ` and ${list.length - 10} more` : ''})`;
        store.log('store', `news ${stock.symbol}`, true, `${added.length} new${ids(added)}, ${seen.length} seen again${ids(seen)}, of ${items.length} read`, at);
      });
    }
  }

  async function pollFilings() {
    if (!edgar) return;
    const now = clock.now();
    for (const stock of stocks.filter(hasNewsFeed)) {
      if (stock.cik === undefined) continue;
      const cik = stock.cik;
      await attempt('sec', `submissions ${stock.symbol}`, () => edgar.recentFilings({ symbol: stock.symbol, cik }, new Date(now - FILINGS_LOOKBACK_MS)), list => `${list.length} filings`, filings => {
        const at = stamp();
        const added = filings.filter(filing => store.putFiling(filing, at)).length;
        store.log('store', `filings ${stock.symbol}`, true, `${added} new of ${filings.length}`, at);
      });
    }
  }

  const snapshot = (stock: WatchedStock, now: Date) => store.putSnapshot(stock.symbol, now.toISOString(), SNAPSHOT_RULES, () => buildSnapshot(store, stock, now));
  function takeSnapshots() {
    const now = new Date(clock.now());
    store.batch(() => {
      for (const stock of stocks) snapshot(stock, now);
    });
  }

  // Each stock's snapshot is taken right after its own 5-minute read, since a bar counts as finished
  // only when asked for after it ended: a snapshot shared by the whole round would wait for the slowest
  // stock and could pass a bar boundary that an earlier stock's read did not. A read asked for in an
  // earlier 5-minute slot than the moment it ends is made once more, as the bar that ended in between
  // was still forming when asked for.
  async function fiveMinuteRound() {
    const slot = (ms: number) => Math.floor(ms / BAR_MS.FiveMinutes);
    for (const stock of stocks) {
      const id = store.instrumentId(stock.symbol);
      if (id !== null) {
        const asked = await readCandles(stock, id, 'FiveMinutes', true);
        if (asked !== null && slot(clock.now()) !== slot(Date.parse(asked))) await readCandles(stock, id, 'FiveMinutes', true);
      }
      snapshot(stock, new Date(clock.now()));
    }
  }

  const jobs: Record<Job, () => Promise<void> | void> = {
    sessions: refreshSessions,
    rates: async () => {
      const includeUnknown = clock.now() >= nextUnknown;
      if (includeUnknown) nextUnknown = clock.now() + INTERVALS.sessions;
      await pollRates(includeUnknown);
    },
    fiveMinute: fiveMinuteRound,
    daily: () => pollCandles('OneDay', false),
    news: pollNews,
    filings: pollFilings,
  };

  // The sessions round in flight, if any. On a fresh start it resolves the instrument ids, so the
  // other lanes wait for it only while no id is known.
  let sessionsRun: Promise<void> = Promise.resolve();

  // A job's next run is timed from the moment its round started, not from when its lane reached it, so
  // the trading loop's tick 30 s after a round that read quotes reads them again: on a fresh start the
  // quote lane first waits for the sessions round, and an earlier lane's synchronous start runs before a
  // later lane's check. Once a lane waited past a job's interval, that job runs again in the next round.
  async function runLane(lane: readonly Job[], ran: Job[], roundAt: number) {
    for (const job of lane) {
      if ((nextRun.get(job) ?? 0) - DUE_SLACK_MS > clock.now()) continue;
      nextRun.set(job, roundAt + INTERVALS[job]);
      const run = (async () => { await jobs[job](); })();
      if (job === 'sessions') sessionsRun = run.catch(() => {});
      try { await run; } catch (error) { store.log('poller', job, false, reason(error), stamp()); }
      ran.push(job);
    }
  }

  const running = new Map<readonly Job[], Promise<void>>();
  function startLanes(ran: Job[]): Promise<unknown> {
    const roundAt = clock.now();
    for (const lane of LANES) {
      if (running.has(lane)) continue;
      const run = lane === SESSION_LANE ? runLane(lane, ran, roundAt) : (async () => { if (resolved().length === 0) await sessionsRun; await runLane(lane, ran, roundAt); })();
      running.set(lane, run.finally(() => running.delete(lane)));
    }
    return Promise.all(running.values());
  }

  // Starts every due job whose lane is free and waits for every lane.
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
