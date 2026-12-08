// The stocks the trader follows. US stocks carry their SEC central index key, which EDGAR's
// submissions API is addressed by; UK stocks have no free licensed news feed, so they are followed
// on chart and plan only.
export type Market = 'US' | 'UK';

export interface WatchedStock {
  symbol: string;
  market: Market;
  cik?: number;
}

export const WATCHLIST: readonly WatchedStock[] = Object.freeze([
  { symbol: 'AAPL', market: 'US', cik: 320193 },
  { symbol: 'MSFT', market: 'US', cik: 789019 },
  { symbol: 'NVDA', market: 'US', cik: 1045810 },
  { symbol: 'AMZN', market: 'US', cik: 1018724 },
  { symbol: 'GOOGL', market: 'US', cik: 1652044 },
  { symbol: 'VOD.L', market: 'UK' },
  { symbol: 'BARC.L', market: 'UK' },
  { symbol: 'HSBA.L', market: 'UK' },
  { symbol: 'BP.L', market: 'UK' },
  { symbol: 'AZN.L', market: 'UK' },
]);

export const hasNewsFeed = (stock: WatchedStock) => stock.market === 'US';

// A held position names only its symbol: a `.L` symbol trades in London and any other is taken as US,
// as the risk engine's plan check does.
export const marketOfSymbol = (symbol: string): Market => symbol.toUpperCase().endsWith('.L') ? 'UK' : 'US';
