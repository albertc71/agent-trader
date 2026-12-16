import { computeIndicators, localTime, VOLUME_DAYS } from './indicators.ts';
import type { Indicators } from './indicators.ts';
import { ageBucket, ageMinutes, bucketize } from './buckets.ts';
import type { Buckets, SessionState } from './buckets.ts';
import { inRegularHours, sessionState } from './sessions.ts';
import { REGULAR_SESSION, tradingHours } from './calendar.ts';
import { isDeepStrictEqual } from 'node:util';
import { isCodeOnlyMarketStore, observe } from './store.ts';
import type { MarketStore, SavedSnapshot, StoredCandle } from './store.ts';
import { hasNewsFeed } from '../watchlist.ts';
import type { WatchedStock } from '../watchlist.ts';

// What the trader knows about one stock at one moment, built only from what the store had read by
// then. Rebuilding it later for the same moment gives the same answer, which is what replay rests on.

export const NEWS_WINDOW_MS = 24 * 60 * 60_000;
export const FILINGS_WINDOW_MS = 7 * 24 * 60 * 60_000;
// The first read of 5-minute history: enough for 21 sessions of eToro's near round-the-clock US
// trading (about 280 bars a day). Gaps can leave fewer than 20 whole sessions in it, so older pages,
// each twice the size of the history read so far, are added until 20 whole earlier sessions are
// found or the history runs out.
export const FIVE_MINUTE_HISTORY = 6000;
// Quotes observed over this window before the snapshot can widen today's session low and high.
const SESSION_QUOTES_MS = 24 * 60 * 60_000;
const BAR_MS = 5 * 60_000;
export const UK_NEWS_NOTE = 'no licensed news feed; chart and plan only';
// The version of the rules that turn stored rows into a snapshot, saved with each snapshot. Raise it
// when a change makes the same rows give a different snapshot, so replay tells a snapshot built under
// earlier rules apart from one that no longer rebuilds the same.
// 2: a bar's finished version is preferred over a forming one saved after it.
// 3: a daily history whose newest finished bar is more than 6 days old gives no prior-day values.
// 4: the ATR is Wilder's (TA-Lib's), smoothed over the whole daily history, not the mean of the last
//    14 true ranges; every bucket measured in ATRs moves with it.
// 5: the session is open only inside the exchange's regular weekday hours, decided there by eToro's
//    isCurrentlyTradable instead of isOpen and isExchangeOpen.
// 6: a US session is closed on New York's holidays and from 13:00 New York on its early closes.
// 7: intraday figures and volume history use each day's own hours: a US session's bars end at 13:00
//    New York on its early closes, and no 5-minute bar counts on a day the exchange does not open.
// 8: a London session is closed on London's holidays and from 12:30 London on its half days, and its
//    intraday figures and volume history use those hours; a stock with no instrument id yet reads
//    closed outside its exchange's hours instead of unknown.
// 9: a US daily bar dated a weekend or an NYSE holiday is left out: it is not today's session in
//    progress, the prior day or a day of the 20- and 50-day averages and the ATR, and the 300 daily
//    bars a US snapshot reads are 300 sessions.
// 10: a London daily bar dated a weekend or an LSE holiday is left out the same way, and the calendar
//    knows the closures since 2022 that no recurring rule gives, such as NYSE's on 9 Jan 2025.
// 11: a day before today whose newest daily read was asked for before its full day ended gives no prior
//    day, averages or ATR, and neither does any day before it.
// 12: a daily bar dated after the pricing day on the exchange's clock takes no place in the history.
export const SNAPSHOT_RULES = 12;
// The daily bars a snapshot reads: the sessions of the stock's exchange.
const DAILY_HISTORY = 300;
const DAY_MS = 24 * 60 * 60_000;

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
  // Set on a decision snapshot priced at a finished 5-minute bar's close: the moment that bar ended.
  pricedAt?: string;
}

// Rebuilds a saved snapshot from the rows it saw.
export function replaySnapshot(store: MarketStore, stock: WatchedStock, saved: { at: string; through: number }): Snapshot {
  return store.readThrough(saved.through, () => buildSnapshot(store, stock, new Date(saved.at)));
}

