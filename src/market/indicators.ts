import type { Candle } from '../broker/etoro.ts';
import type { Market } from '../watchlist.ts';

// Numbers worked out in code from eToro candles, because Jev reads numbers and dates poorly.
//
// Daily bars are dated by eToro at midnight UTC of their session, so a daily bar dated today is the
// session in progress and every earlier bar is complete. eToro's US 5-minute bars run almost round
// the clock (extended hours), while the open, the gap and volume mean the exchange's regular session,
// so intraday figures use only 5-minute bars inside each exchange's regular hours, in its own time
// zone. eToro's US daily volumes repeat across days and disagree with the 5-minute bars (read on
// 5 Dec 2026), so volume is measured from regular-session 5-minute bars, which the store keeps
// collecting; until it holds MIN_VOLUME_DAYS earlier sessions, the ratio is unknown, and the bucket for
// Jev stays unknown until it holds VOLUME_DAYS.

export const REGULAR_SESSION: Readonly<Record<Market, { zone: string; open: number; close: number }>> = Object.freeze({
  // Minutes after local midnight: Nasdaq and NYSE 09:30-16:00 New York, LSE 08:00-16:30 London.
  US: { zone: 'America/New_York', open: 9 * 60 + 30, close: 16 * 60 },
  UK: { zone: 'Europe/London', open: 8 * 60, close: 16 * 60 + 30 },
});
export const VOLUME_DAYS = 20;
export const MIN_VOLUME_DAYS = 3;

export interface Indicators {
  price: number | null;
  priorHigh: number | null;
  priorLow: number | null;
  priorClose: number | null;
  average20: number | null;
  average50: number | null;
  atr14: number | null;
  dayMovePct: number | null;
  dayMoveAtr: number | null;
  sessionToday: boolean;
  sessionOpen: number | null;
  sessionLow: number | null;
  sessionHigh: number | null;
  gapAtr: number | null;
  minutesSinceOpen: number | null;
  // Regular-session volume today so far, and the average of whole regular sessions over up to the
  // last 20 earlier sessions the store holds (volumeDays of them).
  volumeToday: number | null;
  averageVolume20: number | null;
  volumeDays: number;
  // Today's volume against what earlier sessions had traded by the same time of day.
  volumeRatio: number | null;
  completedDays: number;
}

export interface IndicatorInput {
  market: Market;
  daily: readonly Candle[];
  fiveMinute: readonly Candle[];
  // The newest quote: its last trade, or its bid-ask midpoint, and when it was quoted.
  quote: { price: number; at: string } | null;
  now: Date;
}

const day = (value: string) => new Date(value).toISOString().slice(0, 10);
const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const sum = (candles: readonly Candle[]) => candles.reduce((total, candle) => total + candle.volume!, 0);

const formatters = new Map<string, Intl.DateTimeFormat>();
// The local date and minute of the day of a moment in an exchange's time zone.
export function localTime(time: Date | string, zone: string): { date: string; minute: number } {
  let format = formatters.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    formatters.set(zone, format);
  }
  const parts = Object.fromEntries(format.formatToParts(typeof time === 'string' ? new Date(time) : time).map(part => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minute: Number(parts.hour) * 60 + Number(parts.minute) };
}

function lastMean(values: readonly (number | null)[], count: number): number | null {
  if (values.length < count) return null;
  const window = values.slice(-count);
  return window.every(value => typeof value === 'number' && Number.isFinite(value)) ? mean(window as number[]) : null;
}

// The true range of each complete bar after the first; the average of the last 14 is the ATR.
function trueRanges(daily: readonly Candle[]): number[] {
  const ranges: number[] = [];
  for (let i = 1; i < daily.length; i++) {
    const { high, low } = daily[i];
    const previous = daily[i - 1].close;
    ranges.push(Math.max(high - low, Math.abs(high - previous), Math.abs(low - previous)));
  }
  return ranges;
}

