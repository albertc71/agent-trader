import { NotSentError, BrokerUnconfirmedError } from '../../errors.ts';
import { systemClock } from '../../budget.ts';
import type { Clock } from '../../budget.ts';
import type { BrokerAdapter, Candle, CandleInterval, CandleReply, CloseState, CostQuote, Eligibility, Instrument, InstrumentKey, OpenOrder, OpenState, Portfolio, Rate, VenueCapabilities } from '../../adapter.ts';
import type { IbBuyExpectation, IbContract, IbEditExpectation, IbExecution, IbGateway, IbHistoricalRequest, IbOrder, IbOrderStatus, IbPlaceExpectation, IbPriceIncrement, IbQuote } from './gateway.ts';
import { isGatewayStandIn } from './gateway-stand-in.ts';
import { paceGateway, withPreSend } from './pacing.ts';
import { IBKR, IBKR_CAPABILITIES, IBKR_COSTS, ibkrContractId, ibkrKey } from './venue.ts';
import { projectRecordedLots } from './execution-reconciliation.ts';
import type { RecordedExecution } from './execution-reconciliation.ts';
import { bindOwnOrders, checkAgainstTrusted, prepareBindings, isoExecutionTime, ownIntent, reconcileOwn, relatedRows, statusOf, TERMINAL, toRecorded, validatedExecutions } from './own-orders.ts';
import type { LotLedger } from './own-orders.ts';
import type { OwnIntent, ProtectiveLeg, UnprotectedLot } from './recorded-stores.ts';
import type { PaperSession } from './paper-session.ts';

export interface PaperBrokerOptions {
  gateway: IbGateway;
  session: PaperSession;
  ledger: LotLedger;
  clientId: number;
  // The currency of the account's cash; a buy in another currency pays the 0.03% conversion charge.
  baseCurrency: string;
  // Whether a paper run has shown IBKR accepts an IOC parent with linked stop and target. Nothing offline
  // can show it, so it starts unverified and the broker then refuses every write; only a stand-in gateway
  // may be given verified, since a real connection has no such run yet.
  protection?: 'unverified' | 'verified';
  clock?: Clock;
  // Which money the adapter says it trades. The live engine says 'real', so the trading service holds it to the
  // Real limits and refuses it without them.
  venueAccount?: 'paper' | 'real';
  // A UK ISA holds pounds only and lends nothing: cash is read in pounds, never more than has settled.
  isa?: boolean;
  // How old a quote may be when money is judged by it, on the live engine.
  quoteMaxAgeMs?: number;
}

// The live engine's costs, with the source time of the oldest quote they rest on.
export type DatedCostQuote = CostQuote & { asOfMs: number };

// A limit order's value in whole cents, the one figure saved, matched and reserved for it. The allowance keeps a
// binary fraction such as 8.05 x 4 from counting as a cent more.
export const notionalCents = (units: number, limit: number): number => Math.ceil(units * limit * 100 - 1e-6);

// IBKR sets no minimum order value, so one whole share is the floor; the per-order share cap is this engine's own.
export const MAX_UNITS_PER_ORDER = 10_000;
const FX_BPS = 3;
const STAMP_DUTY_BPS = 50;

const VERIFIED_CAPABILITIES: VenueCapabilities = Object.freeze({
  ...IBKR_CAPABILITIES,
  orderTypes: Object.freeze(['limit-ioc'] as const),
  attachedStops: true,
  historyBarCap: 1000,
  rateBudgets: Object.freeze({ trading: 60, data: 60, costs: 30 }),
});

// Tick size at a price comes from the contract's market rule: increments listed by the price they start at.
export function roundToTick(price: number, increments: readonly IbPriceIncrement[], mode: 'down' | 'up'): number {
  if (!Number.isFinite(price) || price <= 0 || increments.length === 0) throw new NotSentError('No readable tick size for the price');
  const rule = [...increments].sort((a, b) => a.lowEdge - b.lowEdge).filter(item => item.lowEdge <= price).pop();
  if (!rule || !(rule.increment > 0)) throw new NotSentError('No readable tick size for the price');
  const ticks = price / rule.increment;
  const whole = mode === 'down' ? Math.floor(ticks + 1e-9) : Math.ceil(ticks - 1e-9);
  const rounded = Number((whole * rule.increment).toFixed(10));
  // A rounded price can cross into another rule band; the band that holds it must agree.
  const band = [...increments].sort((a, b) => a.lowEdge - b.lowEdge).filter(item => item.lowEdge <= rounded).pop();
  if (!band || Math.abs(Math.round(rounded / band.increment) * band.increment - rounded) > 1e-9 || rounded <= 0) throw new NotSentError('Price does not land on a tick');
  return rounded;
}


export type { LotLedger };

type Reads = Pick<IbGateway, 'nextOrderId' | 'accountSummary' | 'accountValues' | 'positions' | 'openOrderStatuses' | 'completedOrders' | 'executions' | 'priceIncrements' | 'contract' | 'contractBySymbol' | 'searchContracts' | 'quote' | 'historicalData' | 'whatIf'>;

// One reconciled reading of the account: cash, the holds of working buys, the journal's lots, the venue's own
// positions and the open-order rows, all taken inside one request on one connection.
export interface PaperReading {
  cashCents: number;
  heldOrders: { orderId: number; cents: number }[];
  positions: Portfolio['positions'];
  venuePositions: { account: string; conId: number; pos: number; avgCost: number }[];
  working: IbOrderStatus[];
  // Every order row and execution this reading rests on.
  statuses: IbOrderStatus[];
  executions: RecordedExecution[];
  // Net liquidation in US dollars from the same account read as the cash, or null when it is not readable.
  equityDollars: number | null;
  // Live engine only. Why the buying power cannot be read, or why IBKR does not corroborate every own lot: either
  // one holds buys, and neither stops an exit of a lot that is corroborated.
  cashError: string | null;
  shortfall: string | null;
  // The source time of the oldest quote the cash left rests on (the ISA's pound rate and each working buy's), or
  // null when none was needed.
  cashAsOfMs: number | null;
  // The cash rows the buying power was read from, which a live buy is held to at dispatch.
  cashRows: IbBuyExpectation['buy']['cash'];
}

// funds, on the live engine, is the reading a buy was checked against: it is refused at dispatch if the cash,
// the working buys or the holding of its stock have changed since. unprotected answers from the lot ledger alone,
// with no Gateway call, so it still answers while the connection is down.
export type PaperBroker = Omit<BrokerAdapter, 'open'> & {
  open(order: OpenOrder, requestId: string, beforeWrite?: (orderId?: number) => void, funds?: PaperReading): ReturnType<BrokerAdapter['open']>;
  reading(): Promise<PaperReading>;
  unprotected(): UnprotectedLot[];
};

