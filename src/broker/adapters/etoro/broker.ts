// The eToro adapter: it reads eToro's answers into the broker-neutral shapes of adapter.ts and
// sends orders only through its account's routes in routes.ts, reads with the Read key pair and
// orders with the Write pair.
import { routesFor } from './routes.ts';
import type { Credentials, Send } from './transport.ts';
import { etoroInstrumentId, etoroKey, etoroVenue } from './venue.ts';
import type { BrokerAdapter, CandleInterval, CandleReply, ClosedPosition, CloseState, CostQuote, Eligibility, Fill, HeldOrder, Instrument, InstrumentKey, OpenOrder, OpenState, Portfolio, Rate, VenueExit } from '../../adapter.ts';
import type { Environment } from '../../../environment.ts';
import { BrokerUnconfirmedError, NotSentError } from '../../errors.ts';
import { decimalCents } from '../../../money.ts';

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
// 12 is PendingTriggeredRate in eToro's Real order lookup: its trigger rate was reached and the
// order is still being worked, so it is pending, never a reason to send it again.
const PENDING = [1, 2, 6, 11, 12];
const FILLED = 3;
const PARTIAL = 5;
const REJECTED = 4;
const CANCELLED = [7, 8];
const TERMINAL = [9, 10];
// WaitingForMarket: the order waits for its exchange to open.
export const WAITING_FOR_MARKET = 11;

const unconfirmed = (reason: string) => new BrokerUnconfirmedError(reason, 'eToro');

// eToro's portfolio reference examples spell the holding id positionId, while its schema and the
// live Demo portfolio spell it positionID.
const holdingId = (position: Record<string, any>) => position.positionID !== undefined ? position.positionID : position.positionId;
const instrumentOf = (value: Record<string, any>) => value.instrumentID !== undefined ? value.instrumentID : value.instrumentId;
// eToro's portfolio schema spells the copy-trading id mirrorID and its examples mirrorId.
const mirrorOf = (value: Record<string, any>) => value.mirrorID !== undefined ? value.mirrorID : value.mirrorId;
const optionalRate = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : null;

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
    const mirrorId = record(order) ? mirrorOf(order) : undefined;
    if (!Number.isSafeInteger(mirrorId) || (mirrorId as number) < 0) throw new TypeError('Incomplete order');
    // A mirror id other than 0 belongs to a copy-trading allocation, whose money is already set aside.
    if (mirrorId === 0) hold(order);
  }
  for (const order of portfolio.orders) {
    if (!record(order)) throw new TypeError('Incomplete order');
    hold(order);
  }
  if (!Number.isSafeInteger(result)) throw new TypeError('Invalid available cash');
  return { cashCents: result, heldOrders };
}

// A Real account can hold what this app never opened, such as positions the person opened by hand.
// The Real engine trades only positions its journal recorded by number, so a holding it cannot read
// is none of its own and is left out instead of stopping every tick; a Demo read refuses it as before.
export function parsePortfolio(response: unknown, environment: Environment = 'demo'): Portfolio {
  const portfolio = record(record(response)?.clientPortfolio);
  if (!portfolio || !Array.isArray(portfolio.positions)) throw new TypeError('Incomplete portfolio');
  const readable = environment === 'real' ? portfolio.positions.filter((item: unknown) => positiveInt(record(item) && holdingId(record(item)!))) : portfolio.positions;
  const positions = readable.map((item: unknown) => {
    const position = record(item);
    if (!position) throw new TypeError('Incomplete position');
    const positionId = holdingId(position);
    if (!positiveInt(positionId)) throw new TypeError('Incomplete position');
    const instrumentId = instrumentOf(position);
    return { positionId, instrument: positiveInt(instrumentId) ? etoroKey(instrumentId) : null, units: optionalRate(position.units),
      openRate: optionalRate(position.openRate), stopLossRate: optionalRate(position.stopLossRate), takeProfitRate: optionalRate(position.takeProfitRate) };
  });
  if (new Set(positions.map(position => position.positionId)).size !== positions.length) throw new TypeError('Duplicate position');
  return { ...availableCash(portfolio), positions };
}

