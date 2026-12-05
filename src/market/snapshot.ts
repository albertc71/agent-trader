import { computeIndicators, VOLUME_DAYS } from './indicators.ts';
import type { Indicators } from './indicators.ts';
import { ageBucket, ageMinutes, bucketize } from './buckets.ts';
import type { Buckets, SessionState } from './buckets.ts';
import { sessionState } from './sessions.ts';
import type { MarketStore } from './store.ts';
import { hasNewsFeed } from '../watchlist.ts';
import type { WatchedStock } from '../watchlist.ts';

// What the trader knows about one stock at one moment, built only from what the store had read by
// then. Rebuilding it later for the same moment gives the same answer, which is what replay rests on.

export const NEWS_WINDOW_MS = 24 * 60 * 60_000;
export const FILINGS_WINDOW_MS = 7 * 24 * 60 * 60_000;
// The first read of 5-minute history: enough for 21 sessions of eToro's near round-the-clock US
// trading (about 280 bars a day). Gaps can leave fewer than 20 whole sessions in it, so the read
// doubles until 20 whole earlier sessions are found or the history runs out.
export const FIVE_MINUTE_HISTORY = 6000;
// eToro's clock and this computer's can differ by seconds; a quote stamped later than this after it
// was read has a broken time and is not used.
export const QUOTE_CLOCK_SLACK_MS = 60_000;
export const UK_NEWS_NOTE = 'no licensed news feed; chart and plan only';

export interface TaggedItem {
  headline: string;
  publisher: string | null;
  url: string | null;
  ageMinutes: number;
  age: string;
}

export interface Snapshot {
  symbol: string;
  market: WatchedStock['market'];
  at: string;
  instrumentId: number | null;
  session: SessionState;
  indicators: Indicators | null;
  buckets: Buckets | null;
  news: TaggedItem[] | string;
  filings: TaggedItem[] | string;
}

export function buildSnapshot(store: MarketStore, stock: WatchedStock, now: Date): Snapshot {
  const at = now.toISOString();
  const instrumentId = store.instrumentId(stock.symbol, at);
  const tag = (headline: string, publisher: string | null, url: string | null, time: string): TaggedItem => {
    const minutes = ageMinutes(time, now);
    return { headline, publisher, url, ageMinutes: minutes, age: ageBucket(minutes) };
  };
  const news = hasNewsFeed(stock)
    ? store.news(stock.symbol, at, NEWS_WINDOW_MS).map(item => tag(item.headline, item.publisher, item.url, item.publishedAt))
    : UK_NEWS_NOTE;
  const filings = hasNewsFeed(stock)
    ? store.filings(stock.symbol, at, FILINGS_WINDOW_MS).map(item => tag(`${item.form}${item.description ? `: ${item.description}` : ''}`, 'SEC EDGAR', item.url, item.acceptedAt ?? item.filedOn))
    : UK_NEWS_NOTE;
  if (instrumentId === null) return { symbol: stock.symbol, market: stock.market, at, instrumentId, session: 'unknown', indicators: null, buckets: null, news, filings };

  const rate = store.latestRate(instrumentId, at);
  // A quote stands for the moment it was quoted, but never later than the moment it was read.
  const fetched = rate ? Date.parse(rate.fetchedAt) : NaN;
  const quoted = rate && rate.date !== null ? Date.parse(rate.date) : fetched;
  const quoteTime = Number.isFinite(quoted) && quoted <= fetched + QUOTE_CLOCK_SLACK_MS ? Math.min(quoted, fetched) : NaN;
  const price = rate && Number.isFinite(quoteTime) ? (rate.lastExecution !== null && rate.lastExecution > 0 ? rate.lastExecution : (rate.ask + rate.bid) / 2) : null;
  const quote = price !== null ? { price, at: new Date(quoteTime).toISOString() } : null;
  const session = sessionState(store, instrumentId, at);
  const daily = store.candles(instrumentId, 'OneDay', at, 300);
  let limit = FIVE_MINUTE_HISTORY;
  let indicators;
  for (;;) {
    const fiveMinute = store.candles(instrumentId, 'FiveMinutes', at, limit);
    indicators = computeIndicators({ market: stock.market, daily, fiveMinute, quote, now });
    if (indicators.volumeDays >= VOLUME_DAYS || fiveMinute.length < limit) break;
    limit *= 2;
  }
  const buckets = bucketize({ indicators, session, quoteAgeMs: Number.isFinite(quoteTime) ? Math.max(0, now.getTime() - quoteTime) : null });
  return { symbol: stock.symbol, market: stock.market, at, instrumentId, session, indicators, buckets, news, filings };
}