export function createPaperIbkrBroker(options: PaperBrokerOptions): PaperBroker {
  const { session, ledger, clientId, baseCurrency } = options;
  const gateway = paceGateway(options.gateway, options.clock);
  const verified = options.protection === 'verified';
  if (verified && !isGatewayStandIn(gateway)) throw new Error('IBKR protection is not verified on a real connection; only a stand-in gateway may be given it');
  if (options.isa && baseCurrency !== 'GBP') throw new Error('An IBKR ISA account holds pounds');
  const real = options.venueAccount === 'real';
  const clock = options.clock ?? systemClock;
  const quoteMaxAgeMs = options.quoteMaxAgeMs ?? 60_000;
  const capabilities: VenueCapabilities = Object.freeze({ ...(verified ? VERIFIED_CAPABILITIES : IBKR_CAPABILITIES), account: options.venueAccount ?? 'paper' });
  const editingLots = new Set<string>();
  const closingLots = new Set<string>();
  // Moves when a close of the lot starts and when it ends. A reading leaves alone the record of a lot whose count moved
  // after it began reading order statuses, since those statuses may be from before that close's cancels.
  const closeCounts = new Map<string, number>();
  const countClose = (lotId: string) => { closeCounts.set(lotId, (closeCounts.get(lotId) ?? 0) + 1); };

  // One request, one connection: reads answer only while the epoch the request began in still stands, so a
  // reconnect between two steps ends the request instead of letting it finish on the new connection.
  function begin() {
    const token = session.begin();
    // The call starts only while the epoch stands, and its answer is used only if it still does.
    const read = async <T>(call: () => Promise<T>): Promise<T> => {
      session.assertCurrent(token);
      const value = await withPreSend(() => session.assertCurrent(token), call);
      session.assertCurrent(token);
      return value;
    };
    const g: Reads = {
      nextOrderId: () => read(() => gateway.nextOrderId()),
      accountSummary: tags => read(() => gateway.accountSummary(tags)),
      accountValues: () => read(() => gateway.accountValues()),
      positions: () => read(() => gateway.positions()),
      openOrderStatuses: () => read(() => gateway.openOrderStatuses()),
      completedOrders: () => read(() => gateway.completedOrders()),
      executions: () => read(() => gateway.executions().then(validatedExecutions)),
      priceIncrements: conId => read(() => gateway.priceIncrements(conId)),
      contract: conId => read(() => gateway.contract(conId)),
      contractBySymbol: symbol => read(() => gateway.contractBySymbol(symbol)),
      searchContracts: symbol => read(() => gateway.searchContracts(symbol)),
      quote: conId => read(() => gateway.quote(conId)),
      historicalData: req => read(() => gateway.historicalData(req)),
      whatIf: (contract, order) => read(() => gateway.whatIf(contract, order)),
    };
    // The journal as this request sees it: every write checks the connection first, in the same synchronous
    // step as the write, so an answer that arrived before a reconnect is never recorded after it. Releasing the
    // reservation of a sale never sent, or dropping an unsent intent, stays open, since a request that ended must
    // still clean up; freeing a lot whose sent sale Gateway reports ended rests on that report, so it is checked.
    const guarded = <A extends unknown[], R>(write: (...args: A) => R) => (...args: A): R => { session.assertCurrent(token); return write(...args); };
    const ledgerOf: LotLedger = {
      bindings: () => ledger.bindings(), trustedExecutions: () => ledger.trustedExecutions(), intents: () => ledger.intents(),
      bind: guarded(binding => ledger.bind(binding)),
      addIntents: guarded(intents => ledger.addIntents(intents)),
      reserveSale: guarded(lotId => ledger.reserveSale(lotId)),
      markSale: guarded((lotId, intent) => ledger.markSale(lotId, intent)),
      appendTrusted: guarded((account, seen, own) => ledger.appendTrusted(account, seen, own)),
      unprotected: () => ledger.unprotected(),
      markUnprotected: guarded(lot => ledger.markUnprotected(lot)),
      clearUnprotected: guarded(lotId => ledger.clearUnprotected(lotId)),
      releaseSale: lotId => ledger.releaseSale(lotId),
      releaseEndedSale: guarded((lotId, sale) => ledger.releaseEndedSale(lotId, sale)),
      dropIntents: intents => ledger.dropIntents(intents),
    };
    return { token, g, ledger: ledgerOf, check: () => session.assertCurrent(token) };
  }
  type Request = ReturnType<typeof begin>;

  const refuseUnverified = () => { if (!verified) throw new NotSentError('IBKR IOC protection is not verified; orders are not sent'); };

  const contractOf = async (r: Request, instrument: InstrumentKey): Promise<IbContract> => {
    const conId = ibkrContractId(instrument);
    if (conId === null) throw new NotSentError('Not an IBKR instrument');
    const contract = await r.g.contract(conId);
    if (!contract || contract.conId !== conId) throw new NotSentError('IBKR contract is not readable');
    return contract;
  };

  // Open and completed orders together: Gateway stops listing an order as open once it is terminal. An order
  // is one (client, order number) pair, never the bare number, which another client can reuse.
  async function allStatuses(r: Request): Promise<IbOrderStatus[]> {
    const open = await r.g.openOrderStatuses();
    const completed = await r.g.completedOrders();
    // Every row is kept: statusOf refuses a pair whose rows disagree, so one source cannot hide another.
    return [...open, ...completed];
  }

  // Lots come from the executions this app already trusted, never from a fresh Gateway answer alone:
  // Gateway's execution window is short, so a lot held longer would otherwise vanish. Gateway's answer
  // only has to agree with what is trusted; a new or changed execution of our own orders blocks until
  // it is reconciled.
  async function lotsNow(r: Request, statuses: IbOrderStatus[]) {
    const executions: IbExecution[] = await r.g.executions();
    // This read appends nothing, so what it refuses is refused before a binding is kept: an own execution that is
    // not trusted yet would otherwise leave its first permanent id behind to block a corrected answer.
    const pending = prepareBindings(r.ledger, statuses, executions);
    checkAgainstTrusted(session.account, executions, r.ledger);
    for (const binding of pending) r.ledger.bind(binding);
    const trusted = ledger.trustedExecutions();
    return { executions, trusted, lots: projectRecordedLots(session.account, ledger.bindings(), trusted, trusted) };
  }

  const unsent = (error: unknown) => error instanceof NotSentError ? error : new NotSentError(error instanceof Error ? error.message : 'IBKR could not be read');

  function beforeDispatch<T>(check: () => T): T {
    try { return check(); } catch (error) { throw unsent(error); }
  }

  // The order-flow monitor runs the guard again after saving its count. Even though the paced check
  // has passed, a failure in this second check still stops the write before it reaches Gateway.
  const recheck = (r: Request, beforeWrite?: () => void) => () => beforeDispatch(() => { beforeWrite?.(); r.check(); });

  async function open(order: OpenOrder, requestId: string, beforeWrite?: (orderId?: number) => void, funds?: PaperReading) {
    let saved: OwnIntent[] | undefined;
    let dispatching: number | undefined;
    try {
      refuseUnverified();
      // A buy needs a confirmed, reconfirmed session; the check runs again at the write so a hold that begins
      // while the request is being prepared still stops it. Closes never come through here.
      session.assertBuyAllowed();
      const r = begin();
      if (!Number.isSafeInteger(order.units) || order.units < 1 || order.units > MAX_UNITS_PER_ORDER) throw new NotSentError('IBKR buys are whole shares within the per-order maximum');
      if (!(order.stopLossRate > 0 && order.stopLossRate < order.limitRate && order.limitRate < order.takeProfitRate)) throw new NotSentError('Stop, limit and target are out of order');
      const contract = await contractOf(r, order.instrument);
      const increments = await r.g.priceIncrements(contract.conId);
      const limit = roundToTick(order.limitRate, increments, 'down');
      // The caps judged this limit; the one the parent carries must be the same price, never a second rounding of it.
      if (limit !== order.limitRate) throw new NotSentError('IBKR order limit is not on a tick, so it is not the price the caps judged');
      const stop = roundToTick(order.stopLossRate, increments, 'up');
      const target = roundToTick(order.takeProfitRate, increments, 'up');
      if (!(stop < limit && limit < target)) throw new NotSentError('Rounded stop, limit and target are out of order');
      const parentId = await r.g.nextOrderId();
      const base = { account: session.account, totalQuantity: order.units, orderRef: requestId.slice(0, 64) };
      const orders: IbOrder[] = [
        { ...base, orderId: parentId, action: 'BUY', orderType: 'LMT', lmtPrice: limit, tif: 'IOC', transmit: false },
        { ...base, orderId: parentId + 1, parentId, action: 'SELL', orderType: 'STP', auxPrice: stop, tif: 'GTC', transmit: false },
        { ...base, orderId: parentId + 2, parentId, action: 'SELL', orderType: 'LMT', lmtPrice: target, tif: 'GTC', transmit: true },
      ];
      // The intents are durable before anything is written, so a restart still knows these orders are ours.
      const lotId = `lot-${parentId}`;
      const intent = (orderId: number, role: OwnIntent['role'], side: OwnIntent['side']): OwnIntent => ({ clientId, orderId, role, lotId, account: session.account, contractId: contract.conId, side, units: order.units });
      const intents = [{ ...intent(parentId, 'open', 'BOT'), limitCents: notionalCents(order.units, limit) }, intent(parentId + 1, 'stop', 'SLD'), intent(parentId + 2, 'target', 'SLD')];
      r.ledger.addIntents(intents);
      saved = intents;
      // The stock bought and every stock the book holds, as the buy was checked.
      const expectation: IbBuyExpectation | undefined = funds && { buy: { account: session.account, cash: funds.cashRows, orders: funds.statuses, executions: funds.executions,
        holdings: [...new Set([contract.conId, ...funds.positions.map(item => ibkrContractId(item.instrument)!)])]
          .map(conId => ({ conId, pos: funds.venuePositions.find(item => item.conId === conId)?.pos ?? 0 })) } };
      await withPreSend(
        () => { beforeWrite?.(parentId); r.check(); session.assertBuyAllowed(); dispatching = parentId; },
        () => gateway.place(contract, orders, expectation), recheck(r, beforeWrite),
      );
      return { orderId: parentId };
    } catch (error) {
      if (dispatching !== undefined && !(error instanceof NotSentError)) {
        throw new BrokerUnconfirmedError(error instanceof Error ? error.message : 'unreadable', 'IBKR', dispatching);
      }
      // An insert that failed may have collided with another bracket. Only drop the intents we saved.
      if (saved) ledger.dropIntents(saved);
      throw unsent(error);
    }
  }

  // The fill only when every execution is in dollars (contract and commission) and carries a readable time.
  // Only the trusted executions are valued, so what a lookup, a close and the history report is one durable
  // result and does not move with the next Gateway read.
  function fillOf(executions: readonly RecordedExecution[], contract: IbContract) {
    if (contract.currency !== 'USD' || executions.length === 0) return undefined;
    const rows = executions.map(item => ({ shares: item.shares, price: item.price, at: isoExecutionTime(item.at ?? ''), commission: item.commission, currency: item.commissionCurrency }));
    if (rows.some(item => item.commission === null || item.commission === undefined || !Number.isFinite(item.commission) || item.currency !== 'USD' || item.price === undefined || !Number.isFinite(item.price) || !(item.price > 0) || !Number.isFinite(item.shares) || !(item.shares > 0) || item.at === null)) return undefined;
    const units = rows.reduce((sum, item) => sum + item.shares, 0);
    const price = rows.reduce((sum, item) => sum + item.price! * item.shares, 0) / units;
    const times = rows.map(item => item.at!).sort();
    const fees = rows.reduce((sum, item) => sum + item.commission!, 0);
    if (![units, price, fees].every(Number.isFinite)) return undefined;
    return { price, units, at: times[times.length - 1], conversionRate: 1, feesUsd: fees };
  }
  const trustedFor = (trusted: readonly RecordedExecution[], intent: OwnIntent) => trusted.filter(item => item.clientId === intent.clientId && item.orderId === intent.orderId);
  const unitsOf = (rows: readonly RecordedExecution[]) => rows.reduce((sum, item) => sum + item.shares, 0);

  async function lookupOpen(expected: { orderId: number; instrument: InstrumentKey; symbol?: string }): Promise<OpenState> {
    const r = begin();
    const conId = ibkrContractId(expected.instrument);
    const intent = ownIntent(ledger, clientId, expected.orderId);
    if (conId === null || !intent || intent.role !== 'open' || intent.contractId !== conId || intent.account !== session.account) return { state: 'unknown' };
    const statuses = await allStatuses(r);
    const status = statusOf(ledger, statuses, intent);
    if (!status) return { state: 'unknown' };
    // The state, what is left and the fill all come from one validated read checked against the trusted
    // executions; a read that cannot be reconciled fails the lookup, and no answer is taken from the first read.
    const now = await lotsNow(r, statuses);
    const own = trustedFor(now.trusted, intent);
    const executed = unitsOf(own);
    // The status and the trusted executions are two reports of one fact; when they differ the state stays unknown.
    if (executed !== status.filled) return { state: 'unknown' };
    switch (status.status) {
      case 'PendingSubmit': case 'PreSubmitted': case 'PendingCancel': case 'Submitted':
        return executed > 0 ? { state: 'partial' } : { state: 'pending', waitingForMarket: false };
      case 'Inactive': return executed > 0 ? { state: 'unknown' } : { state: 'rejected', executed: false };
      case 'Cancelled': case 'ApiCancelled': case 'Filled': {
        if (executed === 0) return { state: 'cancelled', executed: false };
        const lot = now.lots.find(item => item.lotId === intent.lotId);
        if (!lot) return { state: 'unknown' };
        const contract = await r.g.contract(conId);
        const fill = contract ? fillOf(own, contract) : undefined;
        if (lot.bought > 0 && lot.remaining === 0) return { state: 'filled-closed', positionId: expected.orderId, ...(fill ? { fill } : {}) };
        return status.status === 'Filled'
          ? { state: 'filled', orderId: expected.orderId, positionId: expected.orderId, ...(fill ? { fill } : {}) }
          : { state: 'partial-terminal', orderId: expected.orderId, positionId: expected.orderId, ...(fill ? { fill } : {}) };
      }
      default: return { state: 'unknown' };
    }
  }

  const protective = (lotId: string) => ledger.intents().filter(item => item.lotId === lotId && (item.role === 'stop' || item.role === 'target'));
  // A protective order or a sale counts as working only while IBKR lists it neither ended nor being cancelled.
  const working = (status: IbOrderStatus | undefined) => status !== undefined && !TERMINAL.includes(status.status) && status.status !== 'PendingCancel';

  // Kept with no connection check, because it matters most just after the connection was lost. The close's own error
  // still reaches its caller unchanged, since the journal decides from it whether the close was sent; if this record
  // cannot be written, the next confirmed reading records the lot instead.
  function noteUnprotected(opened: OwnIntent, cancelled: ProtectiveLeg[], missing: ProtectiveLeg[], error: unknown) {
    const why = error instanceof Error ? error.message : 'an unreadable failure';
    const sale = error instanceof BrokerUnconfirmedError ? 'its sale may not have reached IBKR' : 'sent no sale';
    try {
      ledger.markUnprotected({ lotId: opened.lotId, positionId: opened.orderId, contractId: opened.contractId, missing, since: new Date(clock.now()).toISOString(), reason: `A close cancelled its ${cancelled.join(' and ')}, then ${sale}: ${why}` });
    } catch {}
  }

  // Why IBKR's positions do not corroborate the own units of one stock, or null. Only one row can be read as the
  // holding: two reports of it cannot be told from twice the shares. A surplus is someone else's and is left alone.
  function uncorroborated(venuePositions: PaperReading['venuePositions'], conId: number, own: number): string | null {
    const rows = venuePositions.filter(item => item.conId === conId);
    if (rows.length > 1) return `IBKR reports contract ${conId} ${rows.length} times, so the holding cannot be read`;
    const held = rows[0]?.pos ?? 0;
    return held >= own ? null : `IBKR holds ${held} shares of contract ${conId}, fewer than the ${own} this engine bought`;
  }
  const ownPositions = async (r: Request) => (await r.g.positions()).filter(item => item.account === session.account && item.pos !== 0);

  // A sale of more shares than IBKR says the account holds would open a short, so the live engine reads the
  // holding before it cancels the lot's protection and again before the sale.
  async function assertHeld(r: Request, lots: ReturnType<typeof projectRecordedLots>, conId: number) {
    let reason: string | null;
    try {
      const own = lots.filter(lot => lot.contractId === conId).reduce((sum, lot) => sum + lot.remaining, 0);
      reason = uncorroborated(await ownPositions(r), conId, own);
    } catch (error) { throw new NotSentError(error instanceof Error ? error.message : 'IBKR positions are not readable'); }
    if (reason !== null) throw new NotSentError(`${reason}; nothing is sold`);
  }

  async function close(positionId: number, instrument: InstrumentKey, requestId: string, beforeWrite?: (orderId?: number) => void) {
    refuseUnverified();
    const r = beforeDispatch(begin);
    const conId = ibkrContractId(instrument);
    if (conId === null) throw new NotSentError('Not an IBKR instrument');
    const opened = beforeDispatch(() => ownIntent(ledger, clientId, positionId));
    if (!opened || opened.role !== 'open' || opened.contractId !== conId || opened.account !== session.account) throw new NotSentError('The journal owns no such lot');
    if (editingLots.has(opened.lotId)) throw new NotSentError('A stop edit of this lot is already in progress');
    // Only the first close holds the lot, so a second one cannot end the first one's hold on it.
    if (closingLots.has(opened.lotId)) throw new NotSentError('A close of this lot is already in progress');
    closingLots.add(opened.lotId);
    countClose(opened.lotId);
    // Each leg a cancel of this close may have reached Gateway for, and each leg not working before the close began.
    // Once a cancel may have gone, a close that ends without handing its sale to Gateway may have left the lot
    // unprotected, so it records the lot before its error goes on.
    const cancelled: ProtectiveLeg[] = [];
    let endedBefore: ProtectiveLeg[] = [];
    const legOf = (intent: OwnIntent): ProtectiveLeg => intent.role === 'stop' ? 'stop' : 'target';
    // Only a write still awaiting its reply can be uncertain. A returned cancel is not a sale:
    // a later read or guard failure must leave the lot available for a fresh close.
    let dispatching = false;
    try {
      let statuses = await allStatuses(r);
      const first = await lotsNow(r, statuses);
      const firstLot = first.lots.find(item => item.lotId === opened.lotId);
      if (!firstLot || firstLot.contractId !== conId) throw new NotSentError('The journal owns no such lot');
      if (firstLot.remaining < 1) throw new NotSentError('The lot has nothing left to sell');
      if (real) await assertHeld(r, first.lots, conId);
      const contract = await contractOf(r, instrument);
      // The first reservation is the lot's one durable owner, so a second close, or a restart, cannot sell it
      // twice. Whoever holds it releases it on every path that ends before the sale can have been sent; once it may
      // have been sent, only its own lookup frees the lot, when IBKR shows that sale ended with nothing filled, or, on
      // the paper engine only, cancelled after it sold part and every fill of it is trusted and valued. The live engine
      // keeps a part-sold lot reserved, so its rest stays with a person.
      try { r.ledger.reserveSale(opened.lotId); } catch (error) { throw new NotSentError(error instanceof Error ? error.message : 'A sale of this lot is already open'); }
      let orderId: number;
      let sale: OwnIntent;
      let expectation: IbPlaceExpectation;
      try {
        // The protective orders go first so a sale and a stop cannot both sell the lot, and the sale waits
        // until Gateway has said each one ended.
        const guards = protective(opened.lotId);
        // Exactly this lot's saved stop and target: a ledger that lost one must not let an empty set pass.
        if (guards.length !== 2 || guards.filter(item => item.role === 'stop').length !== 1 || guards.filter(item => item.role === 'target').length !== 1) throw new Error('IBKR protective orders of this lot are not both saved');
        // On the paper engine, a sale of this lot sent before can only be here once its own lookup freed the lot, which
        // it does only for a sale IBKR ended, after this lot's protective orders were cancelled. It stays one of the
        // lot's orders: it has to still be reported ended before the sale, its fills are checked like the others', and
        // the new sale names it, so the sale is sized from the units it left. The live engine frees a lot only after a
        // sale that filled nothing, so its close leaves an earlier sale out, as it always has.
        const earlier = real ? [] : ledger.intents().filter(item => item.lotId === opened.lotId && item.role === 'sale');
        const members = [opened, ...guards, ...earlier];
        // Each child and the parent are corroborated before anything is cancelled, and the parent has to have ended.
        const parentNow = statusOf(ledger, statuses, opened);
        if (!parentNow || !TERMINAL.includes(parentNow.status)) throw new Error('IBKR has not confirmed that the buy ended');
        const live = guards.flatMap(guard => { const status = statusOf(ledger, statuses, guard); if (!status) throw new Error('IBKR protective order is not corroborated'); return TERMINAL.includes(status.status) ? [] : [{ guard, status }]; });
        endedBefore = guards.filter(guard => !live.some(item => item.guard === guard)).map(legOf);
        // What Gateway reports as filled has to be in the trusted executions, for each order of the lot, before the
        // first cancel and again before the sale: a fill already reported must not be hidden by a cancel.
        const verifyFills = async (rows: IbOrderStatus[]) => {
          const reported = await r.g.executions();
          bindOwnOrders(r.ledger, rows, reported);
          reconcileOwn(session.account, reported, r.ledger);
          for (const item of members) {
            const status = statusOf(ledger, rows, item);
            if (status && unitsOf(trustedFor(ledger.trustedExecutions(), item)) !== status.filled) throw new Error('IBKR reported a fill that is not in the trusted executions yet');
          }
        };
        // The sale's order id is taken now, ahead of the last corroboration, so nothing awaited between that
        // corroboration and the sale intent can change what the sale is sized to.
        orderId = await r.g.nextOrderId();
        await verifyFills(statuses);
        // Each cancel names the order it checked; a changed order under that number is refused where it is dispatched.
        // The target goes first and the stop last, so a close stopped between the two still has its stop working. The
        // caller's last check (kill switch, halt, hours, flatten, approval) runs before each cancel as before the sale,
        // so a close its sale would be refused for removes no protection.
        const stopLast = [...live].sort((a, b) => Number(a.guard.role === 'stop') - Number(b.guard.role === 'stop'));
        for (const { guard, status } of stopLast) {
          r.check();
          try {
            await withPreSend(
              () => { beforeWrite?.(); r.check(); dispatching = true; },
              () => gateway.cancel(guard.orderId, clientId, { permId: status.permId, conId, account: session.account, action: 'SELL' }),
              recheck(r, beforeWrite),
            );
          } catch (error) {
            if (dispatching && !(error instanceof NotSentError)) cancelled.push(legOf(guard));
            throw error;
          }
          dispatching = false;
          cancelled.push(legOf(guard));
        }
        statuses = await allStatuses(r);
        const ended = members.map(item => ({ item, status: statusOf(ledger, statuses, item) }));
        for (const { status } of ended) {
          if (!status || !TERMINAL.includes(status.status)) throw new Error('IBKR has not confirmed that the protective orders and any earlier sale ended');
        }
        // An earlier sale that sold part of the lot left its rest to a person, who may have sold that rest by hand before
        // releasing the close. Only IBKR's position in the stock can show that, so it is read before the last check of
        // fills, which keeps nothing awaited between that check and the sizing.
        const partSold = earlier.some(item => (statusOf(ledger, statuses, item)?.filled ?? 0) > 0);
        const position = partSold ? (await r.g.positions()).filter(row => row.account === session.account && row.conId === conId) : null;
        await verifyFills(statuses);
        const after = await lotsNow(r, statuses);
        const lot = after.lots.find(item => item.lotId === opened.lotId);
        // A stop or target that filled what was left while the close ran sold the lot: it has nothing left to protect.
        if (lot && lot.remaining < 1) { cancelled.length = 0; r.ledger.clearUnprotected(opened.lotId); }
        if (!lot || lot.remaining < 1) throw new NotSentError('The lot has nothing left to sell');
        if (real) await assertHeld(r, after.lots, conId);
        // Every lot this engine holds in the stock counts, since the account's one position holds them all.
        const ours = after.lots.filter(item => item.contractId === conId).reduce((sum, item) => sum + Math.max(item.remaining, 0), 0);
        if (position !== null) {
          // IBKR keeps one net position per account and stock, so a second row is a repeated or updated report of it:
          // added up, the rows could count shares sold meanwhile, and which one is current is not known.
          if (position.length > 1) throw new NotSentError('IBKR lists more than one position row for this stock in the account, so the shares it holds are not known');
          const held = position.length === 1 ? position[0].pos : 0;
          if (!Number.isFinite(held) || held < ours) throw new NotSentError(`IBKR shows ${held} shares of this stock in the account, fewer than the ${ours} this engine's lots hold, so the unsold rest may have been sold by hand`);
        }
        // Every own lot of the stock must still be held at the dispatch itself, after any paced wait and any hand sale
        // since the position was read.
        const holding = real ? { account: session.account, conId, units: after.lots.filter(item => item.contractId === conId).reduce((sum, item) => sum + item.remaining, 0) }
          : partSold ? { account: session.account, conId, units: ours } : undefined;
        sale = { clientId, orderId, role: 'sale', lotId: opened.lotId, account: session.account, contractId: conId, side: 'SLD', units: lot.remaining };
        r.ledger.markSale(opened.lotId, sale);
        // The dispatch is held to what this sizing rested on: the orders as corroborated just now (the buy, both
        // protective orders and any earlier sale ended, each with the fill count checked) and the lot's validated
        // executions, trusted ones included.
        expectation = { holding, lot: {
          units: lot.remaining,
          orders: ended.map(({ item, status }) => ({ clientId: item.clientId, orderId: item.orderId, permId: status!.permId, filled: status!.filled, conId, account: session.account, action: item.side === 'BOT' ? 'BUY' as const : 'SELL' as const })),
          executions: after.trusted.filter(item => members.some(entry => entry.clientId === item.clientId && entry.orderId === item.orderId)),
        } };
      } catch (error) { ledger.releaseSale(opened.lotId); throw error; }
      const lotUnits = sale.units;
      try {
        await withPreSend(
          () => { beforeWrite?.(orderId); r.check(); dispatching = true; },
          () => gateway.place(contract, [{ orderId, action: 'SELL', orderType: 'MKT', totalQuantity: lotUnits, tif: 'DAY', transmit: true, account: session.account, orderRef: requestId.slice(0, 64) }], expectation!),
          recheck(r, beforeWrite),
        );
      } catch (error) {
        if (!dispatching || error instanceof NotSentError) { ledger.releaseSale(opened.lotId); throw error; }
        throw new BrokerUnconfirmedError(error instanceof Error ? error.message : 'unreadable', 'IBKR', orderId);
      }
      return { orderId };
    } catch (error) {
      const failure = dispatching ? error : unsent(error);
      if (cancelled.length > 0) noteUnprotected(opened, cancelled, (['stop', 'target'] as const).filter(leg => cancelled.includes(leg) || endedBefore.includes(leg)), failure);
      throw failure;
    } finally {
      closingLots.delete(opened.lotId);
      countClose(opened.lotId);
    }
  }

  async function lookupClose(orderId: number): Promise<CloseState> {
    const r = begin();
    const intent = ownIntent(ledger, clientId, orderId);
    if (!intent || intent.role !== 'sale' || intent.side !== 'SLD' || intent.account !== session.account) return { state: 'unknown' };
    const statuses = await allStatuses(r);
    const status = statusOf(ledger, statuses, intent);
    if (!status) return { state: 'unknown' };
    // A sale that sold anything is valued in its contract's currency. That is read first, so the executions read
    // below is the last Gateway answer a release rests on and nothing is awaited between it and the release.
    const contract = status.filled > 0 && ['Cancelled', 'ApiCancelled', 'Filled'].includes(status.status) ? await r.g.contract(intent.contractId) : null;
    // The sale joins the lot only once Gateway has given it a permanent id; what it filled is then read from
    // the trusted executions of one reconciled read, never from the first answer.
    const now = await lotsNow(r, statuses);
    const own = trustedFor(now.trusted, intent);
    const executed = unitsOf(own);
    if (executed !== status.filled) return { state: 'unknown' };
    // A sale IBKR ended frees its lot for a later close, which sizes a new sale from the units left. The release comes
    // before the answer: the journal settles the close from this answer and never looks it up again, so a release that
    // fails fails the lookup, which the next round repeats. A sale that works, filled the lot, ended with a fill that
    // cannot be valued yet, or cannot be read keeps the lot reserved, as does, on the live engine, one that filled any
    // part.
    const ended = (answer: CloseState): CloseState => { r.ledger.releaseEndedSale(intent.lotId, intent); return answer; };
    switch (status.status) {
      case 'PendingSubmit': case 'PreSubmitted': case 'PendingCancel': case 'Submitted': return { state: executed > 0 ? 'partial' : 'pending' };
      case 'Inactive': return executed > 0 ? { state: 'unknown' } : ended({ state: 'rejected', executed: false });
      case 'Cancelled': case 'ApiCancelled': {
        if (executed === 0) return ended({ state: 'cancelled', executed: false });
        // The shared journal never looks at a terminal-partial close again, so its one chance to record what the
        // sale filled is this answer; a fill that cannot be valued yet (a fee still to come) stays unknown and is asked again.
        // The journal keeps the close unresolved until a person resolves it, which holds the position against any
        // other close meanwhile. On the paper engine, a lot the sale left shares in is freed now, because no later
        // lookup of this sale will free it; a lot it sold out stays reserved, since a later close would have nothing to
        // sell. The live engine leaves the whole rest to a person.
        const fill = contract ? fillOf(own, contract) : undefined;
        if (!fill) return { state: 'unknown' };
        if (real) return { state: 'terminal-partial', fill };
        const lot = now.lots.find(item => item.lotId === intent.lotId);
        if (!lot) return { state: 'unknown' };
        return lot.remaining > 0 ? ended({ state: 'terminal-partial', fill }) : { state: 'terminal-partial', fill };
      }
      case 'Filled': {
        const opening = ledger.intents().find(item => item.lotId === intent.lotId && item.role === 'open');
        if (!opening || executed !== intent.units) return { state: 'unknown' };
        // What is left of the lot comes from the reconciled ledger; a lot that cannot be read leaves it unknown.
        const lot = now.lots.find(item => item.lotId === intent.lotId);
        if (!lot) return { state: 'unknown' };
        const fill = contract ? fillOf(own, contract) : undefined;
        // Neither the journal's history nor a later lookup of a settled close repairs a missing fill, so a fill that
        // cannot be read keeps the close unresolved and asked again.
        if (!fill) return { state: 'unknown' };
        return { state: 'filled', positionId: opening.orderId, remainingUnits: lot.remaining > 0 ? 1 as const : 0 as const, fill };
      }
      default: return { state: 'unknown' };
    }
  }

  async function cancel(orderId: number, _requestId: string, beforeWrite?: () => void) {
    refuseUnverified();
    let dispatching = false;
    try {
      const r = begin();
      const intent = ownIntent(ledger, clientId, orderId);
      if (!intent || intent.account !== session.account) throw new NotSentError('IBKR order is not one this engine sent');
      const row = statusOf(ledger, await allStatuses(r), intent);
      if (!row) throw new NotSentError('IBKR order is not one this engine sent');
      // The cancel names the order that was checked, and the gateway refuses it if another now carries the number.
      await withPreSend(
        () => { beforeWrite?.(); r.check(); dispatching = true; },
        () => gateway.cancel(orderId, clientId, { permId: row.permId, conId: intent.contractId, account: session.account, action: intent.side === 'BOT' ? 'BUY' : 'SELL' }),
        recheck(r, beforeWrite),
      );
      return { accepted: true as const };
    } catch (error) {
      throw dispatching ? error : unsent(error);
    }
  }

  const isLseContract = (contract: IbContract) =>
    contract.exchange === 'LSE' || contract.primaryExch === 'LSE';

  async function quoteCosts(order: OpenOrder): Promise<CostQuote> {
    const r = begin();
    const contract = await contractOf(r, order.instrument);
    const whatIf = await r.g.whatIf(contract, { orderId: 0, action: 'BUY', orderType: 'LMT', totalQuantity: order.units, lmtPrice: order.limitRate, tif: 'IOC', transmit: false, whatIf: true, account: session.account, orderRef: 'what-if' });
    if (whatIf.commission === null || whatIf.commissionCurrency === null) throw new Error('IBKR gave no commission for the order');
    // Convert quote-unit prices (e.g. LSE pence when priceMagnifier is 100) into contract currency.
    const magnifier = contract.priceMagnifier && contract.priceMagnifier > 0 ? contract.priceMagnifier : 1;
    const notional = (order.units * order.limitRate) / magnifier;
    const charges = [{ kind: 'commission', amount: whatIf.commission, currency: whatIf.commissionCurrency }];
    if (contract.currency !== baseCurrency) charges.push({ kind: 'fx', amount: notional * FX_BPS / 10_000, currency: contract.currency });
    if (isLseContract(contract) && contract.currency === 'GBP') {
      charges.push({ kind: 'sdrt', amount: notional * STAMP_DUTY_BPS / 10_000, currency: contract.currency });
    }
    return { charges };
  }

  const loopSymbolOf = (contract: IbContract): string => {
    if (contract.secType === 'CASH' && contract.symbol === 'GBP' && contract.currency === 'USD') return 'GBPUSD';
    if (isLseContract(contract) && !contract.symbol.toUpperCase().endsWith('.L')) return `${contract.symbol}.L`;
    return contract.symbol;
  };

  function candleTimeIso(raw: string): string | null {
    const trimmed = raw.trim();
    if (/^\d{8}$/.test(trimmed)) {
      const iso = `${trimmed.slice(0, 4)}-${trimmed.slice(4, 6)}-${trimmed.slice(6, 8)}T00:00:00.000Z`;
      return Number.isFinite(Date.parse(iso)) ? iso : null;
    }
    if (/^\d{9,13}$/.test(trimmed)) {
      const num = Number(trimmed);
      const ms = trimmed.length <= 10 ? num * 1000 : num;
      return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
    }
    const twsIso = isoExecutionTime(trimmed);
    if (twsIso) return twsIso;
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }

  async function editStops(positionId: number, stops: { stopLossRate?: number; takeProfitRate?: number }, requestId: string) {
    refuseUnverified();
    if (stops.stopLossRate === undefined && stops.takeProfitRate === undefined) throw new NotSentError('No stop or target rate given');
    if (stops.stopLossRate !== undefined && (!Number.isFinite(stops.stopLossRate) || stops.stopLossRate <= 0)) throw new NotSentError('Stop rate is not usable');
    if (stops.takeProfitRate !== undefined && (!Number.isFinite(stops.takeProfitRate) || stops.takeProfitRate <= 0)) throw new NotSentError('Target rate is not usable');
    let lockedLot: string | undefined;
    let dispatching = false;
    try {
      const r = begin();
      const opened = ownIntent(ledger, clientId, positionId);
      if (!opened || opened.role !== 'open' || opened.account !== session.account) throw new NotSentError('The journal owns no such lot');
      if (editingLots.has(opened.lotId) || closingLots.has(opened.lotId)) {
        throw new NotSentError('Another operation on this lot is already in progress');
      }
      editingLots.add(opened.lotId);
      lockedLot = opened.lotId;
      const guards = protective(opened.lotId);
      const stopIntent = guards.find(item => item.role === 'stop');
      const targetIntent = guards.find(item => item.role === 'target');
      if (!stopIntent || !targetIntent || guards.length !== 2) throw new NotSentError('IBKR protective orders of this lot are not both saved');
      const statuses = await allStatuses(r);
      const now = await lotsNow(r, statuses);
      const lot = now.lots.find(item => item.lotId === opened.lotId);
      if (!lot || lot.remaining < 1) throw new NotSentError('The lot has nothing left to edit');
      const parentStatus = statusOf(ledger, statuses, opened);
      const stopStatus = statusOf(ledger, statuses, stopIntent);
      const targetStatus = statusOf(ledger, statuses, targetIntent);
      if (!parentStatus || !TERMINAL.includes(parentStatus.status)) throw new NotSentError('IBKR has not confirmed that the buy ended');
      if (!stopStatus || TERMINAL.includes(stopStatus.status) || !targetStatus || TERMINAL.includes(targetStatus.status)) {
        throw new NotSentError('IBKR protective orders are no longer working');
      }
      const contract = await contractOf(r, ibkrKey(opened.contractId));
      const increments = await r.g.priceIncrements(contract.conId);
      let nextStop: number | null = stopStatus.auxPrice ?? null;
      if (stops.stopLossRate !== undefined) {
        const rounded = roundToTick(stops.stopLossRate, increments, 'up');
        if (rounded !== stops.stopLossRate) throw new NotSentError('IBKR stop rate is not on a tick, so the edit would not settle');
        nextStop = rounded;
      }
      let nextTarget: number | null = targetStatus.lmtPrice ?? null;
      if (stops.takeProfitRate !== undefined) {
        const rounded = roundToTick(stops.takeProfitRate, increments, 'up');
        if (rounded !== stops.takeProfitRate) throw new NotSentError('IBKR target rate is not on a tick, so the edit would not settle');
        nextTarget = rounded;
      }
      if (nextStop !== null && nextTarget !== null && !(nextStop < nextTarget)) throw new NotSentError('Stop and target are out of order');
      const modified: { intent: OwnIntent; status: IbOrderStatus; order: Omit<IbOrder, 'transmit'> }[] = [];
      const orderRef = requestId.slice(0, 64);
      if (stops.stopLossRate !== undefined && nextStop !== null) {
        modified.push({
          intent: stopIntent,
          status: stopStatus,
          order: { orderId: stopIntent.orderId, parentId: opened.orderId, action: 'SELL', orderType: 'STP', totalQuantity: lot.remaining, auxPrice: nextStop, tif: 'GTC', account: session.account, orderRef },
        });
      }
      if (stops.takeProfitRate !== undefined && nextTarget !== null) {
        modified.push({
          intent: targetIntent,
          status: targetStatus,
          order: { orderId: targetIntent.orderId, parentId: opened.orderId, action: 'SELL', orderType: 'LMT', totalQuantity: lot.remaining, lmtPrice: nextTarget, tif: 'GTC', account: session.account, orderRef },
        });
      }
      const orders: IbOrder[] = modified.map((entry, idx) => ({ ...entry.order, transmit: idx === modified.length - 1 }));
      const expectation: IbEditExpectation = {
        editOrders: modified.map(({ intent, status }) => ({
          clientId: intent.clientId,
          orderId: intent.orderId,
          permId: status.permId,
          conId: intent.contractId,
          account: session.account,
          action: 'SELL' as const,
          totalQuantity: lot.remaining,
        })),
      };
      // A failed read or paced check sent nothing. Once placement can start, a timeout may hide an applied edit.
      await withPreSend(() => { r.check(); dispatching = true; }, () => gateway.place(contract, orders, expectation));
      return { accepted: true as const };
    } catch (error) {
      throw dispatching ? error : unsent(error);
    } finally {
      if (lockedLot !== undefined) editingLots.delete(lockedLot);
    }
  }

  async function search(symbol: string): Promise<Instrument<number>[]> {
    const r = begin();
    const trimmed = symbol.trim();
    if (!trimmed) return [];
    const contracts = await r.g.searchContracts(trimmed);
    return contracts.map(c => ({
      instrumentId: c.conId,
      symbol: loopSymbolOf(c),
      displayName: c.longName ?? loopSymbolOf(c),
      exchangeId: null,
      isCurrentlyTradable: !(c.ineligibilityReasons && c.ineligibilityReasons.length > 0),
      currentRate: null,
    }));
  }

  async function instruments(ids: readonly number[]): Promise<Record<string, unknown>[]> {
    const r = begin();
    const out: Record<string, unknown>[] = [];
    for (const id of ids) {
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      const contract = await r.g.contract(id);
      if (!contract) continue;
      out.push({
        instrumentId: contract.conId,
        symbol: loopSymbolOf(contract),
        displayName: contract.longName ?? loopSymbolOf(contract),
        currency: contract.currency,
        exchange: contract.exchange,
      });
    }
    return out;
  }

  async function rates(ids: readonly number[]): Promise<Rate<number>[]> {
    const r = begin();
    const out: Rate<number>[] = [];
    for (const id of ids) {
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      const q = await r.g.quote(id);
      // Accept only live level-1 snapshots (marketDataType === 1, non-delayed tickType).
      if (q.marketDataType !== 1) continue;
      if (q.tickType !== null && q.tickType >= 66) continue;
      if (q.ask === null || !Number.isFinite(q.ask) || !(q.ask > 0)) continue;
      if (q.bid === null || !Number.isFinite(q.bid) || !(q.bid > 0)) continue;
      // Held stocks are valued by these, so another contract's answer or a crossed market is no price.
      if (q.conId !== id || q.ask < q.bid) continue;
      const lastExecution = q.last !== undefined && q.last !== null && Number.isFinite(q.last) && q.last > 0 ? q.last : null;
      const date = q.sourceTimeMs !== null && Number.isFinite(q.sourceTimeMs) ? new Date(q.sourceTimeMs).toISOString() : null;
      out.push({ instrumentId: id, ask: q.ask, bid: q.bid, lastExecution, date });
    }
    return out;
  }

  async function candles(id: number, interval: CandleInterval, count: number): Promise<CandleReply> {
    if (!Number.isSafeInteger(id) || id <= 0) throw new NotSentError('Not an IBKR instrument');
    if (!Number.isSafeInteger(count) || count < 1) throw new NotSentError('Invalid candle count');
    if (interval !== 'OneDay' && interval !== 'FiveMinutes') {
      throw new NotSentError(`IBKR candles serve daily and 5-minute bars only, not ${interval}`);
    }
    const r = begin();
    const contract = await r.g.contract(id);
    if (!contract) throw new NotSentError('IBKR contract is not readable');
    const capped = Math.min(count, VERIFIED_CAPABILITIES.historyBarCap);
    const barSizeSetting = interval === 'OneDay' ? '1 day' : '5 mins';
    const durationStr = interval === 'OneDay'
      ? (Math.ceil(capped * 1.6) <= 365 ? `${Math.max(1, Math.ceil(capped * 1.6))} D` : `${Math.min(5, Math.ceil(capped / 250))} Y`)
      : `${Math.min(30, Math.max(1, Math.ceil(capped / 60)))} D`;
    const req: IbHistoricalRequest = {
      contract,
      endDateTime: '',
      durationStr,
      barSizeSetting,
      whatToShow: contract.secType === 'CASH' ? 'MIDPOINT' : 'TRADES',
      useRTH: 1,
      formatDate: 2,
    };
    const raw = await r.g.historicalData(req);
    const parsed: Candle[] = [];
    let rejected = 0;
    for (const bar of raw) {
      const fromDate = candleTimeIso(bar.time);
      const volume = bar.volume === null ? null : (Number.isFinite(bar.volume) && bar.volume >= 0 ? bar.volume : NaN);
      const valid = fromDate !== null
        && [bar.open, bar.high, bar.low, bar.close].every(v => Number.isFinite(v) && v > 0)
        && bar.high >= Math.max(bar.open, bar.close, bar.low)
        && bar.low <= Math.min(bar.open, bar.close, bar.high)
        && (volume === null || Number.isFinite(volume));
      if (!valid) {
        rejected += 1;
        continue;
      }
      parsed.push({ fromDate, open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume });
    }
    parsed.sort((a, b) => a.fromDate.localeCompare(b.fromDate));
    return { bars: parsed.slice(-capped), rejected };
  }

  // A lot with units left is protected while its one stop and one target both work at IBKR, or while a sale of it works
  // or has filled; any other is recorded as unprotected, and a lot that is sold, being sold or protected loses its record.
  // A filled stop or target counts as a sale: the other leg's cancel can be read before the fill's execution is trusted,
  // and that lot is leaving, not exposed. A lot that a close of this broker is working on is left to that close, which
  // records it if it stops after a cancel; so is a lot a close began or finished on since these statuses were read.
  // A lot this reading does not list keeps its record, since nothing shows it safe.
  function keepProtectionRecord(r: Request, statuses: IbOrderStatus[], lots: ReturnType<typeof projectRecordedLots>, countsBefore: Map<string, number>) {
    const kept = new Set(ledger.unprotected().map(item => item.lotId));
    const intents = ledger.intents();
    for (const lot of lots) {
      if (closingLots.has(lot.lotId) || closeCounts.get(lot.lotId) !== countsBefore.get(lot.lotId)) continue;
      const ofLot = intents.filter(item => item.lotId === lot.lotId);
      const opening = ofLot.find(item => item.role === 'open');
      const workingOne = (role: OwnIntent['role']) => { const found = ofLot.filter(item => item.role === role); return found.length === 1 && working(statusOf(ledger, statuses, found[0])); };
      const missing = (['stop', 'target'] as const).filter(role => !workingOne(role));
      const leaving = ofLot.some(item => { const status = statusOf(ledger, statuses, item); return item.role !== 'open' && (status?.status === 'Filled' || (item.role === 'sale' && working(status))); });
      if (lot.remaining < 1 || leaving || missing.length === 0) {
        if (kept.has(lot.lotId)) r.ledger.clearUnprotected(lot.lotId);
      } else if (opening) {
        r.ledger.markUnprotected({ lotId: lot.lotId, positionId: opening.orderId, contractId: lot.contractId, missing: [...missing], since: new Date(clock.now()).toISOString(), reason: `IBKR shows no working ${missing.join(' or ')} for it` });
      }
    }
  }

  // The one account summary row for a tag in a currency, or NaN when it is missing, repeated or not a number.
  const figure = (rows: readonly { tag: string; value: string; currency: string }[], tag: string, currency: string) => {
    const found = rows.filter(row => row.tag === tag && row.currency === currency);
    return found.length === 1 && found[0].value.trim() !== '' ? Number(found[0].value) : NaN;
  };

  // Net liquidation moves with every price, so only the cash itself is compared at dispatch.
  const cashRowsOf = (rows: IbBuyExpectation['buy']['cash']) => rows.filter(row => row.tag !== 'NetLiquidation');

  async function dollarMoney(r: Request) {
    if (baseCurrency !== 'USD') throw new Error('IBKR cash is read in US dollars only');
    const rows = await r.g.accountSummary(['TotalCashValue', 'NetLiquidation']);
    const cash = figure(rows, 'TotalCashValue', 'USD'), net = figure(rows, 'NetLiquidation', 'USD');
    if (!Number.isFinite(cash) || cash < 0) throw new Error('IBKR cash is not readable');
    return { cashDollars: cash, equityDollars: Number.isFinite(net) ? net : null, cashAsOfMs: null, cashRows: cashRowsOf(rows) };
  }

  // Pounds are turned into dollars at the live bid, the fewer dollars of the two sides. Sale proceeds that have
  // not settled are left out, and an unreadable or negative figure refuses rather than reading as cash.
  async function sterlingMoney(r: Request) {
    const rows = await r.g.accountSummary(['TotalCashValue', 'SettledCash', 'NetLiquidation']);
    const total = figure(rows, 'TotalCashValue', 'GBP'), settled = figure(rows, 'SettledCash', 'GBP'), net = figure(rows, 'NetLiquidation', 'GBP');
    if (!Number.isFinite(total) || total < 0 || !Number.isFinite(settled) || settled < 0) throw new Error('IBKR cash is not readable');
    const { bid, asOfMs } = await sterlingRate(r);
    return { cashDollars: Math.min(total, settled) * bid, equityDollars: Number.isFinite(net) ? net * bid : null, cashAsOfMs: asOfMs, cashRows: cashRowsOf(rows) };
  }

  async function sterlingRate(r: Request): Promise<{ bid: number; ask: number; asOfMs: number }> {
    const contract = await r.g.contractBySymbol('GBPUSD');
    if (!contract || contract.secType !== 'CASH' || contract.symbol !== 'GBP' || contract.currency !== 'USD') throw new NotSentError('IBKR pound rate is not readable');
    return liveSides(await r.g.quote(contract.conId), contract.conId, 'pound rate');
  }

  // Both sides of a live level-1 quote: a delayed, frozen, one-sided, crossed or old one, or one that names no
  // source time, is no rate to judge money by.
  function liveSides(q: IbQuote, conId: number, what: string): { bid: number; ask: number; asOfMs: number } {
    const { bid, ask } = q;
    if (q.conId !== conId || q.marketDataType !== 1 || (q.tickType !== null && q.tickType >= 66) ||
        bid === null || ask === null || !Number.isFinite(bid) || !Number.isFinite(ask) || !(bid > 0) || !(ask >= bid)) throw new NotSentError(`IBKR ${what} is not a live two-sided quote`);
    const age = q.sourceTimeMs === null ? NaN : clock.now() - q.sourceTimeMs;
    if (!(age >= 0 && age <= quoteMaxAgeMs)) throw new NotSentError(`IBKR ${what} has no source time within the last ${quoteMaxAgeMs / 1000} seconds`);
    return { bid, ask, asOfMs: q.sourceTimeMs! };
  }

  // What a buy costs on top of its price, all in dollars: the market spread, IBKR's what-if commission, the
  // conversion charge and stamp duty. A charge in pounds is turned at the ask, the more dollars of the two sides.
  async function dollarCosts(order: OpenOrder): Promise<DatedCostQuote> {
    const { charges } = await quoteCosts(order);
    const r = begin();
    const contract = await contractOf(r, order.instrument);
    const magnifier = contract.priceMagnifier && contract.priceMagnifier > 0 ? contract.priceMagnifier : 1;
    const { bid, ask, asOfMs } = liveSides(await r.g.quote(contract.conId), contract.conId, 'quote');
    // A fill is valued only with its fee in dollars, so a dollar stock quoted another commission is not bought.
    if (contract.currency === 'USD' && charges.some(charge => charge.kind === 'commission' && charge.currency !== 'USD')) throw new NotSentError('IBKR quoted the commission in a currency other than US dollars, which a fill cannot be valued in');
    const all = [{ kind: 'marketSpread', amount: (ask - bid) * order.units / magnifier, currency: contract.currency }, ...charges];
    const rate = all.some(charge => charge.currency === 'GBP') ? await sterlingRate(r) : null;
    const pounds = rate?.ask ?? null;
    return { asOfMs: Math.min(asOfMs, rate?.asOfMs ?? asOfMs), charges: all.map(charge => {
      if (!Number.isFinite(charge.amount) || charge.amount < 0) throw new Error(`IBKR ${charge.kind} is not readable`);
      if (charge.currency === 'USD') return charge;
      if (charge.currency !== 'GBP' || pounds === null) throw new Error(`IBKR quoted a charge in ${charge.currency}, which this engine cannot turn into dollars`);
      return { kind: charge.kind, amount: charge.amount * pounds, currency: 'USD' };
    }) };
  }

  // What one working buy will still take from the live engine's cash, in whole cents: its limit value and the
  // charges IBKR quotes for it. An order that cannot be priced this way throws, and buys wait for it to end.
  async function commitmentCents(r: Request, conId: number | undefined, units: number, limit: number | undefined): Promise<{ cents: number; asOfMs: number }> {
    if (conId === undefined || !(units >= 0) || limit === undefined || !(limit > 0)) throw new Error('A working buy at IBKR names no contract, size or limit price, so the cash it takes is unknown');
    if (units === 0) return { cents: 0, asOfMs: Infinity };
    const contract = await contractOf(r, ibkrKey(conId));
    if (contract.secType !== 'STK') throw new Error('A working buy at IBKR is not a stock order, so the cash it takes is unknown');
    const { charges, asOfMs } = await dollarCosts({ symbol: loopSymbolOf(contract), instrument: ibkrKey(conId), units, limitRate: limit, stopLossRate: 0, takeProfitRate: 0 });
    const magnifier = contract.priceMagnifier && contract.priceMagnifier > 0 ? contract.priceMagnifier : 1;
    const value = units * limit / magnifier;
    if (contract.currency !== 'USD' && contract.currency !== 'GBP') throw new Error(`A working buy at IBKR is priced in ${contract.currency}, which this engine cannot turn into dollars`);
    const rate = contract.currency === 'GBP' ? await sterlingRate(r) : null;
    const dollars = value * (rate?.ask ?? 1);
    return { cents: Math.ceil((dollars + charges.reduce((sum, charge) => sum + charge.amount, 0)) * 100 - 1e-9), asOfMs: Math.min(asOfMs, rate?.asOfMs ?? asOfMs) };
  }

  async function reading(): Promise<PaperReading> {
    const r = begin();
    let money: Awaited<ReturnType<typeof dollarMoney | typeof sterlingMoney>> = { cashDollars: 0, equityDollars: null, cashAsOfMs: null, cashRows: [] };
    let cashError: string | null = null;
    // On the live engine unreadable buying power holds buys and nothing else: the holdings below are still
    // read, so an exit does not wait for the cash or the pound rate.
    const unreadable = (error: unknown) => {
      if (!real) throw error;
      cashError = error instanceof Error ? error.message : 'IBKR cash is not readable';
    };
    try { money = options.isa ? await sterlingMoney(r) : await dollarMoney(r); } catch (error) { unreadable(error); }
    const countsBefore = new Map(closeCounts);
    const statuses = await allStatuses(r);
    const { lots, trusted, executions } = await lotsNow(r, statuses);
    const venuePositions = await ownPositions(r);
    const ownBuys = ledger.intents()
      .filter(item => item.role === 'open' && item.limitCents !== undefined && !TERMINAL.includes(statusOf(ledger, statuses, item)?.status ?? 'PendingSubmit'));
    let heldOrders = ownBuys.map(item => ({ orderId: item.orderId, cents: item.limitCents! }));
    let held = heldOrders.reduce((sum, item) => sum + item.cents, 0);
    // The paper engine holds its own buys' limit value. The live one also reserves their charges, and every
    // other buy working in the account, such as one placed by hand.
    if (real) {
      try {
        // A status that reports a fill its executions do not show yet, or shows less of, leaves those shares in
        // neither the lots nor the working buys, so the open cap cannot be judged until they agree.
        // The same holds for a stop, target or sale: its loss stays out of the book until its execution arrives.
        for (const item of ledger.intents()) {
          const executed = unitsOf(trustedFor(trusted, item));
          if (relatedRows(ledger, statuses, item).related.some(report => report.filled !== executed)) {
            throw new Error('IBKR reports a fill of an order of this engine that its executions do not match yet');
          }
        }
        heldOrders = [];
        let quotedMs = money.cashAsOfMs ?? Infinity;
        const commit = async (conId: number | undefined, units: number, limit: number | undefined) => {
          const { cents, asOfMs } = await commitmentCents(r, conId, units, limit);
          quotedMs = Math.min(quotedMs, asOfMs);
          return cents;
        };
        for (const item of ownBuys) {
          const row = statusOf(ledger, statuses, item);
          // The cash reserved rests on what this engine saved, so any report of the order with another size or limit
          // is not explained.
          if (relatedRows(ledger, statuses, item).related.some(report => !report.completed &&
              (report.filled + report.remaining !== item.units || report.lmtPrice === undefined || notionalCents(item.units, report.lmtPrice) !== item.limitCents))) {
            throw new Error('A working buy of this engine reports another size or limit at IBKR, so the cash it takes is unknown');
          }
          heldOrders.push({ orderId: item.orderId, cents: await commit(item.contractId, row?.remaining ?? item.units, item.limitCents! / 100 / item.units) });
        }
        held = heldOrders.reduce((sum, item) => sum + item.cents, 0);
        const ownRows = new Set(ownBuys.map(item => statusOf(ledger, statuses, item)?.permId).filter(id => id !== undefined && id > 0));
        const others = statuses.filter(row => !row.completed && row.action !== 'SELL' && !TERMINAL.includes(row.status) && (row.account === undefined || row.account === session.account) &&
          !ownRows.has(row.permId) && !ownBuys.some(item => item.clientId === row.clientId && item.orderId === row.orderId));
        for (const row of others) {
          if (row.action !== 'BUY') throw new Error('A working order at IBKR names no side, so the cash it takes is unknown');
          held += await commit(row.conId, row.remaining, row.lmtPrice);
        }
        if (Number.isFinite(quotedMs)) money.cashAsOfMs = quotedMs;
      } catch (error) { unreadable(error); }
    }
    const remaining = lots.filter(lot => lot.remaining > 0);
    const gaps = new Map(real ? remaining.map(lot => [lot.contractId, uncorroborated(venuePositions, lot.contractId,
      remaining.filter(item => item.contractId === lot.contractId).reduce((sum, item) => sum + item.remaining, 0))]) : []);
    const shortfall = [...gaps.values()].find(reason => reason !== null) ?? null;
    const positions = lots.filter(lot => lot.remaining > 0).map(lot => {
      const opening = ledger.intents().find(item => item.lotId === lot.lotId && item.role === 'open')!;
      const stopIntent = ledger.intents().find(item => item.lotId === lot.lotId && item.role === 'stop');
      const targetIntent = ledger.intents().find(item => item.lotId === lot.lotId && item.role === 'target');
      const stopStatus = stopIntent ? statusOf(ledger, statuses, stopIntent) : undefined;
      const targetStatus = targetIntent ? statusOf(ledger, statuses, targetIntent) : undefined;
      return {
        positionId: opening.orderId,
        instrument: ibkrKey(lot.contractId),
        // An uncorroborated lot has no known size, so the book is not valued and the loss rules hold buys.
        units: gaps.get(lot.contractId) ? null : lot.remaining,
        openRate: null,
        stopLossRate: stopStatus && !TERMINAL.includes(stopStatus.status) ? (stopStatus.auxPrice ?? null) : null,
        takeProfitRate: targetStatus && !TERMINAL.includes(targetStatus.status) ? (targetStatus.lmtPrice ?? null) : null,
      };
    });
    keepProtectionRecord(r, statuses, lots, countsBefore);
    r.check();
    return { cashCents: cashError !== null ? 0 : Math.max(0, Math.floor(money.cashDollars * 100 + 1e-6) - held), heldOrders, positions, venuePositions, working: statuses.filter(item => !item.completed),
      equityDollars: money.equityDollars, cashError, shortfall, cashAsOfMs: money.cashAsOfMs, cashRows: money.cashRows,
      statuses, executions: validatedExecutions(executions).map(toRecorded) };
  }

  return Object.freeze({
    venue: IBKR,
    capabilities,
    costs: IBKR_COSTS,
    key: ibkrKey,
    native: ibkrContractId,
    async portfolio(): Promise<Portfolio> {
      const { cashCents, heldOrders, positions } = await reading();
      return { cashCents, heldOrders, positions };
    },
    reading,
    // Whole shares only; checks contract details and reqAccountUpdates TradingType-S (fail-closed if unreadable)
    // for buys, while keeping canClose true for verified found contracts so closes never stall.
    async eligibility(symbols: readonly string[]): Promise<Eligibility[]> {
      const r = begin();
      const buyHeld = session.buyRefusal();
      const contracts = await Promise.all(symbols.map(symbol => r.g.contractBySymbol(symbol)));
      const values = symbols.length > 0 ? await r.g.accountValues() : [];
      const tradingType = values.find(row => row.tag === 'TradingType-S');
      const accountAllowsStocks = Boolean(tradingType && /STK/i.test(tradingType.value));
      return symbols.map((symbol, index) => {
        const contract = contracts[index];
        const found = contract !== null;
        // Loop caps always read .L prices as pence, so refuse LSE buys unless priceMagnifier === 100.
        const lseSymbolOrRoute = found && (isLseContract(contract) || symbol.toUpperCase().endsWith('.L'));
        const lsePenceOk = !lseSymbolOrRoute || contract.priceMagnifier === 100;
        const blockedByContract = !found
          || !lsePenceOk
          || (contract.secType !== undefined && contract.secType !== 'STK')
          || (contract.ineligibilityReasons !== undefined && contract.ineligibilityReasons.length > 0)
          || (contract.orderTypes !== undefined && !contract.orderTypes.split(',').map(item => item.trim()).includes('LMT'));
        const buyAllowed = found && accountAllowsStocks && !blockedByContract && buyHeld === null;
        return {
          symbol,
          instrument: found ? ibkrKey(contract.conId) : null,
          canOpen: buyAllowed && verified,
          canClose: found && verified,
          allowOpenPosition: buyAllowed,
          allowEntryOrders: buyAllowed,
          fractionalUnits: false,
          maxUnits: found ? MAX_UNITS_PER_ORDER : null,
          minimumCents: found ? 0 : null,
          allowedOrderQuantityType: null,
          unitsQuantityType: 'shares',
        };
      });
    },
    open, lookupOpen, close, lookupClose, cancel,
    unprotected: () => ledger.unprotected(),
    // The exits the app did not send itself, valued from the trusted executions of one reconciled read. An exit
    // the app sent is recorded by its own sale's lookup, so a lot sold in part by protection and in part by a sale
    // reports only the protective part here, and each exit is recorded once with its own units, fees and reason.
    async closedPositions(since: string) {
      const r = begin();
      const statuses = await allStatuses(r);
      const { lots, trusted } = await lotsNow(r, statuses);
      const out = [];
      for (const lot of lots.filter(item => item.bought > 0 && item.remaining === 0)) {
        const bound = ledger.bindings().filter(item => item.lotId === lot.lotId);
        const mine = trusted.filter(item => bound.some(entry => entry.clientId === item.clientId && entry.orderId === item.orderId));
        const roleOf = (item: RecordedExecution) => ledger.intents().find(entry => entry.clientId === item.clientId && entry.orderId === item.orderId)?.role;
        const buys = mine.filter(item => item.side === 'BOT'), exits = mine.filter(item => item.side === 'SLD' && roleOf(item) !== 'sale');
        if (exits.length === 0) continue;
        const contract = await r.g.contract(lot.contractId);
        if (!contract || contract.currency !== 'USD') continue;
        const buyFill = fillOf(buys, contract), exitFill = fillOf(exits, contract);
        if (!buyFill || !exitFill) continue;
        const closedAt = exitFill.at;
        if (closedAt.slice(0, 10) < since) continue;
        const opening = ledger.intents().find(item => item.lotId === lot.lotId && item.role === 'open')!;
        const roles = new Set(exits.map(roleOf));
        // The buy's fee is shared out by units, so the exits of one lot add up to the lot's whole result.
        const fees = buyFill.feesUsd * exitFill.units / buyFill.units + exitFill.feesUsd;
        out.push({ positionId: opening.orderId, instrument: ibkrKey(lot.contractId), units: exitFill.units, closeRate: exitFill.price, closedAt, stopLossRate: null, takeProfitRate: null,
          exit: roles.size === 1 && roles.has('stop') ? 'stop-loss' as const : roles.size === 1 && roles.has('target') ? 'take-profit' as const : 'other' as const,
          netProfitUsd: (exitFill.price - buyFill.price) * exitFill.units - fees, feesUsd: fees });
      }
      return out;
    },
    editStops,
    search,
    instruments,
    rates,
    candles,
    quoteCosts: real ? dollarCosts : quoteCosts,
  } as PaperBroker);
}