// What replaying a saved snapshot shows. One built under earlier rules is kept as saved and not
// compared: today's rules giving another answer from the same rows is no failure of replay.
export type ReplayOutcome = 'same' | 'differs' | 'earlier rules';

export function replayOutcome(store: MarketStore, stock: WatchedStock, saved: SavedSnapshot): ReplayOutcome {
  if (saved.rules !== SNAPSHOT_RULES) return 'earlier rules';
  return isDeepStrictEqual(JSON.parse(JSON.stringify(replaySnapshot(store, stock, saved))), saved.data) ? 'same' : 'differs';
}

// The newest DAILY_HISTORY daily bars read by at that are dated sessions of the stock's exchange. eToro can
// serve a daily bar dated a day the exchange did not open, a weekend or a holiday (its Demo daily bars read
// on 5 Dec 2026 held an AAPL bar dated Thanksgiving, 26 Nov 2026). The history leaves such a bar out, so it
// is not taken as today's session in progress, the prior day or a day of the averages and the ATR, and
// reads an older session in its place. The lab uses the same exchange calendar. A short page means the
// history has run out; each page reads only bars older than the last.
function dailyHistory(store: MarketStore, instrumentId: number, market: WatchedStock['market'], at: string, today: string): StoredCandle[] {
  // The UTC date labels the session. Bound those labels before paging, not the read time: a bar dated
  // tomorrow can already be stored on a New York evening and must not displace an older session.
  const tomorrow = new Date(Date.parse(today) + DAY_MS).toISOString();
  let page = store.candles(instrumentId, 'OneDay', at, DAILY_HISTORY, tomorrow);
  const opened = (bar: StoredCandle) => tradingHours(market, bar.fromDate.slice(0, 10)) !== null;
  let asked = DAILY_HISTORY;
  let sessions = page.filter(opened);
  while (sessions.length < DAILY_HISTORY && page.length === asked) {
    asked = DAILY_HISTORY - sessions.length;
    page = store.candles(instrumentId, 'OneDay', at, asked, page[0].fromDate);
    sessions = [...page.filter(opened), ...sessions];
  }
  return sessions;
}

// A daily bar is a finished day only when the request that read its newest version was sent once a whole
// day from its actual start had passed, as the store and the lab count it. A day before today read only
// while it was forming, as when the poller stopped at Friday noon and Monday's snapshot is built before
// the next daily read, holds a partial close and range. It is kept out of the prior day, the averages
// and the ATR, and so are the days before it, so no older session stands in for it: those values come
// only from the finished days after it, and with none, as on that Monday, they are unknown until a read
// finds it finished. A request time that cannot be read counts as forming. Today's bar, the session in
// progress, is kept whenever it was read.
function finishedHistory(daily: StoredCandle[], today: string): StoredCandle[] {
  const forming = daily.filter(bar => bar.fromDate.slice(0, 10) < today && !(Date.parse(bar.askedAt) >= Date.parse(bar.fromDate) + DAY_MS));
  if (forming.length === 0) return daily;
  const newest = Math.max(...forming.map(bar => Date.parse(bar.fromDate)));
  return daily.filter(bar => Date.parse(bar.fromDate) > newest);
}

const codeOnlySnapshots = new WeakSet<object>();
interface CodeOnlySignature { symbol: string; at: string; instrumentId: number | null; }
const codeOnlySignatures: CodeOnlySignature[] = [];

function recordCodeOnlySnapshot(snapshot: Snapshot): void {
  codeOnlySnapshots.add(snapshot);
  if (!codeOnlySignatures.some(s => s.symbol === snapshot.symbol && s.at === snapshot.at && s.instrumentId === snapshot.instrumentId)) {
    if (codeOnlySignatures.length >= 2048) codeOnlySignatures.shift();
    codeOnlySignatures.push({ symbol: snapshot.symbol, at: snapshot.at, instrumentId: snapshot.instrumentId });
  }
}

export const isCodeOnlySnapshot = (snapshot: unknown): boolean => {
  if (typeof snapshot !== 'object' || snapshot === null) return false;
  if (codeOnlySnapshots.has(snapshot)) return true;
  const rec = snapshot as Record<string, unknown>;
  if (typeof rec.symbol !== 'string' || typeof rec.at !== 'string' || !('indicators' in rec) || !('buckets' in rec)) return false;
  return codeOnlySignatures.some(s => s.symbol === rec.symbol && s.at === rec.at && s.instrumentId === rec.instrumentId);
};

