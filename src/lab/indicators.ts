// Indicator formulas shared by the lab and the live market snapshot, so a strategy is tested with the
// formulas it trades on; a value seeded from a history that starts on another day can still differ.
// Each follows TA-Lib's definition and seeding (Wilder, New Concepts in Technical Trading Systems, 1978,
// for ATR, RSI and ADX), as TauricResearch/TradingAgents' Apache-2.0 src/compute/indicators.ts also
// does, so a value here equals TA-Lib's for the same bars.
// The one departure: TA-Lib gives an RSI of 0 when price never moved; here it is unknown (null),
// since 0 would read as deeply oversold.
//
// Every series is indexed like its input, null where the indicator has too few bars to be known.

export interface RangeBar {
  high: number;
  low: number;
  close: number;
}

export type Series = (number | null)[];

// TA-Lib treats a smoothed range or DI sum within 1e-8 of zero as zero (TA_IS_ZERO).
const isZero = (value: number) => value > -1e-8 && value < 1e-8;

function nulls(length: number): Series {
  return new Array<number | null>(length).fill(null);
}

function checkPeriod(period: number): void {
  if (!Number.isSafeInteger(period) || period < 1) throw new RangeError(`Invalid indicator period ${period}`);
}

// The simple mean of the last `period` values at each index.
export function sma(values: readonly number[], period: number): Series {
  checkPeriod(period);
  const out = nulls(values.length);
  let total = 0;
  for (let i = 0; i < values.length; i++) {
    total += values[i];
    if (i >= period) total -= values[i - period];
    if (i >= period - 1) out[i] = total / period;
  }
  return out;
}

// The exponential average with alpha 2 / (period + 1), seeded with the simple mean of the first
// `period` values, so its first value is at index period - 1 (TA-Lib's EMA).
export function ema(values: readonly number[], period: number): Series {
  checkPeriod(period);
  const out = nulls(values.length);
  if (values.length < period) return out;
  const alpha = 2 / (period + 1);
  let level = 0;
  for (let i = 0; i < period; i++) level += values[i];
  level /= period;
  out[period - 1] = level;
  for (let i = period; i < values.length; i++) {
    level = (values[i] - level) * alpha + level;
    out[i] = level;
  }
  return out;
}

// The true range of each bar after the first: the largest of its high less its low and the distance
// of each from the prior close. The first bar has no prior close, so it has none.
export function trueRange(bars: readonly RangeBar[]): Series {
  const out = nulls(bars.length);
  for (let i = 1; i < bars.length; i++) {
    const { high, low } = bars[i];
    const prior = bars[i - 1].close;
    out[i] = Math.max(high - low, Math.abs(high - prior), Math.abs(low - prior));
  }
  return out;
}

// Wilder's average true range: the mean of the first `period` true ranges (bars 1 to period), then
// (previous * (period - 1) + true range) / period, so its first value is at index `period`.
export function atr(bars: readonly RangeBar[], period = 14): Series {
  checkPeriod(period);
  const out = nulls(bars.length);
  if (bars.length <= period) return out;
  const ranges = trueRange(bars) as number[];
  let level = 0;
  for (let i = 1; i <= period; i++) level += ranges[i];
  level /= period;
  out[period] = level;
  for (let i = period + 1; i < bars.length; i++) {
    level = (level * (period - 1) + ranges[i]) / period;
    out[i] = level;
  }
  return out;
}

// The newest Wilder ATR of a bar history, or null with fewer than period + 1 bars.
export function latestAtr(bars: readonly RangeBar[], period = 14): number | null {
  const values = atr(bars, period);
  return values.length > 0 ? values[values.length - 1] : null;
}

