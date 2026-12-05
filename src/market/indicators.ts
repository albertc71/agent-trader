import type { Candle } from '../broker/etoro.ts';

// Numbers worked out in code from eToro candles, because Jev reads numbers and dates poorly. Daily
// bars are dated by eToro at midnight UTC of their session, and a US or London session falls within
// one UTC day, so a daily bar dated today is the session in progress and every earlier bar is complete.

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
  volumeToday: number | null;
  averageVolume20: number | null;
  // Today's volume against the share of a usual day's volume traded by the same point in the session.
  volumeRatio: number | null;
  completedDays: number;
}

export interface IndicatorInput {
  daily: readonly Candle[];
  fiveMinute: readonly Candle[];
  price: number | null;
  now: Date;
}

const day = (value: string) => new Date(value).toISOString().slice(0, 10);
const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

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

// The share of a whole day's volume that usually trades in the first `bars` five-minute bars,
// averaged over up to 20 earlier days of five-minute history.
function usualShare(fiveMinute: readonly Candle[], today: string, bars: number): number | null {
  const byDay = new Map<string, Candle[]>();
  for (const candle of fiveMinute) {
    const date = day(candle.fromDate);
    if (date === today) continue;
    if (!byDay.has(date)) byDay.set(date, []);
    byDay.get(date)!.push(candle);
  }
  const shares: number[] = [];
  for (const candles of [...byDay.values()].slice(-20)) {
    if (candles.some(candle => candle.volume === null)) continue;
    const total = candles.reduce((sum, candle) => sum + candle.volume!, 0);
    if (total <= 0) continue;
    shares.push(candles.slice(0, bars).reduce((sum, candle) => sum + candle.volume!, 0) / total);
  }
  return shares.length > 0 ? mean(shares) : null;
}

export function computeIndicators({ daily, fiveMinute, price: quoted, now }: IndicatorInput): Indicators {
  const today = now.toISOString().slice(0, 10);
  const sorted = [...daily].sort((a, b) => Date.parse(a.fromDate) - Date.parse(b.fromDate));
  const current = sorted.length > 0 && day(sorted[sorted.length - 1].fromDate) === today ? sorted[sorted.length - 1] : null;
  const complete = current ? sorted.slice(0, -1) : sorted;
  const prior = complete.length > 0 ? complete[complete.length - 1] : null;
  const intraday = [...fiveMinute].sort((a, b) => Date.parse(a.fromDate) - Date.parse(b.fromDate)).filter(candle => day(candle.fromDate) === today);

  const price = quoted ?? (intraday.length > 0 ? intraday[intraday.length - 1].close : current ? current.close : null);
  const average20 = lastMean(complete.map(candle => candle.close), 20);
  const average50 = lastMean(complete.map(candle => candle.close), 50);
  const atr14 = lastMean(trueRanges(complete), 14);
  const priorClose = prior ? prior.close : null;
  const dayMove = price !== null && priorClose !== null ? price - priorClose : null;

  const sessionOpen = intraday.length > 0 ? intraday[0].open : current ? current.open : null;
  const sessionToday = current !== null || intraday.length > 0;
  const sessionLows = intraday.length > 0 ? intraday.map(candle => candle.low) : current ? [current.low] : [];
  const sessionHighs = intraday.length > 0 ? intraday.map(candle => candle.high) : current ? [current.high] : [];
  const sessionLow = sessionToday ? Math.min(...sessionLows, ...(price !== null ? [price] : [])) : null;
  const sessionHigh = sessionToday ? Math.max(...sessionHighs, ...(price !== null ? [price] : [])) : null;
  const minutesSinceOpen = intraday.length > 0 ? Math.max(0, Math.floor((now.getTime() - Date.parse(intraday[0].fromDate)) / 60_000)) : null;

  const intradayVolume = intraday.length > 0 && intraday.every(candle => candle.volume !== null) ? intraday.reduce((sum, candle) => sum + candle.volume!, 0) : null;
  const volumeToday = intradayVolume ?? (current ? current.volume : null);
  const averageVolume20 = lastMean(complete.map(candle => candle.volume), 20);
  const share = intraday.length > 0 ? usualShare(fiveMinute, today, intraday.length) : null;
  const volumeRatio = volumeToday !== null && averageVolume20 !== null && averageVolume20 > 0 && share !== null && share > 0
    ? volumeToday / (averageVolume20 * share) : null;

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
    volumeRatio,
    completedDays: complete.length,
  };
}
