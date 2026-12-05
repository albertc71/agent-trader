import { routes } from './routes.ts';
import type { CandleInterval } from './routes.ts';
import { BrokerUnconfirmedError, NotSentError } from './transport.ts';
import type { Credentials, Send } from './transport.ts';
import { decimalCents } from '../money.ts';

export interface Vault {
  read(): Promise<Credentials>;
  write(): Promise<Credentials>;
}

// eToro's reference spells these USD, Both or Units, and FractionalUnits; the live Demo
// eligibility service answered usd, all and fractional. Both spellings mean the same thing.
const UNIT_ORDER_QUANTITY_TYPES = ['both', 'units', 'all'];
const FRACTIONAL_UNIT_TYPES = ['fractionalunits', 'fractional'];
const lower = (value: unknown) => typeof value === 'string' ? value.toLowerCase() : null;
const positiveInt = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const positiveNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;
const record = (value: unknown): Record<string, any> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : null;

// Order status ids from eToro's order lookups.
const PENDING = [1, 2, 6, 11];
const FILLED = 3;
const PARTIAL = 5;
const REJECTED = 4;
const CANCELLED = [7, 8];
const TERMINAL = [9, 10];

// eToro's portfolio reference examples spell the holding id positionId, while its schema and the
// live Demo portfolio spell it positionID.
const holdingId = (position: Record<string, any>) => position.positionID !== undefined ? position.positionID : position.positionId;
const instrumentOf = (value: Record<string, any>) => value.instrumentID !== undefined ? value.instrumentID : value.instrumentId;
const optionalRate = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : null;

export interface Position {
  positionId: number;
  instrumentId: number | null;
  units: number | null;
  openRate: number | null;
  stopLossRate: number | null;
  takeProfitRate: number | null;
}

export interface Portfolio {
  // Credit less the money held for open orders, so those holds are already out of it.
  cashCents: number;
  // The holds taken out of cashCents, by order number and amount in cents, where eToro names the order.
  heldOrders: HeldOrder[];
  positions: Position[];
}

export interface HeldOrder {
  orderId: number;
  cents: number;
}

// eToro spells an order's number orderID in its portfolio schema and orderId in order answers.
const orderNumber = (order: Record<string, any>): number | null => positiveInt(order.orderID) ? order.orderID : positiveInt(order.orderId) ? order.orderId : null;

function availableCash(portfolio: Record<string, any>): { cashCents: number; heldOrders: HeldOrder[] } {
  if (!Array.isArray(portfolio.ordersForOpen) || !Array.isArray(portfolio.orders)) throw new TypeError('Incomplete portfolio');
  let result = decimalCents(portfolio.credit);
  const heldOrders: HeldOrder[] = [];
  const hold = (order: Record<string, any>) => {
    const cents = decimalCents(order.amount, true);
    result -= cents;
    const orderId = orderNumber(order);
    if (orderId !== null) heldOrders.push({ orderId, cents });
  };
  for (const order of portfolio.ordersForOpen) {
    if (!record(order) || !Number.isSafeInteger(order.mirrorId) || order.mirrorId < 0) throw new TypeError('Incomplete order');
    // A mirrorId other than 0 belongs to a copy-trading allocation, whose money is already set aside.
    if (order.mirrorId === 0) hold(order);
  }
  for (const order of portfolio.orders) {
    if (!record(order)) throw new TypeError('Incomplete order');
    hold(order);
  }
  if (!Number.isSafeInteger(result)) throw new TypeError('Invalid available cash');
  return { cashCents: result, heldOrders };
}

