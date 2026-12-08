import type { Instrument, OpenState } from '../broker/adapter.ts';
import type { Market } from '../watchlist.ts';
import { localTime, REGULAR_SESSION } from './indicators.ts';
import type { MarketStore, SessionFlag } from './store.ts';
import type { SessionState } from './buckets.ts';

// eToro has no trading-hours endpoint, and its search's isOpen and isExchangeOpen do not say whether
// an exchange is open: read live on Monday 7 Dec 2026 inside New York and London regular hours, the
// search sent no isOpen and isExchangeOpen was false for all ten watchlist stocks, while
// isCurrentlyTradable was true for all ten. So a stock can be open only inside its exchange's regular
// weekday hours, in the exchange's own time zone; inside them, eToro decides through the search's
// isCurrentlyTradable and through an order lookup answering that the order waits for its market
// (eToro's status 11, WaitingForMarket), which shows the exchange closed. The newest observation wins.
// Exchange holidays and early closes are not known here: on such a day, inside regular hours, the
// session follows isCurrentlyTradable.

// The source names saved with each flag. Earlier builds saved their searches' isOpen and
// isExchangeOpen as 'search', which this rule never reads. Files written before adapters existed
// already use the status 11 name.
const TRADABLE_SOURCE = 'search-tradable';
const WAITING_SOURCE = 'order-status-11';
// A flag older than this no longer says whether the stock is tradable now; the search that renews it
// runs every 5 minutes.
export const FLAG_FRESH_MS = 15 * 60_000;

// Whether a moment falls on a weekday inside the market's regular hours, opening minute included and
// closing minute excluded, in the exchange's own time zone.
export function inRegularHours(market: Market, at: string): boolean {
  const hours = REGULAR_SESSION[market];
  const local = localTime(at, hours.zone);
  const weekday = new Date(`${local.date}T00:00:00Z`).getUTCDay();
  return weekday >= 1 && weekday <= 5 && local.minute >= hours.open && local.minute < hours.close;
}

export function noteSearchFlag(store: MarketStore, instrument: Pick<Instrument, 'instrumentId' | 'isCurrentlyTradable'>, at: string) {
  store.putSessionFlag(instrument.instrumentId, instrument.isCurrentlyTradable, TRADABLE_SOURCE, at);
}

export function noteOrderState(store: MarketStore, instrumentId: number, state: OpenState, at: string) {
  if (state.state === 'pending' && state.waitingForMarket) store.putSessionFlag(instrumentId, false, WAITING_SOURCE, at);
}

export function sessionState(store: MarketStore, market: Market, instrumentId: number, asOf: string): SessionState {
  return sessionEvidence(store, market, instrumentId, asOf).state;
}

// The state and the flag that decided it; no flag when regular hours alone closed the exchange, or
// when nothing fresh says either way. A fresh flag decides. Once flags go stale, an order waiting for
// its market still keeps the exchange closed until a later tradable flag: the order it came from waits
// for the market whatever the searches stopped saying.
export function sessionEvidence(store: MarketStore, market: Market, instrumentId: number, asOf: string): { state: SessionState; flag: SessionFlag | null } {
  if (!inRegularHours(market, asOf)) return { state: 'closed', flag: null };
  const flag = store.sessionFlag(instrumentId, asOf, { source: [TRADABLE_SOURCE, WAITING_SOURCE] });
  if (flag && Date.parse(asOf) - Date.parse(flag.at) <= FLAG_FRESH_MS) return { state: flag.open ? 'open' : 'closed', flag };
  const waiting = store.sessionFlag(instrumentId, asOf, { source: [WAITING_SOURCE] });
  const reopened = store.sessionFlag(instrumentId, asOf, { source: [TRADABLE_SOURCE], open: true });
  return waiting && (!reopened || reopened.seq < waiting.seq) ? { state: 'closed', flag: waiting } : { state: 'unknown', flag: null };
}
