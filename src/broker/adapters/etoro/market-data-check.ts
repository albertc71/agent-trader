import type { CandleReply, Instrument, Rate } from '../../adapter.ts';

export interface MarketDataRead {
  search: Instrument[] | null;
  eligibilityId: number | null;
  instruments: Record<string, unknown>[] | null;
  rates: Rate[] | null;
  candles: CandleReply | null;
}

// Lists what keeps a stock's market data from backing a claim about it, such as its price unit:
// it needs one exact search match that agrees with eligibility, and metadata, a quote and candles
// for that same instrument. An empty list means the read is complete.
export function marketDataGaps(symbol: string, read: MarketDataRead): string[] {
  const gaps: string[] = [];
  const ids = [...new Set((read.search ?? []).map(item => item.instrumentId))];
  if (read.search === null) gaps.push('search failed');
  else if (ids.length === 0) gaps.push('no exact search match');
  else if (ids.length > 1) gaps.push(`several search matches: ${ids.join(', ')}`);
  const id = ids.length === 1 ? ids[0] : read.eligibilityId;
  if (ids.length === 1 && read.eligibilityId !== null && read.eligibilityId !== id) gaps.push(`search says ${id}, eligibility says ${read.eligibilityId}`);
  if (id === null) return [...gaps, 'no instrument id'];
  const meta = (read.instruments ?? []).filter(item => item.instrumentId === id);
  if (meta.length === 0) gaps.push(`no metadata for ${id}`);
  else if (meta.some(item => typeof item.symbol === 'string' && item.symbol.toLowerCase() !== symbol.toLowerCase())) gaps.push(`metadata for ${id} names another symbol`);
  if (!(read.rates ?? []).some(item => item.instrumentId === id)) gaps.push(`no quote for ${id}`);
  if (!read.candles || read.candles.bars.length === 0) gaps.push(`no candles for ${id}`);
  // Bars kept from an answer that also held unreadable ones are usable, but the answer is not whole.
  if (read.candles && read.candles.rejected > 0) gaps.push(`${read.candles.rejected} unreadable candles for ${id}`);
  return gaps;
}
