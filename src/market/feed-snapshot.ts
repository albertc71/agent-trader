import { ageBucket, ageMinutes, bucketize } from './buckets.ts';
import { feedSession, FEED_PRICE_MAX_AGE_MS } from './feed-session.ts';
import { tradingHours } from './calendar.ts';
import { computeIndicators, localTime } from './indicators.ts';
import { DECISION_WINDOW_MS } from '../schedule/config.ts';
import type { MarketStore, StoredCandle } from './store.ts';
import { FILINGS_WINDOW_MS } from './snapshot.ts';
import type { openTiingoStore } from './tiingo-store.ts';

const BAR_MS = 5 * 60_000;
const NEWS_MAX_AGE_MS = 10 * 60_000;

type TiingoStore = ReturnType<typeof openTiingoStore>;
const snapshots = new WeakSet<object>();

function freezeTree(value: unknown): void {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) freezeTree(child);
  Object.freeze(value);
}

export function isFeedSnapshot(value: unknown): value is ReturnType<typeof buildFeedSnapshot> {
  return !!value && typeof value === 'object' && snapshots.has(value);
}

function hasDailyHistory(bars: readonly StoredCandle[], now: Date): boolean {
  const dates = new Set(bars.map(bar => bar.fromDate.slice(0, 10)));
  let day = Date.parse(`${localTime(now, 'America/New_York').date}T00:00:00Z`) - 86_400_000;
  for (let sessions = 0; sessions < 300; day -= 86_400_000) {
    const date = new Date(day).toISOString().slice(0, 10);
    if (!tradingHours('US', date)) continue;
    if (!dates.has(date)) return false;
    sessions++;
  }
  return true;
}

function hasIntradayHistory(bars: readonly StoredCandle[], now: Date): boolean {
  const slots = new Map<string, Set<number>>();
  for (const bar of bars) {
    const local = localTime(bar.fromDate, 'America/New_York');
    const day = slots.get(local.date) ?? new Set<number>();
    day.add(local.minute);
    slots.set(local.date, day);
  }
  let day = Date.parse(`${localTime(now, 'America/New_York').date}T00:00:00Z`) - 86_400_000;
  for (let sessions = 0; sessions < 20; day -= 86_400_000) {
    const date = new Date(day).toISOString().slice(0, 10);
    const hours = tradingHours('US', date);
    if (!hours) continue;
    const minutes = slots.get(date);
    for (let minute = hours.open; minute < hours.close; minute += 5) if (!minutes?.has(minute)) return false;
    sessions++;
  }
  return true;
}

export function buildFeedSnapshot(store: TiingoStore, symbol: string, now: Date, barEnd: Date, fixedBar = false, publicStore?: MarketStore) {
  const nowMs = now.getTime(), endMs = barEnd.getTime();
  if (!Number.isFinite(nowMs) || !Number.isFinite(endMs) || endMs > nowMs) throw new TypeError('Invalid snapshot time');
  const asOf = now.toISOString();
  const quote = store.priceAt(symbol, asOf);
  const session = feedSession(symbol, now, quote);
  const quoteAge = quote ? nowMs - Date.parse(quote.at) : null;
  const freshQuote = quote && quoteAge !== null && quoteAge >= 0 && quoteAge < FEED_PRICE_MAX_AGE_MS ? quote : null;
  const daily = store.snapshotBars(symbol, 'daily', asOf);
  const fiveMinute = store.snapshotBars(symbol, '5min', asOf)
    .filter(bar => Date.parse(bar.fromDate) + BAR_MS <= endMs && Date.parse(bar.askedAt) >= Date.parse(bar.fromDate) + BAR_MS);
  const decisionBar = fiveMinute.find(bar => Date.parse(bar.fromDate) + BAR_MS === endMs);
  const indicators = computeIndicators({ market: 'US', daily, fiveMinute, quote: !fixedBar && freshQuote ? { price: freshQuote.price, at: freshQuote.at, traded: true } : null, now: fixedBar ? barEnd : now });
  const freshRead = (dataset: 'daily-bars' | 'five-minute-bars' | 'latest-price', maxAge: number) => {
    const read = store.latestDatasetRead(symbol, dataset, asOf);
    const age = read ? nowMs - Date.parse(read) : NaN;
    return Number.isFinite(age) && age >= 0 && age < maxAge;
  };
  const newsRead = store.latestNewsRead(symbol, asOf);
  const newsAge = newsRead ? nowMs - Date.parse(newsRead) : NaN;
  const freshNews = Number.isFinite(newsAge) && newsAge >= 0 && newsAge < NEWS_MAX_AGE_MS;
  const news = freshNews ? store.newsAt(symbol, asOf) : null;
  const decisionReadAge = decisionBar ? nowMs - Date.parse(decisionBar.askedAt) : NaN;
  const historyReady = freshQuote !== null && freshNews &&
    freshRead('daily-bars', 24 * 60 * 60_000) && freshRead('five-minute-bars', NEWS_MAX_AGE_MS) &&
    freshRead('latest-price', FEED_PRICE_MAX_AGE_MS) && hasDailyHistory(daily, barEnd) && hasIntradayHistory(fiveMinute, barEnd) &&
    indicators.priorClose !== null && indicators.volumeDays >= 20;
  const local = localTime(now, 'America/New_York');
  const hours = tradingHours('US', local.date);
  const planningReady = !!hours && (session === 'open' || local.minute < hours.open) && historyReady;
  const ready = session === 'open' && historyReady && decisionBar !== undefined &&
    Number.isFinite(decisionReadAge) && decisionReadAge >= 0 && decisionReadAge < DECISION_WINDOW_MS && indicators.sessionComplete;
  const filings = publicStore?.filings(symbol, asOf, FILINGS_WINDOW_MS).map(item => {
    const minutes = ageMinutes(item.acceptedAt ?? item.filedOn, now);
    return { headline: `${symbol} SEC ${item.form}${item.description ? `: ${item.description}` : ''}`, publisher: 'SEC EDGAR', url: item.url, ageMinutes: minutes, age: ageBucket(minutes), accession: item.accession, cik: item.cik, acceptedAt: item.acceptedAt, filedOn: item.filedOn, observedAt: item.firstSeenAt, description: item.description };
  }) ?? [];
  const snapshot = {
    symbol, market: 'US' as const, at: asOf, pricedAt: barEnd.toISOString(),
    source: 'tiingo' as const, session, indicators,
    buckets: bucketize({ indicators, session, quoteAgeMs: quoteAge }),
    news, filings, ready, planningReady,
  };
  freezeTree(snapshot);
  snapshots.add(snapshot);
  return snapshot;
}

export function eligiblePublicFilings(snapshot: ReturnType<typeof buildFeedSnapshot>, expectedCik: number | null | undefined) {
  if (!Number.isSafeInteger(expectedCik)) return [];
  const now = Date.parse(snapshot.at);
  return snapshot.filings.filter(item => item.cik === expectedCik && Number.isFinite(Date.parse(item.acceptedAt ?? `${item.filedOn}T00:00:00.000Z`)) && Date.parse(item.acceptedAt ?? `${item.filedOn}T00:00:00.000Z`) <= now)
    .map(item => ({ id: `sec:${item.accession}`, headline: item.headline, description: item.description, publishedAt: item.acceptedAt ?? `${item.filedOn}T00:00:00.000Z`, observedAt: item.observedAt, accession: item.accession }));
}
