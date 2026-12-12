import { NotSentError, BrokerUnconfirmedError } from '../../errors.ts';
import type { BrokerAdapter, CloseState, CostQuote, Eligibility, InstrumentKey, OpenOrder, OpenState, Portfolio, VenueCapabilities } from '../../adapter.ts';
import type { IbContract, IbExecution, IbGateway, IbOrder, IbOrderStatus, IbPriceIncrement } from './gateway.ts';
import { isGatewayStandIn } from './gateway-stand-in.ts';
import { IBKR, IBKR_CAPABILITIES, IBKR_COSTS, ibkrContractId, ibkrKey } from './venue.ts';
import { projectRecordedLots } from './execution-reconciliation.ts';
import { bindOwnOrders, checkAgainstTrusted, isoExecutionTime, ownIntent, reconcileOwn, statusOf, TERMINAL, validatedExecutions } from './own-orders.ts';
import type { LotLedger } from './own-orders.ts';
import type { OwnIntent } from './recorded-stores.ts';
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
}

// IBKR sets no minimum order value, so one whole share is the floor; the per-order share cap is this engine's own.
export const MAX_UNITS_PER_ORDER = 10_000;
const FX_BPS = 3;
const STAMP_DUTY_BPS = 50;

const VERIFIED_CAPABILITIES: VenueCapabilities = Object.freeze({
  ...IBKR_CAPABILITIES,
  orderTypes: Object.freeze(['limit-ioc'] as const),
  attachedStops: true,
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

type Reads = Pick<IbGateway, 'nextOrderId' | 'accountSummary' | 'openOrderStatuses' | 'completedOrders' | 'executions' | 'priceIncrements' | 'contract' | 'contractBySymbol' | 'whatIf'>;

export function createPaperIbkrBroker(options: PaperBrokerOptions): BrokerAdapter {
  const { gateway, session, ledger, clientId, baseCurrency } = options;
  const verified = options.protection === 'verified';
  if (verified && !isGatewayStandIn(gateway)) throw new Error('IBKR protection is not verified on a real connection; only a stand-in gateway may be given it');

  // One request, one connection: reads answer only while the epoch the request began in still stands, so a
  // reconnect between two steps ends the request instead of letting it finish on the new connection.
  function begin() {
    const token = session.begin();
    const read = async <T>(work: Promise<T>): Promise<T> => { const value = await work; session.assertCurrent(token); return value; };
    const g: Reads = {
      nextOrderId: () => read(gateway.nextOrderId()),
      accountSummary: tags => read(gateway.accountSummary(tags)),
      openOrderStatuses: () => read(gateway.openOrderStatuses()),
      completedOrders: () => read(gateway.completedOrders()),
      executions: () => read(gateway.executions().then(validatedExecutions)),
      priceIncrements: conId => read(gateway.priceIncrements(conId)),
      contract: conId => read(gateway.contract(conId)),
      contractBySymbol: symbol => read(gateway.contractBySymbol(symbol)),
      whatIf: (contract, order) => read(gateway.whatIf(contract, order)),
    };
    return { token, g, check: () => session.assertCurrent(token) };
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
    bindOwnOrders(ledger, statuses);
    const executions: IbExecution[] = await r.g.executions();
    checkAgainstTrusted(session.account, executions, ledger);
    const trusted = ledger.trustedExecutions();
    return { executions, lots: projectRecordedLots(session.account, ledger.bindings(), trusted, trusted) };
  }

  async function open(order: OpenOrder, requestId: string, beforeWrite?: () => void) {
    refuseUnverified();
    const r = begin();
    if (!Number.isSafeInteger(order.units) || order.units < 1 || order.units > MAX_UNITS_PER_ORDER) throw new NotSentError('IBKR buys are whole shares within the per-order maximum');
    if (!(order.stopLossRate > 0 && order.stopLossRate < order.limitRate && order.limitRate < order.takeProfitRate)) throw new NotSentError('Stop, limit and target are out of order');
    const contract = await contractOf(r, order.instrument);
    const increments = await r.g.priceIncrements(contract.conId);
    const limit = roundToTick(order.limitRate, increments, 'down');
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
    const intents = [{ ...intent(parentId, 'open', 'BOT'), limitCents: Math.ceil(limit * order.units * 100) }, intent(parentId + 1, 'stop', 'SLD'), intent(parentId + 2, 'target', 'SLD')];
    ledger.addIntents(intents);
    // The caller's guard runs last, immediately before the write, and the identity is read once more after it.
    try { beforeWrite?.(); r.check(); } catch (error) { ledger.dropIntents(intents); throw error; }
    try { await gateway.place(contract, orders); } catch (error) {
      // Refused before anything left: the intents describe orders that were never sent, so they go.
      if (error instanceof NotSentError) { ledger.dropIntents(intents); throw error; }
      throw new BrokerUnconfirmedError(error instanceof Error ? error.message : 'unreadable', 'IBKR');
    }
    return { orderId: parentId };
  }

  // The fill only when every execution is in dollars (contract and commission) and carries a readable time.
  function fillOf(executions: IbExecution[], contract: IbContract) {
    if (contract.currency !== 'USD' || executions.length === 0) return undefined;
    if (executions.some(item => item.commission === null || !Number.isFinite(item.commission) || item.commissionCurrency !== 'USD' || !Number.isFinite(item.price) || !(item.price > 0) || !Number.isFinite(item.shares) || !(item.shares > 0) || isoExecutionTime(item.at) === null)) return undefined;
    const units = executions.reduce((sum, item) => sum + item.shares, 0);
    const price = executions.reduce((sum, item) => sum + item.price * item.shares, 0) / units;
    const times = executions.map(item => isoExecutionTime(item.at)!).sort();
    return { price, units, at: times[times.length - 1], conversionRate: 1, feesUsd: executions.reduce((sum, item) => sum + (item.commission ?? 0), 0) };
  }

  async function lookupOpen(expected: { orderId: number; instrument: InstrumentKey; symbol?: string }): Promise<OpenState> {
    const r = begin();
    const conId = ibkrContractId(expected.instrument);
    const intent = ownIntent(ledger, clientId, expected.orderId);
    if (conId === null || !intent || intent.role !== 'open' || intent.contractId !== conId || intent.account !== session.account) return { state: 'unknown' };
    const statuses = await allStatuses(r);
    const status = statusOf(ledger, statuses, intent);
    if (!status) return { state: 'unknown' };
    const executions = (await r.g.executions()).filter(item => item.orderId === expected.orderId && item.clientId === clientId);
    if (executions.some(item => item.conId !== conId || item.account !== session.account || item.side !== 'BOT' || (status.permId > 0 && item.permId !== status.permId))) return { state: 'unknown' };
    const executed = executions.reduce((sum, item) => sum + item.shares, 0);
    // The status and the executions are two reports of one fact; when they differ the state stays unknown.
    if (executed !== status.filled) return { state: 'unknown' };
    bindOwnOrders(ledger, statuses);
    switch (status.status) {
      case 'PendingSubmit': case 'PreSubmitted': case 'PendingCancel': case 'Submitted':
        return executed > 0 ? { state: 'partial' } : { state: 'pending', waitingForMarket: false };
      case 'Inactive': return executed > 0 ? { state: 'unknown' } : { state: 'rejected', executed: false };
      case 'Cancelled': case 'ApiCancelled': case 'Filled': {
        if (executed === 0) return { state: 'cancelled', executed: false };
        // The state, what is left and the fill all come from one validated read checked against the trusted
        // executions; a lot that cannot be read leaves the lookup failing, never answering from the first read.
        const now = await lotsNow(r, statuses);
        const lot = now.lots.find(item => item.lotId === intent.lotId);
        if (!lot) return { state: 'unknown' };
        const own = now.executions.filter(item => item.orderId === expected.orderId && item.clientId === clientId);
        if (own.reduce((sum, item) => sum + item.shares, 0) !== executed) return { state: 'unknown' };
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

  async function close(positionId: number, instrument: InstrumentKey, requestId: string, beforeWrite?: () => void) {
    refuseUnverified();
    const r = begin();
    const conId = ibkrContractId(instrument);
    if (conId === null) throw new NotSentError('Not an IBKR instrument');
    const opened = ownIntent(ledger, clientId, positionId);
    if (!opened || opened.role !== 'open' || opened.contractId !== conId || opened.account !== session.account) throw new NotSentError('The journal owns no such lot');
    let statuses = await allStatuses(r);
    const first = await lotsNow(r, statuses);
    const firstLot = first.lots.find(item => item.lotId === opened.lotId);
    if (!firstLot || firstLot.contractId !== conId) throw new NotSentError('The journal owns no such lot');
    if (firstLot.remaining < 1) throw new NotSentError('The lot has nothing left to sell');
    const contract = await contractOf(r, instrument);
    // The first reservation is the lot's one durable owner, so a second close, or a restart, cannot sell it
    // twice. Whoever holds it releases it on every path that ends before a sale intent is written.
    try { ledger.reserveSale(opened.lotId); } catch (error) { throw new NotSentError(error instanceof Error ? error.message : 'A sale of this lot is already open'); }
    let orderId: number;
    let sale: OwnIntent;
    try {
      // The protective orders go first so a sale and a stop cannot both sell the lot, and the sale waits
      // until Gateway has said each one ended.
      const guards = protective(opened.lotId);
      // Exactly this lot's saved stop and target: a ledger that lost one must not let an empty set pass.
      if (guards.length !== 2 || guards.filter(item => item.role === 'stop').length !== 1 || guards.filter(item => item.role === 'target').length !== 1) throw new Error('IBKR protective orders of this lot are not both saved');
      // Each child and the parent are corroborated before anything is cancelled, and the parent has to have ended.
      const parentNow = statusOf(ledger, statuses, opened);
      if (!parentNow || !TERMINAL.includes(parentNow.status)) throw new Error('IBKR has not confirmed that the buy ended');
      const live = guards.filter(guard => { const status = statusOf(ledger, statuses, guard); if (!status) throw new Error('IBKR protective order is not corroborated'); return !TERMINAL.includes(status.status); });
      for (const guard of live) { r.check(); await gateway.cancel(guard.orderId); }
      statuses = await allStatuses(r);
      const ended = [opened, ...guards].map(item => ({ item, status: statusOf(ledger, statuses, item) }));
      for (const { item, status } of ended) {
        if (!status || !TERMINAL.includes(status.status)) throw new Error('IBKR has not confirmed that the protective orders ended');
      }
      // A protective order may have filled meanwhile: trust what Gateway now reports, then size from what is left.
      reconcileOwn(session.account, await r.g.executions(), ledger);
      const after = await lotsNow(r, statuses);
      // A terminal order's reported fill has to be in the trusted executions before it can size a sale.
      const trustedUnits = (item: OwnIntent) => ledger.trustedExecutions().filter(exec => exec.clientId === item.clientId && exec.orderId === item.orderId).reduce((sum, exec) => sum + exec.shares, 0);
      for (const { item, status } of ended) if (status && trustedUnits(item) !== status.filled) throw new Error('IBKR reported a fill that is not in the trusted executions yet');
      const lot = after.lots.find(item => item.lotId === opened.lotId);
      if (!lot || lot.remaining < 1) throw new NotSentError('The lot has nothing left to sell');
      orderId = await r.g.nextOrderId();
      sale = { clientId, orderId, role: 'sale', lotId: opened.lotId, account: session.account, contractId: conId, side: 'SLD', units: lot.remaining };
      ledger.markSale(opened.lotId, sale);
    } catch (error) { ledger.releaseSale(opened.lotId); throw error; }
    const lotUnits = sale.units;
    try {
      beforeWrite?.();
      r.check();
      await gateway.place(contract, [{ orderId, action: 'SELL', orderType: 'MKT', totalQuantity: lotUnits, tif: 'DAY', transmit: true, account: session.account, orderRef: requestId.slice(0, 64) }]);
    } catch (error) {
      if (error instanceof NotSentError) { ledger.releaseSale(opened.lotId); throw error; }
      throw new BrokerUnconfirmedError(error instanceof Error ? error.message : 'unreadable', 'IBKR');
    }
    return { orderId };
  }

  async function lookupClose(orderId: number): Promise<CloseState> {
    const r = begin();
    const intent = ownIntent(ledger, clientId, orderId);
    if (!intent || intent.role !== 'sale' || intent.side !== 'SLD' || intent.account !== session.account) return { state: 'unknown' };
    const statuses = await allStatuses(r);
    const status = statusOf(ledger, statuses, intent);
    if (!status) return { state: 'unknown' };
    const executions = (await r.g.executions()).filter(item => item.orderId === orderId && item.clientId === clientId);
    if (executions.some(item => item.conId !== intent.contractId || item.account !== session.account || item.side !== 'SLD' || (status.permId > 0 && item.permId !== status.permId))) return { state: 'unknown' };
    const executed = executions.reduce((sum, item) => sum + item.shares, 0);
    if (executed !== status.filled) return { state: 'unknown' };
    // The sale joins the lot only once Gateway has given it a permanent id.
    bindOwnOrders(ledger, statuses);
    switch (status.status) {
      case 'PendingSubmit': case 'PreSubmitted': case 'PendingCancel': case 'Submitted': return { state: executed > 0 ? 'partial' : 'pending' };
      case 'Inactive': return executed > 0 ? { state: 'unknown' } : { state: 'rejected', executed: false };
      case 'Cancelled': case 'ApiCancelled': return executed > 0 ? { state: 'terminal-partial' } : { state: 'cancelled', executed: false };
      case 'Filled': {
        const opening = ledger.intents().find(item => item.lotId === intent.lotId && item.role === 'open');
        if (!opening || executed !== intent.units) return { state: 'unknown' };
        // What is left of the lot comes from the reconciled ledger; a lot that cannot be read leaves it unknown.
        const lot = (await lotsNow(r, statuses).catch(() => undefined))?.lots.find(item => item.lotId === intent.lotId);
        if (!lot) return { state: 'unknown' };
        const contract = await r.g.contract(intent.contractId);
        const fill = contract ? fillOf(executions, contract) : undefined;
        return { state: 'filled', positionId: opening.orderId, remainingUnits: lot.remaining > 0 ? 1 as const : 0 as const, ...(fill ? { fill } : {}) };
      }
      default: return { state: 'unknown' };
    }
  }

  async function cancel(orderId: number, _requestId: string, beforeWrite?: () => void) {
    refuseUnverified();
    const r = begin();
    const intent = ownIntent(ledger, clientId, orderId);
    if (!intent || intent.account !== session.account) throw new NotSentError('IBKR order is not one this engine sent');
    if (!statusOf(ledger, await allStatuses(r), intent)) throw new NotSentError('IBKR order is not one this engine sent');
    beforeWrite?.();
    r.check();
    await gateway.cancel(orderId);
    return { accepted: true as const };
  }

  async function quoteCosts(order: OpenOrder): Promise<CostQuote> {
    const r = begin();
    const contract = await contractOf(r, order.instrument);
    const whatIf = await r.g.whatIf(contract, { orderId: 0, action: 'BUY', orderType: 'LMT', totalQuantity: order.units, lmtPrice: order.limitRate, tif: 'IOC', transmit: false, whatIf: true, account: session.account, orderRef: 'what-if' });
    if (whatIf.commission === null || whatIf.commissionCurrency === null) throw new Error('IBKR gave no commission for the order');
    const notional = order.units * order.limitRate;
    const charges = [{ kind: 'commission', amount: whatIf.commission, currency: whatIf.commissionCurrency }];
    if (contract.currency !== baseCurrency) charges.push({ kind: 'fx', amount: notional * FX_BPS / 10_000, currency: contract.currency });
    if (contract.exchange === 'LSE' && contract.currency === 'GBP') charges.push({ kind: 'sdrt', amount: notional * STAMP_DUTY_BPS / 10_000, currency: contract.currency });
    return { charges };
  }

  const unavailable = async (): Promise<never> => { throw new NotSentError('IBKR data stays code-only; this call is not served here'); };

  return Object.freeze({
    venue: IBKR,
    capabilities: verified ? VERIFIED_CAPABILITIES : IBKR_CAPABILITIES,
    costs: IBKR_COSTS,
    key: ibkrKey,
    native: ibkrContractId,
    async portfolio(): Promise<Portfolio> {
      const r = begin();
      if (baseCurrency !== 'USD') throw new Error('IBKR cash is read in US dollars only');
      const rows = await r.g.accountSummary(['TotalCashValue']);
      const cash = rows.filter(row => row.tag === 'TotalCashValue' && row.currency === 'USD');
      const dollars = cash.length === 1 && cash[0].value.trim() !== '' ? Number(cash[0].value) : NaN;
      if (!Number.isFinite(dollars) || dollars < 0) throw new Error('IBKR cash is not readable');
      const statuses = await allStatuses(r);
      const { lots } = await lotsNow(r, statuses);
      // A buy still working holds its limit value, so the cash left is what a new order may spend.
      const heldOrders = ledger.intents()
        .filter(item => item.role === 'open' && item.limitCents !== undefined && !TERMINAL.includes(statusOf(ledger, statuses, item)?.status ?? 'PendingSubmit'))
        .map(item => ({ orderId: item.orderId, cents: item.limitCents! }));
      const held = heldOrders.reduce((sum, item) => sum + item.cents, 0);
      const positions = lots.filter(lot => lot.remaining > 0).map(lot => {
        const opening = ledger.intents().find(item => item.lotId === lot.lotId && item.role === 'open')!;
        return { positionId: opening.orderId, instrument: ibkrKey(lot.contractId), units: lot.remaining, openRate: null, stopLossRate: null, takeProfitRate: null };
      });
      return { cashCents: Math.max(0, Math.floor(dollars * 100) - held), heldOrders, positions };
    },
    // Whole shares only; a stock can open only once protection is verified, so unverified answers canOpen false.
    async eligibility(symbols: readonly string[]): Promise<Eligibility[]> {
      const r = begin();
      return Promise.all(symbols.map(async symbol => {
        const contract = await r.g.contractBySymbol(symbol);
        const found = contract !== null;
        return { symbol, instrument: found ? ibkrKey(contract.conId) : null, canOpen: found && verified, canClose: found && verified, allowOpenPosition: found, allowEntryOrders: found,
          fractionalUnits: false, maxUnits: found ? MAX_UNITS_PER_ORDER : null, minimumCents: found ? 0 : null, allowedOrderQuantityType: null, unitsQuantityType: 'shares' };
      }));
    },
    open, lookupOpen, close, lookupClose, cancel,
    // As far as Gateway's execution window reaches: a lot whose trusted executions are not all in the answer is left out.
    async closedPositions(since: string) {
      const r = begin();
      const statuses = await allStatuses(r);
      const { lots, executions: reported } = await lotsNow(r, statuses);
      const out = [];
      for (const lot of lots.filter(item => item.bought > 0 && item.remaining === 0)) {
        const bound = ledger.bindings().filter(item => item.lotId === lot.lotId);
        const mine = reported.filter(item => bound.some(entry => entry.clientId === item.clientId && entry.orderId === item.orderId));
        const buys = mine.filter(item => item.side === 'BOT'), sells = mine.filter(item => item.side === 'SLD');
        const contract = await r.g.contract(lot.contractId);
        if (!contract || contract.currency !== 'USD' || buys.reduce((sum, item) => sum + item.shares, 0) !== lot.bought || sells.reduce((sum, item) => sum + item.shares, 0) !== lot.sold) continue;
        const everyone = [...buys, ...sells];
        if (everyone.some(item => item.commission === null || item.commissionCurrency !== 'USD' || isoExecutionTime(item.at) === null)) continue;
        const closedAt = sells.map(item => isoExecutionTime(item.at)!).sort().pop()!;
        if (closedAt.slice(0, 10) < since) continue;
        const units = lot.bought;
        const buyCost = buys.reduce((sum, item) => sum + item.price * item.shares, 0), sellProceeds = sells.reduce((sum, item) => sum + item.price * item.shares, 0);
        const fees = everyone.reduce((sum, item) => sum + (item.commission ?? 0), 0);
        const opening = ledger.intents().find(item => item.lotId === lot.lotId && item.role === 'open')!;
        const exitIntent = ledger.intents().find(item => item.lotId === lot.lotId && sells.some(sell => sell.orderId === item.orderId));
        out.push({ positionId: opening.orderId, instrument: ibkrKey(lot.contractId), units, closeRate: sellProceeds / lot.sold, closedAt, stopLossRate: null, takeProfitRate: null,
          exit: exitIntent?.role === 'stop' ? 'stop-loss' as const : exitIntent?.role === 'target' ? 'take-profit' as const : 'other' as const, netProfitUsd: sellProceeds - buyCost - fees, feesUsd: fees });
      }
      return out;
    },
    editStops: async () => { throw new NotSentError('IBKR protective orders are not edited; cancel and replace is a later step'); },
    search: unavailable, instruments: unavailable, rates: unavailable, candles: unavailable,
    quoteCosts,
  } as BrokerAdapter);
}
