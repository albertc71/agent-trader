export interface IbkrAsk {
  marketDataType: number | null;
  tickType: number;
  ask: number;
  sourceTimeMs: number | null;
}

// No verified source-time provenance is available for an IBKR ask yet.
export function isFreshIbkrAsk(_quote: IbkrAsk, _nowMs: number): boolean {
  return false;
}