export function computeIndicators({ market, daily, fiveMinute, quote, now }: IndicatorInput): Indicators {
  const hours = REGULAR_SESSION[market];
  const local = localTime(now, hours.zone);
  const today = local.date;
  const sorted = [...daily].sort((a, b) => Date.parse(a.fromDate) - Date.parse(b.fromDate));
  const current = sorted.length > 0 && day(sorted[sorted.length - 1].fromDate) === today ? sorted[sorted.length - 1] : null;
  const complete = current ? sorted.slice(0, -1) : sorted;
  const prior = complete.length > 0 ? complete[complete.length - 1] : null;

  // Regular-session 5-minute bars, grouped by the exchange's local date, oldest first.
  const sessions = new Map<string, { minute: number; candle: Candle }[]>();
  for (const candle of [...fiveMinute].sort((a, b) => Date.parse(a.fromDate) - Date.parse(b.fromDate))) {
    const local = localTime(candle.fromDate, hours.zone);
    if (local.minute < hours.open || local.minute >= hours.close || local.date > today) continue;
    if (!sessions.has(local.date)) sessions.set(local.date, []);
    sessions.get(local.date)!.push({ minute: local.minute, candle });
  }
  const todayBars = sessions.get(today) ?? [];
  const intraday = todayBars.map(bar => bar.candle);

  // A quote counts only when it is no older than the newest bar: from the newest 5-minute bar's start,
  // or from today when only a daily bar is in progress. Only a quote inside today's regular session
  // can widen the session's low and high.
  const quoteTime = quote && quote.price > 0 && Number.isFinite(Date.parse(quote.at)) ? localTime(quote.at, hours.zone) : null;
  const newestBar = intraday.length > 0 ? intraday[intraday.length - 1] : null;
  const quoteCurrent = quoteTime !== null && (newestBar ? Date.parse(quote!.at) >= Date.parse(newestBar.fromDate) : current ? quoteTime.date === today : true);
  const price = quoteCurrent ? quote!.price : newestBar ? newestBar.close : current ? current.close : null;
  const quoteInSession = quoteCurrent && quoteTime!.date === today && quoteTime!.minute >= hours.open && quoteTime!.minute < hours.close;
  const average20 = lastMean(complete.map(candle => candle.close), 20);
  const average50 = lastMean(complete.map(candle => candle.close), 50);
  const atr14 = lastMean(trueRanges(complete), 14);
  const priorClose = prior ? prior.close : null;
  const dayMove = price !== null && priorClose !== null ? price - priorClose : null;

  const sessionOpen = intraday.length > 0 ? intraday[0].open : current ? current.open : null;
  const sessionToday = current !== null || intraday.length > 0;
  const sessionLows = intraday.length > 0 ? intraday.map(candle => candle.low) : current ? [current.low] : [];
  const sessionHighs = intraday.length > 0 ? intraday.map(candle => candle.high) : current ? [current.high] : [];
  const sessionLow = sessionToday ? Math.min(...sessionLows, ...(quoteInSession ? [price!] : [])) : null;
  const sessionHigh = sessionToday ? Math.max(...sessionHighs, ...(quoteInSession ? [price!] : [])) : null;
  const nowMinute = Math.min(local.minute, hours.close);
  const minutesSinceOpen = intraday.length > 0 ? Math.max(0, nowMinute - hours.open) : null;

  // Volume compares like with like: an earlier session counts only with every 5-minute slot of its
  // regular hours present, and today only its finished slots from the open on, with none missing.
  // The oldest day in a 1,000-bar read usually starts part-way through, and a missing or still
  // forming bar would understate one side.
  const continuous = (bars: readonly { minute: number; candle: Candle }[]) => bars.every((bar, i) => bar.minute === hours.open + 5 * i && bar.candle.volume !== null);
  const slots = (hours.close - hours.open) / 5;
  const earlier = [...sessions.entries()].filter(([date, bars]) => date < today && bars.length === slots && continuous(bars)).slice(-VOLUME_DAYS).map(([, bars]) => bars);
  const volumeDays = earlier.length;
  const enough = volumeDays >= MIN_VOLUME_DAYS;
  const volumeToday = intraday.length > 0 && intraday.every(candle => candle.volume !== null) ? sum(intraday) : null;
  const averageVolume20 = enough ? mean(earlier.map(bars => sum(bars.map(bar => bar.candle)))) : null;
  const finished = todayBars.filter(bar => bar.minute + 5 <= local.minute);
  const cutoff = finished.length > 0 && continuous(finished) ? finished[finished.length - 1].minute : null;
  const usualSoFar = enough && cutoff !== null ? mean(earlier.map(bars => sum(bars.filter(bar => bar.minute <= cutoff).map(bar => bar.candle)))) : null;
  const volumeRatio = usualSoFar !== null && usualSoFar > 0 ? sum(finished.map(bar => bar.candle)) / usualSoFar : null;

  return {
    price,
    priorHigh: prior ? prior.high : null,
    priorLow: prior ? prior.low : null,
    priorClose,
    average20,
    average50,
    atr14,
    dayMovePct: dayMove !== null && priorClose ? (dayMove / priorClose) * 100 : null,
    dayMoveAtr: dayMove !== null && atr14 ? dayMove / atr14 : null,
    sessionToday,
    sessionOpen,
    sessionLow,
    sessionHigh,
    gapAtr: sessionOpen !== null && priorClose !== null && atr14 ? (sessionOpen - priorClose) / atr14 : null,
    minutesSinceOpen,
    volumeToday,
    averageVolume20,
    volumeDays,
    volumeRatio,
    completedDays: complete.length,
  };
}
