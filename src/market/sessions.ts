import type { Instrument, OpenState } from '../broker/adapter.ts';
import type { MarketStore, SessionFlag } from './store.ts';
import type { SessionState } from './buckets.ts';

// eToro has no trading-hours endpoint. Whether a stock's exchange is open comes from the open flags
// its instrument search returns, and from an order lookup answering that the order waits for its
// market (eToro's status 11, WaitingForMarket), which shows the exchange closed. The newest
// observation wins.

// The source name saved with such a flag; files written before adapters existed use it too.
const WAITING_SOURCE = 'order-status-11';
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
  if (state.state === 'pending' && state.waitingForMarket) store.putSessionFlag(instrumentId, false, WAITING_SOURCE, at);
}

// A fresh flag decides. Once flags go stale, an order waiting for its market still keeps the exchange closed until a later
// open flag: the order it came from waits for the market whatever the searches stopped saying.
export function sessionState(store: MarketStore, instrumentId: number, asOf: string): SessionState {
  return sessionEvidence(store, instrumentId, asOf).state;
}

// The state and the flag that decided it, if any.
export function sessionEvidence(store: MarketStore, instrumentId: number, asOf: string): { state: SessionState; flag: SessionFlag | null } {
  const flag = store.sessionFlag(instrumentId, asOf);
  if (flag && Date.parse(asOf) - Date.parse(flag.at) <= FLAG_FRESH_MS) return { state: flag.open ? 'open' : 'closed', flag };
  const waiting = store.sessionFlag(instrumentId, asOf, { source: WAITING_SOURCE });
  const reopened = store.sessionFlag(instrumentId, asOf, { open: true });
  return waiting && (!reopened || reopened.seq < waiting.seq) ? { state: 'closed', flag: waiting } : { state: 'unknown', flag: null };
}