// Wilder's relative strength index: average gain and loss seeded with the plain mean of the first
// `period` changes, then smoothed by (previous * (period - 1) + change) / period; 100 * gain /
// (gain + loss), first known at index `period`. Unknown where price did not move at all.
export function rsi(closes: readonly number[], period = 14): Series {
  checkPeriod(period);
  const out = nulls(closes.length);
  if (closes.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const change = closes[i] - closes[i - 1];
    if (change < 0) loss -= change;
    else gain += change;
  }
  gain /= period;
  loss /= period;
  const strength = () => (gain + loss === 0 ? null : (100 * gain) / (gain + loss));
  out[period] = strength();
  for (let i = period + 1; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];
    gain = (gain * (period - 1) + (change > 0 ? change : 0)) / period;
    loss = (loss * (period - 1) + (change < 0 ? -change : 0)) / period;
    out[i] = strength();
  }
  return out;
}

export interface DirectionalSeries {
  plusDi: Series;
  minusDi: Series;
  adx: Series;
}

// Wilder's directional movement system as TA-Lib's PLUS_DI, MINUS_DI and ADX compute it. The
// running sums of +DM, -DM and true range start from the first period - 1 moves and go on by
// sum - sum / period + move, so the DIs are known from index `period`. ADX starts as the mean of the
// first `period` DX values, at index 2 * period - 1, and goes on by Wilder's smoothing; a bar whose
// smoothed range or DI sum is zero leaves ADX where it was, as TA-Lib does.
export function directional(bars: readonly RangeBar[], period = 14): DirectionalSeries {
  checkPeriod(period);
  const plusDi = nulls(bars.length);
  const minusDi = nulls(bars.length);
  const adx = nulls(bars.length);
  if (period < 2) throw new RangeError('ADX needs a period of at least 2');
  let plusDm = 0;
  let minusDm = 0;
  let range = 0;
  let dxSum = 0;
  let level = 0;
  const ranges = trueRange(bars);
  for (let i = 1; i < bars.length; i++) {
    const up = bars[i].high - bars[i - 1].high;
    const down = bars[i - 1].low - bars[i].low;
    const upMove = up > 0 && up > down ? up : 0;
    const downMove = down > 0 && down > up ? down : 0;
    const tr = ranges[i] as number;
    if (i < period) {
      plusDm += upMove;
      minusDm += downMove;
      range += tr;
      continue;
    }
    plusDm = plusDm - plusDm / period + upMove;
    minusDm = minusDm - minusDm / period + downMove;
    range = range - range / period + tr;
    let dx: number | null = null;
    if (!isZero(range)) {
      const plus = (100 * plusDm) / range;
      const minus = (100 * minusDm) / range;
      plusDi[i] = plus;
      minusDi[i] = minus;
      if (!isZero(plus + minus)) dx = (100 * Math.abs(plus - minus)) / (plus + minus);
    } else {
      plusDi[i] = 0;
      minusDi[i] = 0;
    }
    if (i < 2 * period - 1) {
      dxSum += dx ?? 0;
    } else if (i === 2 * period - 1) {
      level = (dxSum + (dx ?? 0)) / period;
      adx[i] = level;
    } else {
      if (dx !== null) level = (level * (period - 1) + dx) / period;
      adx[i] = level;
    }
  }
  return { plusDi, minusDi, adx };
}

export interface BollingerSeries {
  middle: Series;
  upper: Series;
  lower: Series;
}

// Bollinger bands as TA-Lib's BBANDS with a simple mean: the mean of the last `period` closes, and
// `deviations` population standard deviations above and below it.
export function bollinger(closes: readonly number[], period = 20, deviations = 2): BollingerSeries {
  checkPeriod(period);
  const middle = sma(closes, period);
  const upper = nulls(closes.length);
  const lower = nulls(closes.length);
  for (let i = period - 1; i < closes.length; i++) {
    const mean = middle[i] as number;
    let squares = 0;
    for (let j = i - period + 1; j <= i; j++) squares += (closes[j] - mean) ** 2;
    const deviation = Math.sqrt(squares / period);
    upper[i] = mean + deviations * deviation;
    lower[i] = mean - deviations * deviation;
  }
  return { middle, upper, lower };
}
