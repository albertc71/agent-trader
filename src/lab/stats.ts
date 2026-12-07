// The statistics the validation gates read, from a strategy's daily returns.
//
// The deflated Sharpe ratio follows Bailey and Lopez de Prado (2014) as the paper's Listing 5 sets it
// out, with its three defects fixed:
// 1. Fewer than two trials have no luckiest-of-N benchmark (the inverse normal of 1 - 1/1 is minus
//    infinity), so the benchmark Sharpe SR0 is 0 and the figure is the plain probabilistic Sharpe.
// 2. The Sharpe ratio and the variance of Sharpe ratios across trials are both per day, the unit of
//    the T returns they are tested over; an annualized ratio with a daily T overstates the result.
// 3. Kurtosis is Pearson's (fisher=False, 3 for a normal distribution), which the formula's
//    (kurtosis - 1) / 4 term assumes.

export const TRADING_DAYS = 252;
export const EULER_GAMMA = 0.5772156649015329;

export function mean(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

// The sample standard deviation (n - 1), as pandas' std, which Listing 5 calls.
export function sampleStd(values: readonly number[]): number {
  if (values.length < 2) return NaN;
  const m = mean(values);
  return Math.sqrt(values.reduce((sum, value) => sum + (value - m) ** 2, 0) / (values.length - 1));
}

export function sampleVariance(values: readonly number[]): number {
  return sampleStd(values) ** 2;
}

// Population skewness and Pearson kurtosis (scipy.stats skew and kurtosis with bias=True,
// fisher=False).
export function moments(values: readonly number[]): { skew: number; kurtosis: number } {
  const m = mean(values);
  const n = values.length;
  let m2 = 0, m3 = 0, m4 = 0;
  for (const value of values) {
    const d = value - m;
    m2 += d * d;
    m3 += d * d * d;
    m4 += d * d * d * d;
  }
  m2 /= n;
  m3 /= n;
  m4 /= n;
  if (m2 === 0) return { skew: NaN, kurtosis: NaN };
  return { skew: m3 / m2 ** 1.5, kurtosis: m4 / (m2 * m2) };
}

// The per-day Sharpe ratio, mean over sample deviation; null when it cannot be known.
export function dailySharpe(returns: readonly number[]): number | null {
  if (returns.length < 2) return null;
  const sd = sampleStd(returns);
  return sd > 0 && Number.isFinite(sd) ? mean(returns) / sd : null;
}

// Eq. (1): the annualized Sharpe ratio.
export function annualSharpe(returns: readonly number[]): number | null {
  const daily = dailySharpe(returns);
  return daily === null ? null : daily * Math.sqrt(TRADING_DAYS);
}

// Eq. (2): the t-statistic of an annualized Sharpe ratio over Y years, SR * sqrt(Y).
export function tStatistic(returns: readonly number[]): number | null {
  const sr = annualSharpe(returns);
  return sr === null ? null : sr * Math.sqrt(returns.length / TRADING_DAYS);
}

// The standard normal distribution function, by Hart's (1968) double-precision rational
// approximation as West (2005) gives it.
export function normalCdf(x: number): number {
  if (Number.isNaN(x)) return NaN;
  const z = Math.abs(x);
  let p: number;
  if (z > 37) {
    p = 0;
  } else {
    const e = Math.exp(-z * z / 2);
    if (z < 7.07106781186547) {
      let n = 3.52624965998911e-2 * z + 0.700383064443688;
      n = n * z + 6.37396220353165;
      n = n * z + 33.912866078383;
      n = n * z + 112.079291497871;
      n = n * z + 221.213596169931;
      n = n * z + 220.206867912376;
      let d = 8.83883476483184e-2 * z + 1.75566716318264;
      d = d * z + 16.064177579207;
      d = d * z + 86.7807322029461;
      d = d * z + 296.564248779674;
      d = d * z + 637.333633378831;
      d = d * z + 793.826512519948;
      d = d * z + 440.413735824752;
      p = e * n / d;
    } else {
      let b = z + 0.65;
      b = z + 4 / b;
      b = z + 3 / b;
      b = z + 2 / b;
      b = z + 1 / b;
      p = e / b / 2.506628274631;
    }
  }
  return x > 0 ? 1 - p : p;
}

// The inverse of the standard normal distribution function: Acklam's approximation, refined by one
// Halley step against normalCdf.
export function normalQuantile(p: number): number {
  if (!(p > 0 && p < 1)) return p === 0 ? -Infinity : p === 1 ? Infinity : NaN;
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const low = 0.02425;
  let x: number;
  if (p < low) {
    const q = Math.sqrt(-2 * Math.log(p));
    x = (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  } else if (p <= 1 - low) {
    const q = p - 0.5;
    const r = q * q;
    x = (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  } else {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    x = -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  const e = normalCdf(x) - p;
  const u = e * Math.sqrt(2 * Math.PI) * Math.exp(x * x / 2);
  return x - u / (1 + x * u / 2);
}

// Eq. (3): the expected maximum of N independent standard normal draws, the luckiest t of N
// worthless strategies. Below two trials there is no luckiest, so it is 0.
export function expectedMaxOfN(trials: number): number {
  if (!(trials >= 2)) return 0;
  return (1 - EULER_GAMMA) * normalQuantile(1 - 1 / trials) + EULER_GAMMA * normalQuantile(1 - 1 / (trials * Math.E));
}

// Eq. (5): the minimum backtest length in years for the luckiest of N worthless strategies to fall
// below an annualized target Sharpe ratio.
export function minBacktestYears(trials: number, targetAnnualSharpe: number): number | null {
  if (!(targetAnnualSharpe > 0)) return null;
  return (expectedMaxOfN(trials) / targetAnnualSharpe) ** 2;
}

export interface DeflatedSharpe {
  value: number | null;
  dailySharpe: number | null;
  benchmarkDailySharpe: number;
  skew: number;
  kurtosis: number;
  trials: number;
}

// Eq. (4). dailySharpeVariance is the variance of the per-day Sharpe ratios of all N trials.
// value is null when the returns cannot give a Sharpe ratio or the formula's denominator is not
// positive; a gate reads null as a failure.
export function deflatedSharpe(returns: readonly number[], trials: number, dailySharpeVariance: number): DeflatedSharpe {
  const sr = dailySharpe(returns);
  const { skew, kurtosis } = moments(returns);
  const spread = trials >= 2 && dailySharpeVariance > 0 ? Math.sqrt(dailySharpeVariance) : 0;
  const benchmark = spread * expectedMaxOfN(trials);
  const base = { dailySharpe: sr, benchmarkDailySharpe: benchmark, skew, kurtosis, trials };
  if (sr === null || !Number.isFinite(skew) || !Number.isFinite(kurtosis)) return { value: null, ...base };
  const denominator = 1 - skew * sr + ((kurtosis - 1) / 4) * sr * sr;
  if (!(denominator > 0)) return { value: null, ...base };
  const z = ((sr - benchmark) * Math.sqrt(returns.length - 1)) / Math.sqrt(denominator);
  return { value: normalCdf(z), ...base };
}
