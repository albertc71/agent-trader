// Writes the finished daily bars the market store holds into the lab's dataset layout, so the lab can
// replay the bars the trading loop saw. The watchlist holds today's stocks only and the venue's
// history is short (eToro returns 1,000 bars), so such a dataset is never survivorship-free: its
// universe marks no stock delisted, and its manifest says so.
//
// eToro serves daily bars dated days the exchange did not open: its Demo daily bars read on 5 Dec 2026
// held an AAPL bar dated Thanksgiving, 26 Nov 2026. A bar dated a weekend or a holiday of the stock's own
// exchange (NYSE for a US stock, LSE for a London one) is left out, so a backtest never decides on it or
// fills at its open. The market snapshot uses the same calendar but reads only its newest 300 sessions.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CALENDAR_FROM, tradingHours } from '../market/calendar.ts';
import type { MarketStore } from '../market/store.ts';
import type { WatchedStock } from '../watchlist.ts';

const DAY_MS = 86_400_000;

export function exportMarket(store: MarketStore, stocks: readonly WatchedStock[], at: Date, folder: string): { symbol: string; bars: number }[] {
  const today = at.toISOString().slice(0, 10);
  const read = stocks.flatMap(stock => {
    const id = store.instrumentId(stock.symbol, at.toISOString());
    if (id === null) return [];
    // A past session can still have only a forming read. Its full day runs from the actual start,
    // not necessarily midnight, and a late answer cannot turn an early request into a close.
    const finished = store.candles(id, 'OneDay', at.toISOString(), 100_000)
      .filter(bar => !bar.inferredRequestTime && Date.parse(bar.askedAt) >= Date.parse(bar.fromDate) + DAY_MS)
      .map(bar => ({ ...bar, date: bar.fromDate.slice(0, 10) }))
      .filter(bar => bar.date < today)
      .sort((a, b) => a.date.localeCompare(b.date));
    return [{ stock, finished }];
  });
  // Before CALENDAR_FROM the calendar does not know which days each exchange opened, so an older bar could
  // be a closed day taken for a session. If the finished bars read above for a watched stock include one, the
  // export stops before anything is written; rows of the store it does not read are not checked.
  for (const { stock, finished } of read) {
    if (finished.length > 0 && finished[0].date < CALENDAR_FROM) {
      throw new Error(`${stock.symbol} has a daily bar dated ${finished[0].date}, before ${CALENDAR_FROM}, the first day the exchange calendar knows which days the exchange opened; nothing was exported`);
    }
  }
  mkdirSync(join(folder, 'bars'), { recursive: true });
  const universe = ['symbol,market,first_date,last_date,delisted'];
  const written: { symbol: string; bars: number }[] = [];
  for (const { stock, finished } of read) {
    const bars = finished.filter(bar => tradingHours(stock.market, bar.date) !== null);
    if (bars.length === 0) continue;
    const lines = ['date,open,high,low,close,volume', ...bars.map(bar => `${bar.date},${bar.open},${bar.high},${bar.low},${bar.close},${bar.volume ?? 0}`)];
    writeFileSync(join(folder, 'bars', `${stock.symbol}.csv`), `${lines.join('\n')}\n`);
    universe.push(`${stock.symbol},${stock.market.toLowerCase()},${bars[0].date},${bars[bars.length - 1].date},false`);
    written.push({ symbol: stock.symbol, bars: bars.length });
  }
  writeFileSync(join(folder, 'universe.csv'), `${universe.join('\n')}\n`);
  return written;
}
