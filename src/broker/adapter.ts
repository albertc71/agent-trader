// The contract every trading venue's adapter meets, so the risk engine, the order journal and the
// trading loop work the same whichever venue sends the orders. An adapter turns its venue's answers
// into these shapes; nothing outside src/broker/adapters/ reads a venue's own codes or spellings.

// A venue's short name, lower case, such as etoro. It is the first part of every instrument key.
export type VenueId = string;

// An instrument named by its venue and the venue's own id for it, such as etoro:1001. The order
// journal, the risk engine and the trading loop compare instruments only by this key, so two
// venues that happen to use the same id never stand for each other.
export type InstrumentKey = `${string}:${string}`;

const VENUE = /^[a-z][a-z0-9-]{0,31}$/;
// No colon, so a key splits back into its two parts in exactly one way.
const NATIVE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function instrumentKey(venue: VenueId, native: string | number): InstrumentKey {
  const id = typeof native === 'number' && Number.isSafeInteger(native) && native > 0 ? String(native) : native;
  if (typeof venue !== 'string' || !VENUE.test(venue)) throw new TypeError('Invalid venue');
  if (typeof id !== 'string' || !NATIVE.test(id)) throw new TypeError('Invalid instrument id');
  return `${venue}:${id}`;
}

export function parseInstrumentKey(key: unknown): { venue: VenueId; native: string } | null {
  if (typeof key !== 'string') return null;
  const at = key.indexOf(':');
  if (at < 0) return null;
  const venue = key.slice(0, at), native = key.slice(at + 1);
  return VENUE.test(venue) && NATIVE.test(native) ? { venue, native } : null;
}

export const isInstrumentKey = (value: unknown): value is InstrumentKey => parseInstrumentKey(value) !== null;

export const CANDLE_INTERVALS = ['OneMinute', 'FiveMinutes', 'TenMinutes', 'FifteenMinutes', 'ThirtyMinutes', 'OneHour', 'FourHours', 'OneDay', 'OneWeek'] as const;
export type CandleInterval = typeof CANDLE_INTERVALS[number];

export interface Position {
  positionId: number;
  instrument: InstrumentKey | null;
  units: number | null;
  openRate: number | null;
  stopLossRate: number | null;
  takeProfitRate: number | null;
}

export interface HeldOrder {
  orderId: number;
  cents: number;
}

export interface Portfolio {
  // Cash less the money held for open orders, so those holds are already out of it, in US cents.
  cashCents: number;
  // The holds taken out of cashCents, by order number and amount in cents, where the venue names the order.
  heldOrders: HeldOrder[];
  positions: Position[];
  // Optional native account cash metadata when the venue reports cash in a non-USD currency (e.g. GBP ISA).
  cashCurrency?: string;
  cashAvailableNative?: number;
  cashValuationMissing?: boolean;
}

// Whether the venue lets this app buy and sell the stock, and the order sizes it accepts.
// allowOpenPosition, allowEntryOrders, allowedOrderQuantityType and unitsQuantityType keep the
// venue's own answer for display; canOpen and canClose are what the loop acts on.
export interface Eligibility {
  symbol: string;
  instrument: InstrumentKey | null;
  canOpen: boolean;
  canClose: boolean;
  allowOpenPosition: boolean;
  allowEntryOrders: boolean;
  fractionalUnits: boolean;
  maxUnits: number | null;
  minimumCents: number | null;
  allowedOrderQuantityType: string | null;
  unitsQuantityType: string | null;
}

// A long buy at a limit, filled at once or not at all, with its stop and target attached.
export interface OpenOrder {
  symbol: string;
  instrument: InstrumentKey;
  units: number;
  limitRate: number;
  stopLossRate: number;
  takeProfitRate: number;
}

// One execution as the venue reported it: the price in the instrument's quote currency, the units,
// when it executed, the rate that turned the quote currency into US dollars, and the fees and taxes
// charged in US dollars.
export interface Fill {
  price: number;
  units: number;
  at: string;
  conversionRate: number;
  feesUsd: number;
}

// waitingForMarket: the order waits for its exchange to open, which shows the exchange closed.
// fill is absent when the lookup lacks a readable execution; the state still stands.
export type OpenState =
  | { state: 'pending'; waitingForMarket: boolean }
  | { state: 'partial' | 'unknown' }
  | { state: 'rejected' | 'cancelled'; executed: false }
  | { state: 'filled' | 'partial-terminal'; orderId: number; positionId: number; fill?: Fill }
  | { state: 'filled-closed'; orderId?: number; positionId: number; fill?: Fill };