export const containsSerializedCodeOnlySnapshot = (text: string): boolean => {
  if (codeOnlySignatures.length === 0 || !text.includes('"indicators"') || !text.includes('"buckets"')) return false;
  return codeOnlySignatures.some(s =>
    text.includes(s.at) &&
    text.includes(`"${s.symbol}"`) &&
    text.includes('"instrumentId"') &&
    text.includes(String(s.instrumentId)));
};

// With barEnd, the snapshot is a decision snapshot: its price and indicators stand at the close of
// the 5-minute bar that ended then, from the rows read by now. Bars after it, quotes and the trades
// seen after it are left out, so a scheduled decision reads the closed bar, never a tick inside the
// next one. The session, news and filings are as at now.
export function buildSnapshot(store: MarketStore, stock: WatchedStock, now: Date, barEnd?: Date): Snapshot {
  const at = now.toISOString();
  const pricedAt = barEnd ?? now;
  const closedBy = (bars: StoredCandle[]) => barEnd ? bars.filter(bar => Date.parse(bar.fromDate) + BAR_MS <= barEnd.getTime()) : bars;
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
  // Without an instrument id no open flag can be read, but the exchange's hours still say when it is shut.
  if (instrumentId === null) {
    const session = inRegularHours(stock.market, at) ? 'unknown' : 'closed';
    const snapshot: Snapshot = { symbol: stock.symbol, market: stock.market, at, instrumentId, session, indicators: null, buckets: null, news, filings };
    if (isCodeOnlyMarketStore(store)) recordCodeOnlySnapshot(snapshot);
    return snapshot;
  }

  const rate = store.latestRate(instrumentId, at);
  const quote = rate && !barEnd ? observe(rate) : null;
  const observations = store.observations(instrumentId, at, SESSION_QUOTES_MS).filter(seen => !barEnd || Date.parse(seen.at) < barEnd.getTime());
  const session = sessionState(store, stock.market, instrumentId, at);
  const today = localTime(pricedAt, REGULAR_SESSION[stock.market].zone).date;
  const daily = finishedHistory(dailyHistory(store, instrumentId, stock.market, at, today), today);
  let asked = FIVE_MINUTE_HISTORY;
  let fiveMinute = store.candles(instrumentId, 'FiveMinutes', at, asked);
  let got = fiveMinute.length;
  let indicators = computeIndicators({ market: stock.market, daily, fiveMinute: closedBy(fiveMinute), quote, observations, now: pricedAt });
  // A short page means the history has run out. Each page reads only older bars, so no bar is read twice.
  while (indicators.volumeDays < VOLUME_DAYS && got === asked) {
    asked = fiveMinute.length;
    const older = store.candles(instrumentId, 'FiveMinutes', at, asked, fiveMinute[0].fromDate);
    got = older.length;
    fiveMinute = [...older, ...fiveMinute];
    indicators = computeIndicators({ market: stock.market, daily, fiveMinute: closedBy(fiveMinute), quote, observations, now: pricedAt });
  }
  const quoteMs = quote ? Date.parse(quote.at) : NaN;
  // A decision snapshot's price is as old as the read that saw its bar finished, not the bar's end:
  // reads run at their own phase, so a closed bar first read minutes after it ended is still news.
  const decisionBar = barEnd ? fiveMinute.find(bar => Date.parse(bar.fromDate) + BAR_MS === barEnd.getTime()) : undefined;
  const priceMs = barEnd ? (decisionBar ? Date.parse(decisionBar.askedAt) : NaN) : quoteMs;
  const buckets = bucketize({ indicators, session, quoteAgeMs: Number.isFinite(priceMs) ? Math.max(0, now.getTime() - priceMs) : null });
  const snapshot: Snapshot = { symbol: stock.symbol, market: stock.market, at, instrumentId, session, indicators, buckets, news, filings, ...(barEnd ? { pricedAt: barEnd.toISOString() } : {}) };
  if (isCodeOnlyMarketStore(store)) recordCodeOnlySnapshot(snapshot);
  return snapshot;
}