// allowEntryOrders is eToro's flag for whether an open order may be sent while the market is closed.
// A Demo engine keeps requiring it, as it always has; a Real engine buys only in the regular session,
// so the flag says nothing about whether it may buy and is not required there.
function parseEligibility(symbol: string, item: Record<string, any> | null, environment: Environment = 'demo'): Eligibility {
  const none: Eligibility = { symbol, instrument: null, canOpen: false, canClose: false, allowOpenPosition: false, allowEntryOrders: false,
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
    instrument: etoroKey(item.instrumentId),
    canOpen: item.allowOpenPosition === true && (environment === 'real' || item.allowEntryOrders === true) && unitOrders && positiveNumber(item.maxUnitsPerOrder) && minimum !== null,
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

const time = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));
const charge = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;

// The opening execution of an open order's lookup, as the live Demo lookup of 4 Dec 2026 sent it:
// openingData.avgPrice, units, executionTime, avgConversionRate, fees and taxes.
function openingFill(execution: Record<string, any>): Fill | undefined {
  const opening = record(execution.openingData);
  if (!opening || !positiveNumber(opening.avgPrice) || !positiveNumber(opening.units) || !time(opening.executionTime) ||
      !positiveNumber(opening.avgConversionRate)) return undefined;
  return { price: opening.avgPrice, units: opening.units, at: opening.executionTime, conversionRate: opening.avgConversionRate,
    feesUsd: charge(opening.fees) + charge(opening.taxes) };
}

// What an open order's lookup answer says, before any portfolio read.
export function parseOpenLookup(answer: unknown, expected: { orderId: number; instrumentId: number; symbol?: string }): OpenState {
  const response = record(answer);
  if (!response || response.orderId !== expected.orderId) return { state: 'unknown' };
  const id = record(response.status)?.id;
  const executions = response.positionExecutions;
  if (PENDING.includes(id)) return { state: 'pending', waitingForMarket: id === WAITING_FOR_MARKET };
  if ((id === REJECTED || CANCELLED.includes(id)) && Array.isArray(executions) && executions.length === 0) return { state: id === REJECTED ? 'rejected' : 'cancelled', executed: false };
  if (id === PARTIAL) return { state: 'partial' };
  const asset = record(response.asset);
  // asset.currency is the stock's quote currency, not the order's, so it is not checked: the live
  // Demo lookup of a London buy on 7 Dec 2026 named GBX (pence), and a fill keeps its price in that
  // unit with eToro's rate to dollars, as Fill says.
  if (![FILLED, ...TERMINAL].includes(id) || response.action !== 'open' || response.transaction !== 'buy' || !asset ||
      asset.instrumentId !== expected.instrumentId || (expected.symbol !== undefined && lower(asset.symbol) !== expected.symbol.toLowerCase()) ||
      asset.side !== 'long' || lower(asset.settlementType) !== 'real' || asset.leverage !== 1 ||
      !Array.isArray(executions) || executions.length !== 1) return { state: 'unknown' };
  const execution = record(executions[0]);
  const positionId = execution && holdingId(execution);
  if (!execution || !positiveInt(positionId) || !positiveInt(record(execution.openingData)?.orderId)) return { state: 'unknown' };
  const fill = openingFill(execution);
  // After a full close in Virtual Portfolio, the live Demo lookup turned the state to closed but kept
  // remainingUnits at the units opened, so the closed state alone marks the position closed.
  if (execution.state === 'closed') return fill ? { state: 'filled-closed', positionId, fill } : { state: 'filled-closed', positionId };
  if (execution.state !== 'open' || !positiveNumber(execution.remainingUnits)) return { state: 'unknown' };
  const state = id === FILLED ? 'filled' : 'partial-terminal';
  return fill ? { state, orderId: response.orderId, positionId, fill } : { state, orderId: response.orderId, positionId };
}

