import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Candle } from '../broker/adapter.ts';
import { latestAtr } from '../lab/indicators.ts';
import { buildFeedSnapshot } from './feed-snapshot.ts';
import type { Indicators } from './indicators.ts';
import { buildSnapshot } from './snapshot.ts';
import { openMarketStore } from './store.ts';
import { NYSE_HOLIDAYS } from './test-nyse-days.ts';
import { openTiingoStore } from './tiingo-store.ts';

const { cases } = JSON.parse(readFileSync(new URL('../fixtures/generated-candles.json', import.meta.url), 'utf8')) as
  { cases: Record<string, { daily: Candle[] }> };
const AAPL = { symbol: 'AAPL', market: 'US' } as const;
const VOD = { symbol: 'VOD.L', market: 'UK' } as const;
const DAY = 86_400_000;

// The rollover defect: a Tuesday label already visible on Monday evening in New York became the prior
// close and made Monday count as finished. The session date belongs to the pricing moment, even when a
// fixed-bar snapshot is built later. Use the four fixture ranges for Thursday, Friday, Monday and Tuesday.
// The Tuesday read also finds Monday finished, but Monday is still current until local midnight.
test('Formal snapshot dates: only earlier dates count as finished and the exchange date alone supplies the current daily bar', () => {
  const boundaries = [
    [AAPL, '2026-12-08', '2026-12-08T05:00Z'], [AAPL, '2026-06-09', '2026-06-09T04:00Z'],
    [VOD, '2026-12-08', '2026-12-08T00:00Z'], [VOD, '2026-06-09', '2026-06-08T23:00Z'],
  ] as const;
  for (const [stock, tuesday, midnight] of boundaries) {
    const read = `${tuesday}T00:20:00.000Z`;
    const later = new Date(`${tuesday}T06:00Z`);
    const bars = cases[stock.symbol].daily.slice(-4).map((bar, i) => ({
      ...bar, fromDate: new Date(Date.parse(tuesday) - [5, 4, 1, 0][i] * DAY).toISOString(),
    }));
    for (let mask = 0; mask < 16; mask++) {
      const present = (i: number) => (mask & (1 << i)) !== 0;
      const daily = bars.filter((_, i) => present(i));
      const store = openMarketStore(':memory:');
      const feed = stock.market === 'US' ? openTiingoStore(':memory:') : null;
      try {
        store.putInstrument(stock.symbol, 1001, stock.symbol, read);
        store.putCandles(1001, 'OneDay', daily, read);
        if (daily.length) feed?.putBars({ symbol: stock.symbol, source: 'tiingo', interval: 'daily', bars: daily, askedAt: read }, read);
        for (const today of [2, 3]) {
          const at = new Date(Date.parse(midnight) - (today === 2 ? 1 : 0));
          const current = present(today) ? bars[today] : null;
          const finished = bars.slice(0, today).filter((_, i) => present(i));
          const prior = finished.at(-1);
          const check = (i: Indicators) => assert.deepEqual(
            [i.sessionToday, i.price, i.sessionHigh, i.sessionLow, i.priorHigh, i.priorLow, i.priorClose, i.completedDays],
            [!!current, current?.close ?? null, current?.high ?? null, current?.low ?? null,
              prior?.high ?? null, prior?.low ?? null, prior?.close ?? null, finished.length],
            `${stock.symbol} ${at.toISOString()} mask ${mask}`);
          check(buildSnapshot(store, stock, later, at).indicators!);
          // In London this read has not arrived by local midnight, so only the later build can see it.
          if (feed) {
            check(buildSnapshot(store, stock, at).indicators!);
            check(buildFeedSnapshot(feed, stock.symbol, at, at).indicators);
            check(buildFeedSnapshot(feed, stock.symbol, later, at, true).indicators);
          }
        }
      } finally { store.close(); feed?.close(); }
    }
  }
});

// The operator reference gives the snapshot 300 sessions including today. Dropping Tuesday only after
// paging would still displace the oldest session from Wilder's ATR, even with the right prior close.
test('Spec snapshot dates: a later label takes no place in the 300-session history', () => {
  const store = openMarketStore(':memory:');
  try {
    const history: Candle[] = [];
    const { daily } = cases.AAPL;
    for (let date = Date.parse('2027-12-06'); history.length < 300; date -= DAY) {
      const fromDate = new Date(date).toISOString();
      if ([0, 6].includes(new Date(date).getUTCDay()) || NYSE_HOLIDAYS.includes(fromDate.slice(0, 10))) continue;
      history.unshift({ ...daily[history.length % daily.length], fromDate });
    }
    const now = new Date('2027-12-07T00:30Z');
    store.putInstrument('AAPL', 1001, 'Apple', '2027-12-06T23:50Z');
    store.putCandles(1001, 'OneDay', history, '2027-12-06T23:50Z');
    store.putCandles(1001, 'OneDay', [{ ...daily[2], fromDate: '2027-12-07T00:00Z' }], '2027-12-07T00:20Z');
    const finished = history.slice(0, -1);
    const mean = (days: number) => finished.slice(-days).reduce((sum, bar) => sum + bar.close, 0) / days;
    for (const snapshot of [buildSnapshot(store, AAPL, now), buildSnapshot(store, AAPL, new Date('2027-12-07T06:00Z'), now)]) {
      const i = snapshot.indicators!;
      assert.deepEqual([i.completedDays, i.average20, i.average50, i.atr14], [299, mean(20), mean(50), latestAtr(finished, 14)]);
    }
  } finally { store.close(); }
});
