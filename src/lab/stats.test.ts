// Intent: the deflated Sharpe ratio the DSR gate reads is Bailey and Lopez de Prado's (2014) eq. 4
// with the three Listing 5 defects the brief names fixed: no benchmark below two trials, per-day
// Sharpe ratio and variance, and Pearson kurtosis. The fixture is the 59 close-to-close daily returns
// of the generated AAPL bars, 11 Sep to 3 Dec 2026. Expected values come from a separate Python script
// using statistics.NormalDist, not from this code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { annualSharpe, dailySharpe, deflatedSharpe, expectedMaxOfN, moments, normalCdf, normalQuantile, tStatistic } from './stats.ts';
import type { Candle } from '../broker/adapter.ts';

const raw = JSON.parse(readFileSync(new URL('../fixtures/generated-candles.json', import.meta.url), 'utf8')) as
  { cases: Record<'AAPL', { now: string; daily: Candle[] }> };
const { now, daily } = raw.cases.AAPL;
const closes = daily.filter(bar => bar.fromDate.slice(0, 10) < now.slice(0, 10)).sort((a, b) => a.fromDate.localeCompare(b.fromDate)).map(bar => bar.close);
const returns = closes.slice(1).map((value, i) => value / closes[i] - 1);
const close = (actual: number | null | undefined, expected: number, tolerance = 1e-9) =>
  assert.ok(actual != null && Math.abs(actual - expected) < tolerance, `${actual} is not ${expected}`);

test('Spec lab stats: per-day Sharpe, annual Sharpe and t-statistic of the AAPL returns', () => {
  assert.equal(returns.length, 59);
  close(dailySharpe(returns), 0.0773216355626271);
  close(annualSharpe(returns), 1.2274429119808747);
  close(tStatistic(returns), 0.5939187522201194);
});

test('Spec lab stats: kurtosis is Pearson\'s, not excess', () => {
  const { skew, kurtosis } = moments(returns);
  close(skew, 1.3099513970419363);
  close(kurtosis, 12.040772761186147);
});

test('Spec lab stats: one trial has no luckiest-of-N benchmark, so the DSR is the plain probabilistic Sharpe', () => {
  const result = deflatedSharpe(returns, 1, 0.0004);
  assert.equal(result.benchmarkDailySharpe, 0);
  close(result.value, 0.7308996456094422, 1e-7);
});

test('Spec lab stats: ten trials charge the result the expected best of ten per-day Sharpe ratios', () => {
  const result = deflatedSharpe(returns, 10, 0.0004);
  close(result.benchmarkDailySharpe, 0.031491966026915, 1e-7);
  close(result.value, 0.6423835758380878, 1e-7);
});

test('Spec lab stats: expected maximum of N standard normals', () => {
  assert.equal(expectedMaxOfN(1), 0);
  close(expectedMaxOfN(2), 0.5197553442805939, 1e-7);
  close(expectedMaxOfN(100), 2.5306028932016846, 1e-7);
});

test('Spec lab stats: the normal distribution and its inverse match NormalDist', () => {
  close(normalCdf(1.96), 0.9750021048517795, 1e-12);
  close(normalCdf(-3), 0.0013498980316301035, 1e-12);
  close(normalQuantile(0.95), 1.6448536269514722, 1e-9);
  close(normalQuantile(0.01), -2.3263478740408408, 1e-9);
});

test('Spec lab stats: returns that never vary give no Sharpe ratio and no DSR', () => {
  assert.equal(dailySharpe([0.001, 0.001, 0.001]), null);
  assert.equal(deflatedSharpe([0.001, 0.001, 0.001], 5, 0.0004).value, null);
});
