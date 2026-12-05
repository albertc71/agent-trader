import type { Instrument, OpenState } from '../broker/etoro.ts';
import type { MarketStore } from './store.ts';
import type { SessionState } from './buckets.ts';

// eToro has no trading-hours endpoint. Whether a stock's exchange is open comes from the open flags
// its instrument search returns, and from an order lookup answering status 11, WaitingForMarket,
// which shows the exchange closed. The newest observation wins.

export const WAITING_FOR_MARKET = 11;
// A flag older than this no longer says whether the exchange is open now; the search that renews it
// runs every 5 minutes.
export const FLAG_FRESH_MS = 15 * 60_000;

export function openFlag(instrument: Pick<Instrument, 'isOpen' | 'isExchangeOpen'>): boolean | null {
  return instrument.isOpen ?? instrument.isExchangeOpen ?? null;
}

export function noteSearchFlag(store: MarketStore, instrument: Instrument, at: string) {
  store.putSessionFlag(instrument.instrumentId, openFlag(instrument), 'search', at);
}

export function noteOrderState(store: MarketStore, instrumentId: number, state: OpenState, at: string) {
  if (state.state === 'pending' && state.statusId === WAITING_FOR_MARKET) store.putSessionFlag(instrumentId, false, 'order-status-11', at);
}

export function sessionState(store: MarketStore, instrumentId: number, asOf: string): SessionState {
  const flag = store.sessionFlag(instrumentId, asOf);
  if (!flag || Date.parse(asOf) - Date.parse(flag.at) > FLAG_FRESH_MS) return 'unknown';
  return flag.open ? 'open' : 'closed';
}
