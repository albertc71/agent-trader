import { computeIndicators } from './indicators.ts';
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
// Enough 5-minute bars for 21 sessions of eToro's near round-the-clock US trading (about 280 a day).
export const FIVE_MINUTE_HISTORY = 6000;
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
  const price = rate ? (rate.lastExecution !== null && rate.lastExecution > 0 ? rate.lastExecution : (rate.ask + rate.bid) / 2) : null;
  const quote = rate && price !== null ? { price, at: rate.date ?? rate.fetchedAt } : null;
  const quoteTime = rate ? Date.parse(rate.date ?? rate.fetchedAt) : NaN;
  const session = sessionState(store, instrumentId, at);
  const indicators = computeIndicators({
    market: stock.market,
    daily: store.candles(instrumentId, 'OneDay', at, 300),
    fiveMinute: store.candles(instrumentId, 'FiveMinutes', at, FIVE_MINUTE_HISTORY),
    quote,
    now,
  });
  const buckets = bucketize({ indicators, session, quoteAgeMs: Number.isFinite(quoteTime) ? Math.max(0, now.getTime() - quoteTime) : null });
  return { symbol: stock.symbol, market: stock.market, at, instrumentId, session, indicators, buckets, news, filings };
}