// What a close order's lookup answer says; a filled close still needs a portfolio read to tell
// whether units remain, so remainingUnits here is 0 and the caller corrects it.
export function parseCloseLookup(answer: unknown, orderId: number): CloseState {
  const response = record(answer);
  if (!response || response.orderID !== orderId) return { state: 'unknown' };
  const id = response.statusID;
  if ((id === REJECTED || CANCELLED.includes(id)) && Array.isArray(response.positions) && response.positions.length === 0) return { state: id === REJECTED ? 'rejected' : 'cancelled', executed: false };
  if (PENDING.includes(id)) return { state: 'pending' };
  if (id === PARTIAL) return { state: 'partial' };
  if (TERMINAL.includes(id)) return { state: 'terminal-partial' };
  if (id !== FILLED || !Array.isArray(response.positions) || response.positions.length !== 1) return { state: 'unknown' };
  const execution = record(response.positions[0]);
  const positionId = execution && holdingId(execution);
  if (!execution || !positiveInt(positionId) || !positiveNumber(execution.units) || !positiveNumber(execution.rate) || !time(execution.occurred)) return { state: 'unknown' };
  // The live close lookup sent conversionRate and no fees; without a rate the US dollar value is unknown.
  if (!positiveNumber(execution.conversionRate)) return { state: 'filled', positionId, remainingUnits: 0 };
  return { state: 'filled', positionId, remainingUnits: 0,
    fill: { price: execution.rate, units: execution.units, at: execution.occurred, conversionRate: execution.conversionRate, feesUsd: 0 } };
}

// eToro's closed-trade history, each trade in the field spellings its reference documents. A trade
// is read on the fields the journal records or matches by - positionId, instrumentId, isBuy,
// leverage, units, closeRate, closeTimestamp and netProfit - with stopLossRate, takeProfitRate and
// fees read when present. Only real, unleveraged long trades are read, the only kind this adapter
// opens; a trade missing any required field is left out. rows counts every trade in the answer,
// read or not.
export function parseTradeHistory(answer: unknown): { trades: ClosedPosition[]; rows: number } {
  // A stop of 0.0001 or under and a target of 0 are eToro's placeholders, as every row of its live
  // Demo history of 7 Dec 2026 shows, not rates a stock trades at: they read as no stop and no target.
  const NO_STOP_RATE = 0.0001;
  if (!Array.isArray(answer)) throw new TypeError('Incomplete trade history');
  const trades: ClosedPosition[] = [];
  for (const item of answer) {
    const trade = record(item);
    if (!trade) continue;
    const positionId = holdingId(trade);
    const instrumentId = instrumentOf(trade);
    if (!positiveInt(positionId) || !positiveInt(instrumentId) || trade.isBuy !== true || trade.leverage !== 1 ||
        !positiveNumber(trade.units) || !positiveNumber(trade.closeRate) || !time(trade.closeTimestamp) ||
        typeof trade.netProfit !== 'number' || !Number.isFinite(trade.netProfit)) continue;
    const stopLossRate = positiveNumber(trade.stopLossRate) && trade.stopLossRate > NO_STOP_RATE ? trade.stopLossRate : null;
    const takeProfitRate = positiveNumber(trade.takeProfitRate) ? trade.takeProfitRate : null;
    trades.push({ positionId, instrument: etoroKey(instrumentId), units: trade.units, closeRate: trade.closeRate,
      closedAt: trade.closeTimestamp, stopLossRate, takeProfitRate, exit: venueExit(trade.closeRate, stopLossRate, takeProfitRate),
      netProfitUsd: trade.netProfit, feesUsd: charge(trade.fees) });
  }
  return { trades, rows: answer.length };
}

// eToro's history names no reason for a close. A stop loss sells at its rate or worse and a take
// profit at its rate or better, so a long trade closed at or under its stop was stopped out, at or
// over its target took profit, and anywhere between was closed some other way.
export function venueExit(closeRate: number, stopLossRate: number | null, takeProfitRate: number | null): VenueExit {
  if (stopLossRate !== null && closeRate <= stopLossRate) return 'stop-loss';
  if (takeProfitRate !== null && closeRate >= takeProfitRate) return 'take-profit';
  return 'other';
}

// History is read 100 trades a page, at most 10 pages a read, so one read lists at most 1,000
// closed trades from minDate; a position past them is not read and keeps waiting in the journal.
export const HISTORY_PAGE_SIZE = 100;
export const HISTORY_MAX_PAGES = 10;

// eToro keeps a portfolio answer for 10 seconds, so a position closed moments ago can still be
// listed. Within this long of a close's execution a listed position reads as the close still
// pending, not as units left; after it, a listed position is units left.
export const PORTFOLIO_CACHE_GRACE_MS = 15_000;

// The charge kinds eToro's costs answer names, all in money of their stated currency.
const COST_KINDS = ['markup', 'marketSpread', 'transactionFee', 'overnightFee', 'overWeekendFee', 'sdrt'];

