// Brakes against frequent trading, for every engine whatever its decision schedule: eToro's UK terms
// ban scalping (clause 23.1(e)) without defining it, and hourly re-trading lost money in the studies
// the real-money plan read. They only ever block a buy or the app's own ordinary close; eToro's own
// stop and target, HALT, flatten and the drawdown halt's closes are never stopped by them.
//
// 1. One order per stock an hour: no buy and no own close of a stock within 60 minutes of any order
//    approved for it, buy or close of any kind, unless that order is shown never to have been sent.
// 2. No re-entry for 4 hours after a close: no buy of a stock within 4 hours of any close of it, the
//    app's own, eToro's stop or target, flatten or the drawdown halt. A position eToro reports closed
//    whose close has no recorded time yet blocks buys of its stock until the time is known.
// 3. Three stop-loss exits in a London day end buys for the rest of that day.
// 4. No own close within 60 minutes of the open of a position the app opened.
import type { InstrumentKey } from '../broker/adapter.ts';
import { londonDate } from './store.ts';

export const ORDER_GAP_MS = 60 * 60_000;
export const REENTRY_WAIT_MS = 4 * 60 * 60_000;
export const STOP_LOSS_EXITS_PER_DAY = 3;
export const HOLD_BEFORE_OWN_CLOSE_MS = 60 * 60_000;
// How far back the journal is read for the brakes: the re-entry wait, and the whole London day for
// the stop-loss count.
export const HISTORY_LOOKBACK_MS = 26 * 60 * 60_000;

export interface CloseRecord {
  instrument: InstrumentKey;
  // When the position closed: a close fill's execution time, or eToro's own close time.
  at: string;
  exit: 'stop-loss' | 'take-profit' | 'other' | 'app';
}

// What the order journal knows about the stocks' recent closes and the app's opens.
export interface TradeHistory {
  closes: CloseRecord[];
  // Instruments of filled buys eToro reports closed whose close is not recorded yet.
  closedUntimed: InstrumentKey[];
}

export const NO_HISTORY: TradeHistory = Object.freeze({ closes: [], closedUntimed: [] });

const recent = (at: string, nowMs: number, spanMs: number) => {
  const ms = Date.parse(at);
  // A time that cannot be read, or one after now, is taken as just now.
  return !Number.isFinite(ms) || ms > nowMs - spanMs;
};

// Times of orders approved for the stock, from the risk store.
export function orderBrake(orderTimes: readonly string[], now: Date): string | null {
  const last = orderTimes.find(at => recent(at, now.getTime(), ORDER_GAP_MS));
  return last === undefined ? null : `One order per stock an hour: an order for it was approved at ${last}`;
}

export function buyBrake(params: { instrument: InstrumentKey; orderTimes: readonly string[]; closeOrderTimes: readonly string[]; history: TradeHistory; now: Date }): string | null {
  const { instrument, orderTimes, closeOrderTimes, history, now } = params;
  const nowMs = now.getTime();
  const order = orderBrake(orderTimes, now);
  if (order) return order;
  if (!Array.isArray(history?.closes) || !Array.isArray(history.closedUntimed)) return 'The journal\'s closes cannot be read';
  if (history.closedUntimed.includes(instrument)) return 'No re-entry for 4 hours after a close: eToro reports the stock\'s last position closed and its close time is not recorded yet';
  const close = history.closes.find(item => item.instrument === instrument && recent(item.at, nowMs, REENTRY_WAIT_MS));
  if (close) return `No re-entry for 4 hours after a close: the stock's position closed at ${close.at}`;
  // A close order the risk engine approved counts from its approval, before its fill is recorded.
  const closeOrder = closeOrderTimes.find(at => recent(at, nowMs, REENTRY_WAIT_MS));
  if (closeOrder) return `No re-entry for 4 hours after a close: a close of the stock was approved at ${closeOrder}`;
  const today = londonDate(now);
  const stops = history.closes.filter(item => item.exit === 'stop-loss' && Number.isFinite(Date.parse(item.at)) && londonDate(new Date(item.at)) === today).length;
  if (stops >= STOP_LOSS_EXITS_PER_DAY) return `Buys end for the day after ${stops} stop-loss exits today`;
  return null;
}

// openedAt is when the app's buy of the position filled, or null when the app did not open it; a
// position the app did not open has no open time the brake can hold it to.
export function ownCloseBrake(params: { orderTimes: readonly string[]; openedAt: string | null; now: Date }): string | null {
  const order = orderBrake(params.orderTimes, params.now);
  if (order) return order;
  if (params.openedAt !== null && recent(params.openedAt, params.now.getTime(), HOLD_BEFORE_OWN_CLOSE_MS)) {
    return `No own close within 60 minutes of the open: the position opened at ${params.openedAt}`;
  }
  return null;
}