export function parsePortfolio(response: unknown): Portfolio {
  const portfolio = record(record(response)?.clientPortfolio);
  if (!portfolio || !Array.isArray(portfolio.positions)) throw new TypeError('Incomplete portfolio');
  const positions = portfolio.positions.map((item: unknown) => {
    const position = record(item);
    if (!position) throw new TypeError('Incomplete position');
    const positionId = holdingId(position);
    if (!positiveInt(positionId)) throw new TypeError('Incomplete position');
    const instrumentId = instrumentOf(position);
    return { positionId, instrumentId: positiveInt(instrumentId) ? instrumentId : null, units: optionalRate(position.units),
      openRate: optionalRate(position.openRate), stopLossRate: optionalRate(position.stopLossRate), takeProfitRate: optionalRate(position.takeProfitRate) };
  });
  if (new Set(positions.map(position => position.positionId)).size !== positions.length) throw new TypeError('Duplicate position');
  return { ...availableCash(portfolio), positions };
}

export interface Eligibility {
  symbol: string;
  instrumentId: number | null;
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

function parseEligibility(symbol: string, item: Record<string, any> | null): Eligibility {
  const none: Eligibility = { symbol, instrumentId: null, canOpen: false, canClose: false, allowOpenPosition: false, allowEntryOrders: false,
    fractionalUnits: false, maxUnits: null, minimumCents: null, allowedOrderQuantityType: null, unitsQuantityType: null };
  if (!item || !positiveInt(item.instrumentId)) return none;
  const configs = Array.isArray(item.leverageConfigs) ? item.leverageConfigs.filter((entry: Record<string, any>) => record(entry) &&
    lower(entry.settlementType) === 'real' && lower(entry.direction) === 'long' &&
    Array.isArray(entry.leverageValues) && entry.leverageValues.includes(1) && entry.isPotential === false) : [];
  const config = configs.length === 1 ? configs[0] : null;
  const minimum = config && positiveNumber(config.minPositionAmount) && positiveNumber(item.minPositionExposure)
    ? decimalCents(Math.max(config.minPositionAmount, item.minPositionExposure), true) : null;
  const unitOrders = UNIT_ORDER_QUANTITY_TYPES.includes(lower(item.allowedOrderQuantityType) ?? '');
  // requiresW8Ben is not checked: eToro defines it as whether the instrument needs the form, and it
  // stays true for AAPL after the account's form is signed. eToro enforces the form when an order arrives.
  return {
    symbol,
    instrumentId: item.instrumentId,
    canOpen: item.allowOpenPosition === true && item.allowEntryOrders === true && unitOrders && positiveNumber(item.maxUnitsPerOrder) && minimum !== null,
    canClose: item.allowClosePosition === true,
    allowOpenPosition: item.allowOpenPosition === true,
    allowEntryOrders: item.allowEntryOrders === true,
    fractionalUnits: FRACTIONAL_UNIT_TYPES.includes(lower(item.unitsQuantityType) ?? ''),
    maxUnits: positiveNumber(item.maxUnitsPerOrder) ? item.maxUnitsPerOrder : null,
    minimumCents: minimum,
    allowedOrderQuantityType: typeof item.allowedOrderQuantityType === 'string' ? item.allowedOrderQuantityType : null,
    unitsQuantityType: typeof item.unitsQuantityType === 'string' ? item.unitsQuantityType : null,
  };
}

export interface OpenOrder {
  symbol: string;
  instrumentId: number;
  units: number;
  limitRate: number;
  stopLossRate: number;
  takeProfitRate: number;
}

// statusId 11 is eToro's WaitingForMarket: the order waits for its exchange to open.
export type OpenState =
  | { state: 'pending'; statusId?: number }
  | { state: 'partial' | 'unknown' }
  | { state: 'rejected' | 'cancelled'; executed: false }
  | { state: 'filled' | 'partial-terminal'; orderId: number; positionId: number }
  | { state: 'filled-closed'; positionId: number };

export type CloseState =
  | { state: 'pending' | 'partial' | 'terminal-partial' | 'unknown' }
  | { state: 'rejected' | 'cancelled'; executed: false }
  | { state: 'filled'; positionId: number; remainingUnits: 0 | 1 };

export interface Rate {
  instrumentId: number;
  ask: number;
  bid: number;
  lastExecution: number | null;
  // null when eToro sent no time. A time sent as anything but text becomes '', which no date parser
  // reads, so the quote counts as having a broken time rather than none.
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

export interface Instrument {
  instrumentId: number;
  symbol: string;
  displayName: string | null;
  exchangeId: number | null;
  isOpen: boolean | null;
  isExchangeOpen: boolean | null;
  currentRate: number | null;
}

export function createEtoroBroker({ send, vault }: { send: Send; vault: Vault }) {
  // Orders use only the Demo Write pair. A failure to read it happens before anything is sent.
  async function writeCredentials(): Promise<Credentials> {
    try { return await vault.write(); } catch { throw new NotSentError('Demo write credentials unavailable'); }
  }

  async function portfolio(): Promise<Portfolio> {
    return parsePortfolio(await send({ ...routes.portfolio(), credentials: await vault.read() }));
  }

  async function eligibility(symbols: readonly string[]): Promise<Eligibility[]> {
    if (!Array.isArray(symbols) || symbols.length === 0) throw new TypeError('Symbols required');
    const result = record(await send({ ...routes.eligibility(), body: { symbols, currency: 'USD' }, credentials: await vault.read() }));
    if (!result || lower(result.currency) !== 'usd' || !Array.isArray(result.eligibilities)) throw new TypeError('Incomplete eligibility');
    // A symbol missing from the answer, or answered twice, is not eligible.
    return symbols.map(symbol => {
      const matches = result.eligibilities.filter((item: unknown) => lower(record(item)?.symbol) === symbol.toLowerCase());
      return parseEligibility(symbol, matches.length === 1 ? record(matches[0]) : null);
    });
  }

  // beforeWrite, when given, runs immediately before the order is written to eToro; see SendInput.
  async function open(order: OpenOrder, requestId: string, beforeWrite?: () => void): Promise<{ orderId: number }> {
    if (!order || typeof order.symbol !== 'string' || !positiveInt(order.instrumentId) || !positiveNumber(order.units) || !positiveNumber(order.limitRate) ||
        !positiveNumber(order.stopLossRate) || !positiveNumber(order.takeProfitRate) ||
        !(order.stopLossRate < order.limitRate && order.limitRate < order.takeProfitRate)) throw new NotSentError('Invalid open order');
    const credentials = await writeCredentials();
    const response = record(await send({ ...routes.open(), credentials, requestId, beforeWrite, body: {
      action: 'open', transaction: 'buy', instrumentId: order.instrumentId, settlementType: 'real', orderType: 'limitIOC', leverage: 1,
      units: order.units, limitRate: order.limitRate, orderCurrency: 'usd', stopLossRate: order.stopLossRate, takeProfitRate: order.takeProfitRate,
      stopLossType: 'fixed',
    } }));
    if (!response || !positiveInt(response.orderId)) throw new BrokerUnconfirmedError('accepted without an order number');
    return { orderId: response.orderId };
  }

  async function lookupOpen(expected: { orderId: number; instrumentId: number; symbol?: string }): Promise<OpenState> {
    const response = record(await send({ ...routes.openLookup(expected.orderId), credentials: await vault.read() }));
    if (!response || response.orderId !== expected.orderId) return { state: 'unknown' };
    const id = record(response.status)?.id;
    const executions = response.positionExecutions;
    if (PENDING.includes(id)) return { state: 'pending', statusId: id };
    if ((id === REJECTED || CANCELLED.includes(id)) && Array.isArray(executions) && executions.length === 0) return { state: id === REJECTED ? 'rejected' : 'cancelled', executed: false };
    if (id === PARTIAL) return { state: 'partial' };
    const asset = record(response.asset);
    if (![FILLED, ...TERMINAL].includes(id) || response.action !== 'open' || response.transaction !== 'buy' || !asset ||
        asset.instrumentId !== expected.instrumentId || (expected.symbol !== undefined && lower(asset.symbol) !== expected.symbol.toLowerCase()) ||
        lower(asset.currency) !== 'usd' || asset.side !== 'long' || lower(asset.settlementType) !== 'real' || asset.leverage !== 1 ||
        !Array.isArray(executions) || executions.length !== 1) return { state: 'unknown' };
    const execution = record(executions[0]);
    const positionId = execution && holdingId(execution);
    if (!execution || !positiveInt(positionId) || !positiveInt(record(execution.openingData)?.orderId)) return { state: 'unknown' };
    // After a full close in Virtual Portfolio, the live Demo lookup turned the state to closed but kept
    // remainingUnits at the units opened, so the closed state alone marks the position closed.
    if (execution.state === 'closed') return { state: 'filled-closed', positionId };
    if (execution.state !== 'open' || !positiveNumber(execution.remainingUnits)) return { state: 'unknown' };
    return { state: id === FILLED ? 'filled' : 'partial-terminal', orderId: response.orderId, positionId };
  }

  async function close(positionId: number, instrumentId: number, requestId: string, beforeWrite?: () => void): Promise<{ orderId: number }> {
    if (!positiveInt(positionId) || !positiveInt(instrumentId)) throw new NotSentError('Invalid close');
    const credentials = await writeCredentials();
    const response = record(await send({ ...routes.close(positionId), credentials, requestId, beforeWrite, body: { InstrumentID: instrumentId } }));
    const orderId = record(response?.orderForClose)?.orderID;
    if (!positiveInt(orderId)) throw new BrokerUnconfirmedError('close accepted without an order number');
    return { orderId };
  }

  async function lookupClose(orderId: number): Promise<CloseState> {
    const credentials = await vault.read();
    const response = record(await send({ ...routes.closeLookup(orderId), credentials }));
    if (!response || response.orderID !== orderId) return { state: 'unknown' };
    const id = response.statusID;
    if ((id === REJECTED || CANCELLED.includes(id)) && Array.isArray(response.positions) && response.positions.length === 0) return { state: id === REJECTED ? 'rejected' : 'cancelled', executed: false };
    if (PENDING.includes(id)) return { state: 'pending' };
    if (id === PARTIAL) return { state: 'partial' };
    if (TERMINAL.includes(id)) return { state: 'terminal-partial' };
    if (id !== FILLED || !Array.isArray(response.positions) || response.positions.length !== 1) return { state: 'unknown' };
    const execution = record(response.positions[0]);
    const positionId = execution && holdingId(execution);
    if (!execution || !positiveInt(positionId) || !positiveNumber(execution.units) || !positiveNumber(execution.rate) ||
        typeof execution.occurred !== 'string' || !Number.isFinite(Date.parse(execution.occurred))) return { state: 'unknown' };
    const remains = (await portfolio()).positions.some(position => position.positionId === positionId);
    return { state: 'filled', positionId, remainingUnits: remains ? 1 : 0 };
  }

  // eToro's 200 confirms the cancel was accepted, not that the order was cancelled; the order's own
  // lookup settles that.
  async function cancel(orderId: number, requestId: string): Promise<{ accepted: true }> {
    if (!positiveInt(orderId)) throw new NotSentError('Invalid cancel');
    const credentials = await writeCredentials();
    await send({ ...routes.cancel(orderId), credentials, requestId });
    return { accepted: true };
  }

  // eToro's 202 confirms the edit was accepted, not applied; the portfolio's position settles that.
  async function editStops(positionId: number, stops: { stopLossRate?: number; takeProfitRate?: number }, requestId: string): Promise<{ accepted: true }> {
    const body: Record<string, unknown> = {};
    if (stops.stopLossRate !== undefined) { if (!positiveNumber(stops.stopLossRate)) throw new NotSentError('Invalid stop'); body.stopLossRate = stops.stopLossRate; body.stopLossType = 'fixed'; }
    if (stops.takeProfitRate !== undefined) { if (!positiveNumber(stops.takeProfitRate)) throw new NotSentError('Invalid target'); body.takeProfitRate = stops.takeProfitRate; }
    if (!positiveInt(positionId) || Object.keys(body).length === 0) throw new NotSentError('Invalid stop edit');
    const credentials = await writeCredentials();
    await send({ ...routes.editPosition(positionId), credentials, requestId, body });
    return { accepted: true };
  }

  async function search(symbol: string): Promise<Instrument[]> {
    const response = record(await send({ ...routes.search(symbol, ['instrumentId', 'internalSymbolFull', 'displayname', 'exchangeID', 'isOpen', 'isExchangeOpen', 'currentRate']), credentials: await vault.read() }));
    if (!response || !Array.isArray(response.items)) throw new TypeError('Incomplete search');
    return response.items.map(record).filter((item): item is Record<string, any> => !!item && positiveInt(instrumentOf(item)) &&
      lower(item.internalSymbolFull) === symbol.toLowerCase()).map(item => ({
      instrumentId: instrumentOf(item), symbol: item.internalSymbolFull, displayName: typeof item.displayname === 'string' ? item.displayname : null,
      exchangeId: positiveInt(item.exchangeID) ? item.exchangeID : null, isOpen: typeof item.isOpen === 'boolean' ? item.isOpen : null,
      isExchangeOpen: typeof item.isExchangeOpen === 'boolean' ? item.isExchangeOpen : null, currentRate: optionalRate(item.currentRate) }));
  }

  async function instruments(ids: readonly number[]): Promise<Record<string, unknown>[]> {
    const response = record(await send({ ...routes.instruments(ids), credentials: await vault.read() }));
    if (!response || !Array.isArray(response.instrumentDisplayDatas)) throw new TypeError('Incomplete instruments');
    return response.instrumentDisplayDatas.map(record).filter((item): item is Record<string, any> => !!item && positiveInt(instrumentOf(item))).map(item => ({
      instrumentId: instrumentOf(item), symbol: item.symbolFull ?? null, displayName: item.instrumentDisplayName ?? null,
      exchangeId: item.exchangeID ?? null, instrumentTypeId: item.instrumentTypeID ?? null, priceSource: item.priceSource ?? null }));
  }

  async function rates(ids: readonly number[]): Promise<Rate[]> {
    const response = record(await send({ ...routes.rates(ids), credentials: await vault.read() }));
    if (!response || !Array.isArray(response.rates)) throw new TypeError('Incomplete rates');
    return response.rates.map(record).filter((item): item is Record<string, any> => !!item && positiveInt(instrumentOf(item)) &&
      positiveNumber(item.ask) && positiveNumber(item.bid)).map(item => ({
      instrumentId: instrumentOf(item), ask: item.ask, bid: item.bid, lastExecution: optionalRate(item.lastExecution),
      date: item.date === undefined || item.date === null ? null : typeof item.date === 'string' ? item.date : '' }));
  }

  async function candles(instrumentId: number, interval: CandleInterval, count: number): Promise<CandleReply> {
    const response = record(await send({ ...routes.candles(instrumentId, interval, count), credentials: await vault.read() }));
    if (!response || !Array.isArray(response.candles)) throw new TypeError('Incomplete candles');
    const group = response.candles.map(record).find(item => item && instrumentOf(item) === instrumentId);
    if (!group || !Array.isArray(group.candles)) return { bars: [], rejected: 0 };
    const readable = group.candles.map(record).filter((item): item is Record<string, any> => !!item && typeof item.fromDate === 'string' && Number.isFinite(Date.parse(item.fromDate)) &&
      [item.open, item.high, item.low, item.close].every(positiveNumber)).map(item => ({
      fromDate: item.fromDate, open: item.open, high: item.high, low: item.low, close: item.close, volume: optionalRate(item.volume) }));
    return { bars: readable, rejected: group.candles.length - readable.length };
  }

  return { portfolio, eligibility, open, lookupOpen, close, lookupClose, cancel, editStops, search, instruments, rates, candles };
}

export type EtoroBroker = ReturnType<typeof createEtoroBroker>;