export function parseCostQuote(answer: unknown, instrumentId: number): CostQuote {
  const response = record(answer);
  if (!response || response.instrumentId !== instrumentId || !Array.isArray(response.costs)) throw new TypeError('Incomplete costs');
  const charges = response.costs.map((item: unknown) => {
    const cost = record(item);
    if (!cost || typeof cost.costType !== 'string' || !COST_KINDS.includes(cost.costType) ||
        typeof cost.value !== 'number' || !Number.isFinite(cost.value) || cost.value < 0 ||
        typeof cost.currency !== 'string' || !cost.currency) throw new TypeError('Incomplete costs');
    return { kind: cost.costType, amount: cost.value, currency: cost.currency };
  });
  return { charges };
}

interface BrokerOptions {
  send: Send;
  vault: Vault;
  // The account this broker's routes reach; the transport behind send must be built for the same one.
  environment?: Environment;
  now?: () => number;
}

export function createEtoroBroker({ send, vault, environment = 'demo', now = Date.now }: BrokerOptions): BrokerAdapter<number> {
  const routes = routesFor(environment);
  const label = environment === 'real' ? 'Real' : 'Demo';
  // Orders use only this account's Write pair. A failure to read it happens before anything is sent.
  async function writeCredentials(): Promise<Credentials> {
    try { return await vault.write(); } catch { throw new NotSentError(`${label} write credentials unavailable`); }
  }

  // An order for an instrument of another venue is refused before any key is read or anything sent.
  function ownId(key: InstrumentKey): number {
    const id = etoroInstrumentId(key);
    if (id === null) throw new NotSentError(`${String(key)} is not an eToro instrument`);
    return id;
  }

  async function portfolio(): Promise<Portfolio> {
    return parsePortfolio(await send({ ...routes.portfolio(), credentials: await vault.read() }), environment);
  }

  async function eligibility(symbols: readonly string[]): Promise<Eligibility[]> {
    if (!Array.isArray(symbols) || symbols.length === 0) throw new TypeError('Symbols required');
    const result = record(await send({ ...routes.eligibility(), body: { symbols, currency: 'USD' }, credentials: await vault.read() }));
    if (!result || lower(result.currency) !== 'usd' || !Array.isArray(result.eligibilities)) throw new TypeError('Incomplete eligibility');
    // A symbol missing from the answer, or answered twice, is not eligible.
    return symbols.map(symbol => {
      const matches = result.eligibilities.filter((item: unknown) => lower(record(item)?.symbol) === symbol.toLowerCase());
      return parseEligibility(symbol, matches.length === 1 ? record(matches[0]) : null, environment);
    });
  }

  // beforeWrite, when given, runs immediately before the order is written to eToro; see SendInput.
  async function open(order: OpenOrder, requestId: string, beforeWrite?: () => void): Promise<{ orderId: number }> {
    if (!order || typeof order.symbol !== 'string' || !positiveNumber(order.units) || !positiveNumber(order.limitRate) ||
        !positiveNumber(order.stopLossRate) || !positiveNumber(order.takeProfitRate) ||
        !(order.stopLossRate < order.limitRate && order.limitRate < order.takeProfitRate)) throw new NotSentError('Invalid open order');
    const instrumentId = ownId(order.instrument);
    const credentials = await writeCredentials();
    const response = record(await send({ ...routes.open(), credentials, requestId, beforeWrite, body: {
      action: 'open', transaction: 'buy', instrumentId, settlementType: 'real', orderType: 'limitIOC', leverage: 1,
      units: order.units, limitRate: order.limitRate, orderCurrency: 'usd', stopLossRate: order.stopLossRate, takeProfitRate: order.takeProfitRate,
      stopLossType: 'fixed',
    } }));
    if (!response || !positiveInt(response.orderId)) throw unconfirmed('accepted without an order number');
    return { orderId: response.orderId };
  }

  async function lookupOpen(expected: { orderId: number; instrument: InstrumentKey; symbol?: string }): Promise<OpenState> {
    const instrumentId = etoroInstrumentId(expected.instrument);
    if (instrumentId === null) return { state: 'unknown' };
    return parseOpenLookup(await send({ ...routes.openLookup(expected.orderId), credentials: await vault.read() }), { ...expected, instrumentId });
  }

  async function close(positionId: number, instrument: InstrumentKey, requestId: string, beforeWrite?: () => void): Promise<{ orderId: number }> {
    if (!positiveInt(positionId)) throw new NotSentError('Invalid close');
    const instrumentId = ownId(instrument);
    const credentials = await writeCredentials();
    // eToro's Demo close takes InstrumentID and its Real close InstrumentId.
    const body = environment === 'real' ? { InstrumentId: instrumentId } : { InstrumentID: instrumentId };
    const response = record(await send({ ...routes.close(positionId), credentials, requestId, beforeWrite, body }));
    const orderId = record(response?.orderForClose)?.orderID;
    if (!positiveInt(orderId)) throw unconfirmed('close accepted without an order number');
    return { orderId };
  }

  async function lookupClose(orderId: number): Promise<CloseState> {
    const credentials = await vault.read();
    const answer = await send({ ...routes.closeLookup(orderId), credentials });
    const parsed = parseCloseLookup(answer, orderId);
    if (parsed.state !== 'filled') return parsed;
    const remains = (await portfolio()).positions.some(position => position.positionId === parsed.positionId);
    if (!remains) return { ...parsed, remainingUnits: 0 };
    // A filled answer always carries its execution time; parseCloseLookup checked it.
    const executed = Date.parse(record(record(answer)!.positions[0])!.occurred);
    if (now() - executed < PORTFOLIO_CACHE_GRACE_MS) return { state: 'pending' };
    return { ...parsed, remainingUnits: 1 };
  }

  async function quoteCosts(order: OpenOrder): Promise<CostQuote> {
    if (!routes.costs) throw new NotSentError(`${label} costs are not asked`);
    if (!order || !positiveNumber(order.units) || !positiveNumber(order.limitRate) || !positiveNumber(order.stopLossRate) ||
        !positiveNumber(order.takeProfitRate)) throw new NotSentError('Invalid costs request');
    const instrumentId = ownId(order.instrument);
    return parseCostQuote(await send({ ...routes.costs(), credentials: await vault.read(), body: {
      action: 'open', transaction: 'buy', instrumentId, settlementType: 'real', orderType: 'limitIOC', leverage: 1,
      units: order.units, orderCurrency: 'usd', limitRate: order.limitRate, stopLossRate: order.stopLossRate, takeProfitRate: order.takeProfitRate,
    } }), instrumentId);
  }

  async function closedPositions(since: string): Promise<ClosedPosition[]> {
    const credentials = await vault.read();
    const trades: ClosedPosition[] = [];
    for (let page = 1; page <= HISTORY_MAX_PAGES; page++) {
      const read = parseTradeHistory(await send({ ...routes.tradeHistory(since, page, HISTORY_PAGE_SIZE), credentials }));
      trades.push(...read.trades);
      if (read.rows < HISTORY_PAGE_SIZE) break;
    }
    return trades;
  }

  // eToro's 200 confirms the cancel was accepted, not that the order was cancelled; the order's own
  // lookup settles that.
  async function cancel(orderId: number, requestId: string, beforeWrite?: () => void): Promise<{ accepted: true }> {
    if (!positiveInt(orderId)) throw new NotSentError('Invalid cancel');
    const credentials = await writeCredentials();
    await send({ ...routes.cancel(orderId), credentials, requestId, beforeWrite });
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
    const response = record(await send({ ...routes.search(symbol, ['instrumentId', 'internalSymbolFull', 'displayname', 'exchangeID', 'isCurrentlyTradable', 'currentRate']), credentials: await vault.read() }));
    if (!response || !Array.isArray(response.items)) throw new TypeError('Incomplete search');
    return response.items.map(record).filter((item): item is Record<string, any> => !!item && positiveInt(instrumentOf(item)) &&
      lower(item.internalSymbolFull) === symbol.toLowerCase()).map(item => ({
      instrumentId: instrumentOf(item), symbol: item.internalSymbolFull, displayName: typeof item.displayname === 'string' ? item.displayname : null,
      exchangeId: positiveInt(item.exchangeID) ? item.exchangeID : null,
      isCurrentlyTradable: typeof item.isCurrentlyTradable === 'boolean' ? item.isCurrentlyTradable : null, currentRate: optionalRate(item.currentRate) }));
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

  const methods = { portfolio, eligibility, open, lookupOpen, close, lookupClose, closedPositions, cancel, editStops, search, instruments, rates, candles };
  return Object.freeze(routes.costs ? { ...etoroVenue(environment), ...methods, quoteCosts } : { ...etoroVenue(environment), ...methods });
}
