// Intent: the lab's ATR, RSI, EMA, ADX and Bollinger bands match TA-Lib's definitions (the approved
// indicator pick), so a strategy is tested on the numbers TA-Lib users and the live snapshot see. The
// fixture is the 60 generated finished AAPL daily bars, 11 Sep to 3 Dec 2026. Expected values were
// worked out by a separate Python transcription of TA-Lib's C sources (ta_ATR, ta_RSI, ta_EMA, ta_ADX,
// ta_BBANDS with population STDDEV), not by this code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { atr, bollinger, directional, ema, latestAtr, rsi } from './indicators.ts';
import type { Candle } from '../broker/adapter.ts';

const raw = JSON.parse(readFileSync(new URL('../fixtures/generated-candles.json', import.meta.url), 'utf8')) as
  { cases: Record<'AAPL', { now: string; daily: Candle[] }> };
const { now, daily } = raw.cases.AAPL;
const bars = daily.filter(bar => bar.fromDate.slice(0, 10) < now.slice(0, 10)).sort((a, b) => a.fromDate.localeCompare(b.fromDate));
const closes = bars.map(bar => bar.close);
const close = (actual: number | null | undefined, expected: number) =>
  assert.ok(actual != null && Math.abs(actual - expected) < 1e-6, `${actual} is not ${expected}`);

test('Spec lab indicators: the fixture holds 60 finished AAPL days', () => {
  assert.equal(bars.length, 60);
});

test('Spec lab indicators: ATR 14 is Wilder\'s, first known at the 15th bar', () => {
  const values = atr(bars, 14);
  assert.equal(values[13], null);
  close(values[14], 5.613571);
  close(values[59], 5.910106);
  close(latestAtr(bars, 14), 5.910106);
});

test('Spec lab indicators: RSI 14 is Wilder\'s, first known at the 15th bar', () => {
  const values = rsi(closes, 14);
  assert.equal(values[13], null);
  close(values[14], 30.442584);
  close(values[59], 45.397789);
});

test('Spec lab indicators: EMA 20 is seeded with the mean of the first 20 closes', () => {
  const values = ema(closes, 20);
  assert.equal(values[18], null);
  close(values[19], 208.3875);
  close(values[59], 239.424725);
});

test('Spec lab indicators: +DI and -DI from the 15th bar, ADX 14 from the 28th', () => {
  const { plusDi, minusDi, adx } = directional(bars, 14);
  assert.equal(plusDi[13], null);
  close(plusDi[14], 16.972902);
  close(minusDi[14], 31.535602);
  assert.equal(adx[26], null);
  close(adx[27], 41.763649);
  close(adx[59], 24.580720);
  close(plusDi[59], 21.271590);
  close(minusDi[59], 29.231609);
});

test('Spec lab indicators: Bollinger 20 uses two population standard deviations', () => {
  const { lower, middle, upper } = bollinger(closes, 20, 2);
  close(lower[59], 222.451523);
  close(middle[59], 241.0285);
  close(upper[59], 259.605477);
});

test('Spec lab indicators: too few bars leave every value unknown', () => {
  const short = bars.slice(0, 14);
  assert.ok(atr(short, 14).every(value => value === null));
  assert.equal(latestAtr(short, 14), null);
  assert.ok(rsi(short.map(bar => bar.close), 14).every(value => value === null));
  assert.ok(directional(bars.slice(0, 27), 14).adx.every(value => value === null));
});

test('Spec lab indicators: RSI is unknown, not 0, when price never moved', () => {
  assert.deepEqual(rsi(new Array(16).fill(239.4), 14).slice(14), [null, null]);
});
