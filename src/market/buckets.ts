import { VOLUME_DAYS } from './indicators.ts';
import type { Indicators } from './indicators.ts';

// Named buckets Jev can read in place of numbers. Distances are measured in ATRs, so one threshold
// suits a calm stock and a volatile one alike. Each bucket names exactly one label for any input,
// and an input too thin to judge names the bucket's unknown label instead of a guess.

export const NEAR_LEVEL_ATR = 0.25;
export const NEAR_AVERAGE_ATR = 0.5;
export const FAR_AVERAGE_ATR = 2;
export const FLAT_MOVE_ATR = 0.25;
export const SHARP_MOVE_ATR = 1;
export const GAP_ATR = 0.5;
export const GAP_SETTLE_MINUTES = 30;
export const VOLUME_STEPS = [0.5, 0.8, 1.25, 2] as const;
export const CALM_ATR_PCT = 1.5;
export const VOLATILE_ATR_PCT = 3;
export const FRESH_QUOTE_MS = 60_000;

export type SessionState = 'open' | 'closed' | 'unknown';

export interface BucketInput {
  indicators: Indicators;
  session: SessionState;
  quoteAgeMs: number | null;
}

export interface Buckets {
  session: string;
  quote: string;
  priorHigh: string;
  priorLow: string;
  average20: string;
  average50: string;
  trend: string;
  dayMove: string;
  gap: string;
  volume: string;
  volatility: string;
}

const known = (...values: (number | null)[]) => values.every(value => typeof value === 'number' && Number.isFinite(value));

function versusAverage(name: string, price: number | null, average: number | null, atr: number | null): string {
  if (!known(price, average, atr) || atr! <= 0) return `${name} unknown`;
  const distance = (price! - average!) / atr!;
  if (Math.abs(distance) <= NEAR_AVERAGE_ATR) return `near ${name}`;
  if (distance > FAR_AVERAGE_ATR) return `far above ${name}`;
  if (distance > 0) return `above ${name}`;
  if (distance < -FAR_AVERAGE_ATR) return `far below ${name}`;
  return `below ${name}`;
}

function gapBucket(i: Indicators): string {
  if (!i.sessionToday) return 'no session today';
  if (!known(i.gapAtr)) return 'gap unknown';
  if (Math.abs(i.gapAtr!) <= GAP_ATR) return 'no gap';
  const up = i.gapAtr! > 0;
  if (i.minutesSinceOpen === null || i.minutesSinceOpen < GAP_SETTLE_MINUTES) return up ? 'gap up, first 30 minutes' : 'gap down, first 30 minutes';
  // A gap holds while the session has not traded back through the prior close. A trade back through
  // it shows the gap filled even with bars missing; that it held needs every bar since the open.
  const held = up ? known(i.sessionLow, i.priorClose) && i.sessionLow! > i.priorClose! : known(i.sessionHigh, i.priorClose) && i.sessionHigh! < i.priorClose!;
  const direction = up ? 'gap up' : 'gap down';
  return !held ? `${direction} filled` : i.sessionComplete ? `${direction} holding after 30 minutes` : `${direction}, fill unknown`;
}

export function bucketize({ indicators: i, session, quoteAgeMs }: BucketInput): Buckets {
  const atrOk = known(i.atr14) && i.atr14! > 0;
  const move = i.dayMoveAtr;
  // Jev gets a volume label only against a full 20-session baseline; a shorter one stays in the
  // indicators for reading by hand.
  const ratio = i.volumeDays >= VOLUME_DAYS ? i.volumeRatio : null;
  const atrPct = known(i.atr14, i.price) && i.price! > 0 ? (i.atr14! / i.price!) * 100 : null;
  return {
    session: session === 'closed' ? 'market closed' : session === 'unknown' ? 'market hours unknown'
      : i.minutesSinceOpen !== null && i.minutesSinceOpen < GAP_SETTLE_MINUTES ? 'market open, first 30 minutes' : 'market open',
    quote: quoteAgeMs === null ? 'no quote' : quoteAgeMs <= FRESH_QUOTE_MS ? 'quote fresh' : 'quote stale',
    priorHigh: !known(i.price, i.priorHigh) ? 'prior-day high unknown'
      : i.price! > i.priorHigh! ? 'above prior-day high'
      : atrOk && i.price! >= i.priorHigh! - NEAR_LEVEL_ATR * i.atr14! ? 'just below prior-day high' : 'below prior-day high',
    priorLow: !known(i.price, i.priorLow) ? 'prior-day low unknown'
      : i.price! < i.priorLow! ? 'below prior-day low'
      : atrOk && i.price! <= i.priorLow! + NEAR_LEVEL_ATR * i.atr14! ? 'just above prior-day low' : 'above prior-day low',
    average20: versusAverage('20-day average', i.price, i.average20, i.atr14),
    average50: versusAverage('50-day average', i.price, i.average50, i.atr14),
    trend: !known(i.average20, i.average50) ? 'trend unknown'
      : i.average20! > i.average50! ? '20-day average above 50-day average' : '20-day average at or below 50-day average',
    dayMove: !known(move) ? 'day move unknown'
      : Math.abs(move!) < FLAT_MOVE_ATR ? 'flat on the day'
      : move! > SHARP_MOVE_ATR ? 'up sharply on the day' : move! > 0 ? 'up on the day'
      : move! < -SHARP_MOVE_ATR ? 'down sharply on the day' : 'down on the day',
    gap: gapBucket(i),
    volume: !known(ratio) ? 'volume unknown'
      : ratio! < VOLUME_STEPS[0] ? 'volume well below usual' : ratio! < VOLUME_STEPS[1] ? 'volume below usual'
      : ratio! <= VOLUME_STEPS[2] ? 'volume about usual' : ratio! <= VOLUME_STEPS[3] ? 'volume above usual' : 'volume far above usual',
    volatility: atrPct === null ? 'volatility unknown' : atrPct < CALM_ATR_PCT ? 'calm stock' : atrPct <= VOLATILE_ATR_PCT ? 'normal volatility' : 'volatile stock',
  };
}

// News age is tagged in code as whole minutes, and as a bucket, because Jev reads dates poorly.
export function ageMinutes(publishedAt: string, now: Date): number {
  return Math.max(0, Math.floor((now.getTime() - Date.parse(publishedAt)) / 60_000));
}

export function ageBucket(minutes: number): string {
  if (minutes < 15) return 'breaking, under 15 minutes old';
  if (minutes < 60) return 'under an hour old';
  if (minutes < 240) return 'a few hours old';
  if (minutes < 1440) return 'earlier today or overnight';
  return 'more than a day old';
}