export type CloseState =
  | { state: 'pending' | 'partial' | 'unknown' }
  // The fill is what the close did fill before it ended; an adapter that has none leaves it out.
  | { state: 'terminal-partial'; fill?: Fill }
  | { state: 'rejected' | 'cancelled'; executed: false }
  | { state: 'filled'; positionId: number; remainingUnits: 0 | 1; fill?: Fill };

// What the venue says one buy would cost before it is sent: each charge by the venue's own name for
// it (such as marketSpread or sdrt), as an amount of money in its currency, never a percentage.
export interface CostCharge {
  kind: string;
  amount: number;
  currency: string;
}

export interface CostQuote {
  charges: CostCharge[];
  estimatedCashRequired?: number;
  estimatedCashRequiredCurrency?: string;
}

// Why a position the venue reports closed was closed: at or past its stop loss, at or past its take
// profit, or neither, as when a person closes it in the venue's own app.
export type VenueExit = 'stop-loss' | 'take-profit' | 'other';

// A long position as the venue's own history of closed trades reports it: when and at what rate it
// closed, the stop and target it carried then, and the venue's net result in US dollars after its fees.
// The venue's history lists every closed position, those closed by this app's own orders included.
export interface ClosedPosition {
  positionId: number;
  instrument: InstrumentKey;
  units: number;
  closeRate: number;
  closedAt: string;
  stopLossRate: number | null;
  takeProfitRate: number | null;
  exit: VenueExit;
  netProfitUsd: number;
  feesUsd: number;
}

// Market data stays in the venue's own instrument ids (Native); the loop turns them into instrument
// keys with the adapter's key(). The market store keeps ids as whole numbers in one file for every
// venue and the loop takes BrokerAdapter<number>, so a venue whose ids are not numbers cannot run
// under the loop yet.
export interface Rate<Native = number> {
  instrumentId: Native;
  ask: number;
  bid: number;
  lastExecution: number | null;
  // null when the venue sent no time. A time sent as anything but text becomes '', which no date
  // parser reads, so the quote counts as having a broken time rather than none.
  date: string | null;
}

export interface Candle {
  fromDate: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
}

// The bars of a candles answer, and how many of its bars were dropped as unreadable.
export interface CandleReply {
  bars: Candle[];
  rejected: number;
}

export interface Instrument<Native = number> {
  instrumentId: Native;
  symbol: string;
  displayName: string | null;
  exchangeId: number | null;
  isCurrentlyTradable: boolean | null;
  currentRate: number | null;
}

// What a venue offers as this adapter drives it.
export interface VenueCapabilities {
  assetClasses: readonly ('stock' | 'etf' | 'crypto' | 'fx' | 'commodity' | 'index')[];
  supportsShort: boolean;
  supportsLeverage: boolean;
  // Whether the venue can take fractional units at all; each stock's eligibility still decides.
  supportsFractional: boolean;
  // The smallest position the venue takes in US cents, where it has one floor for every stock;
  // null when only each stock's eligibility says.
  minOrderCents: number | null;
  orderTypes: readonly ('limit-ioc' | 'limit-day' | 'market')[];
  // A stop loss and a take profit sent with the buy itself.
  attachedStops: boolean;
  // The most bars one candles request returns.
  historyBarCap: number;
  // Requests a minute: order writes and eligibility in trading, everything else in data.
  rateBudgets: { trading: number; data: number; costs?: number };
  account: 'paper' | 'real';
}

// What a round trip costs on one market of the venue, in basis points of the traded value unless
// named otherwise. null marks a figure nobody has measured; a cost worked out from it is unknown.
export interface MarketCosts {
  commissionCentsPerOrder: number | null;
  // The full bid-ask spread, crossed half on the buy and half on the sell.
  spreadBps: number | null;
  // A tax charged by law on buys, such as UK stamp duty reserve tax; never stressed, since it is fixed.
  statutoryBuyTaxBps: number;
  // Charged on each currency conversion; a round trip converts twice.
  fxSpreadBps: number | null;
  overnightFinancingBpsPerDay: number;
  // How many days of financing a position held over the weekend is charged on its weekend night.
  weekendMultiplier: number;
}

export interface VenueCostModel {
  markets: Readonly<Record<string, MarketCosts>>;
}

// The cost of one round trip of notionalCents held for nights nights (weekendNights of them over a
// weekend), with the spread, fx and commission multiplied by stress; the statutory tax is charged
// as written. Returns null when the market is unknown or a figure it needs is unmeasured.
export function roundTripCostBps(model: VenueCostModel, market: string, trade: { notionalCents: number; nights?: number; weekendNights?: number; stress?: number }): number | null {
  const costs = Object.hasOwn(model.markets, market) ? model.markets[market] : null;
  const { notionalCents, nights = 0, weekendNights = 0, stress = 1 } = trade;
  if (!costs || !(notionalCents > 0) || !(stress >= 1)) return null;
  if (costs.spreadBps === null || costs.fxSpreadBps === null || costs.commissionCentsPerOrder === null) return null;
  const commissionBps = 2 * costs.commissionCentsPerOrder * 10_000 / notionalCents;
  const financingDays = nights - weekendNights + weekendNights * costs.weekendMultiplier;
  return stress * (costs.spreadBps + 2 * costs.fxSpreadBps + commissionBps) + costs.statutoryBuyTaxBps + financingDays * costs.overnightFinancingBpsPerDay;
}

// The risk engine shapes every buy as a long limit order filled at once or not at all, at leverage
// 1, with its stop and target attached. A venue that cannot take that order cannot be traded.
export function engineOrderSupport(capabilities: VenueCapabilities): string | null {
  if (!capabilities.assetClasses.includes('stock')) return 'The venue trades no stocks';
  if (!capabilities.orderTypes.includes('limit-ioc')) return 'The venue takes no immediate-or-cancel limit orders';
  if (!capabilities.attachedStops) return 'The venue cannot attach a stop and a target to a buy';
  return null;
}

// beforeWrite, when given, runs immediately before the order is written to the venue; a
// NotSentError it throws stops the order with nothing sent. A venue that numbers the order before it sends it
// passes that number, so the caller can save the link between its request and the order before anything leaves.
// A close that must first cancel the position's resting stop and target runs it, with no number, before each
// of those cancels too, so a close the caller would refuse removes no protection.
export interface BrokerAdapter<Native = number> {
  readonly venue: VenueId;
  readonly capabilities: VenueCapabilities;
  readonly costs: VenueCostModel;
  // The key for one of this venue's own ids, and the venue's own id for a key, or null when the key
  // names another venue or no id this venue could have.
  key(native: Native): InstrumentKey;
  native(key: InstrumentKey | null): Native | null;
  portfolio(): Promise<Portfolio>;
  eligibility(symbols: readonly string[]): Promise<Eligibility[]>;
  open(order: OpenOrder, requestId: string, beforeWrite?: (orderId?: number) => void): Promise<{ orderId: number }>;
  lookupOpen(expected: { orderId: number; instrument: InstrumentKey; symbol?: string }): Promise<OpenState>;
  lookupOpenByRequestId?(requestId: string, expected: { instrument: InstrumentKey; symbol?: string }): Promise<OpenState>;
  close(positionId: number, instrument: InstrumentKey, requestId: string, beforeWrite?: (orderId?: number) => void): Promise<{ orderId: number }>;
  lookupClose(orderId: number): Promise<CloseState>;
  // Positions the venue reports closed from the start of since, a UTC calendar date such as
  // 2026-12-04, to now, as far as one read reaches: an adapter may list only part of them, so a
  // position missing from the answer is not thereby shown never to have closed.
  closedPositions(since: string): Promise<ClosedPosition[]>;
  cancel(orderId: number, requestId: string, beforeWrite?: () => void): Promise<{ accepted: true }>;
  editStops(positionId: number, stops: { stopLossRate?: number; takeProfitRate?: number }, requestId: string): Promise<{ accepted: true }>;
  search(symbol: string): Promise<Instrument<Native>[]>;
  instruments(ids: readonly Native[]): Promise<Record<string, unknown>[]>;
  rates(ids: readonly Native[]): Promise<Rate<Native>[]>;
  candles(id: Native, interval: CandleInterval, count: number): Promise<CandleReply>;
  // What the venue says a buy would cost, where it answers that before an order; absent otherwise.
  quoteCosts?(order: OpenOrder): Promise<CostQuote>;
  // Read-only spot FX quote for valuation (e.g. GBPUSD), where the venue supports an allowlisted FX read.
  fxRate?(pair: 'GBPUSD'): Promise<number | null>;
}
