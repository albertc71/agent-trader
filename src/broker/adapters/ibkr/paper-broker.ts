import { NotSentError, BrokerUnconfirmedError } from '../../errors.ts';
import type { BrokerAdapter, CloseState, CostQuote, Eligibility, InstrumentKey, OpenOrder, OpenState, Portfolio, VenueCapabilities } from '../../adapter.ts';
import type { IbContract, IbExecution, IbGateway, IbOrder, IbOrderStatus, IbPriceIncrement } from './gateway.ts';
import { IBKR, IBKR_CAPABILITIES, IBKR_COSTS, ibkrContractId, ibkrKey } from './venue.ts';
import { projectRecordedLots } from './execution-reconciliation.ts';
import type { RecordedExecution, RecordedOrderBinding } from './execution-reconciliation.ts';
import type { PaperSession } from './paper-session.ts';

// The journal's side of lot ownership. A contract id names an instrument, not a lot, so a sale is sized
// only from a lot the journal bound to an order this app sent.
export interface LotLedger {
  bindings(): RecordedOrderBinding[];
  trustedExecutions(): RecordedExecution[];
  bind(binding: RecordedOrderBinding): void;
}

export interface PaperBrokerOptions {
  gateway: IbGateway;
  session: PaperSession;
  ledger: LotLedger;
  clientId: number;
  // The currency of the account's cash; a buy in another currency pays the 0.03% conversion charge.
  baseCurrency: string;
  // Whether a paper run has shown IBKR accepts an IOC parent with linked stop and target. Nothing offline
  // can show it, so it starts unverified and the broker then refuses every buy before it is written.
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

export function createPaperIbkrBroker(options: PaperBrokerOptions): BrokerAdapter {
  const { gateway, session, ledger, clientId, baseCurrency } = options;
  const verified = options.protection === 'verified';
  // Orders this broker sent, by parent order id: the children that protect it and the lot it opened.
  const protection = new Map<number, { stopOrderId: number; targetOrderId: number; conId: number }>();
  const closing = new Map<number, { orderId: number; lotId: string; conId: number }>();

  const contractOf = async (instrument: InstrumentKey): Promise<IbContract> => {
    const conId = ibkrContractId(instrument);
    if (conId === null) throw new NotSentError('Not an IBKR instrument');
    const contract = await gateway.contract(conId);
    if (!contract || contract.conId !== conId) throw new NotSentError('IBKR contract is not readable');
    return contract;
  };

  // Lots come from the executions this app already trusted, never from a fresh Gateway answer alone:
  // Gateway's execution window is short, so a lot held longer would otherwise vanish. Gateway's answer
  // only has to agree with what is trusted; a new or changed execution of our own orders blocks until
  // it is reconciled.
  async function lotsNow() {
    const executions: IbExecution[] = await gateway.executions();
    const trusted = ledger.trustedExecutions();
    const known = new Map(trusted.map(item => [item.execId, item]));
    const ours = new Set(ledger.bindings().map(item => `${item.clientId}:${item.orderId}`));
    for (const execution of executions.filter(item => ours.has(`${item.clientId}:${item.orderId}`)).map(toRecorded)) {
      const before = known.get(execution.execId);
      if (!before) throw new Error('IBKR execution is not reconciled yet');
      if (JSON.stringify([before.account, before.clientId, before.orderId, before.permId, before.contractId, before.side, before.shares]) !==
          JSON.stringify([execution.account, execution.clientId, execution.orderId, execution.permId, execution.contractId, execution.side, execution.shares])) throw new Error('IBKR execution changed since it was trusted');
    }
    return { executions, lots: projectRecordedLots(session.account, ledger.bindings(), trusted, trusted) };
  }

  const toRecorded = (execution: IbExecution): RecordedExecution => ({
    account: execution.account, clientId: execution.clientId, orderId: execution.orderId, permId: execution.permId,
    contractId: execution.conId, execId: execution.execId, side: execution.side, shares: execution.shares,
  });

  async function open(order: OpenOrder, requestId: string, beforeWrite?: () => void) {
    if (!verified) throw new NotSentError('IBKR IOC protection is not verified; buys are not sent');
    session.assertConfirmed();
    if (!Number.isSafeInteger(order.units) || order.units < 1) throw new NotSentError('IBKR buys are whole shares');
    if (!(order.stopLossRate > 0 && order.stopLossRate < order.limitRate && order.limitRate < order.takeProfitRate)) throw new NotSentError('Stop, limit and target are out of order');
    const contract = await contractOf(order.instrument);
    const increments = await gateway.priceIncrements(contract.conId);
    const limit = roundToTick(order.limitRate, increments, 'down');
    const stop = roundToTick(order.stopLossRate, increments, 'up');
    const target = roundToTick(order.takeProfitRate, increments, 'up');
    if (!(stop < limit && limit < target)) throw new NotSentError('Rounded stop, limit and target are out of order');
    const parentId = await gateway.nextOrderId();
    const base = { account: session.account, totalQuantity: order.units, orderRef: requestId.slice(0, 64) };
    const orders: IbOrder[] = [
      { ...base, orderId: parentId, action: 'BUY', orderType: 'LMT', lmtPrice: limit, tif: 'IOC', transmit: false },
      { ...base, orderId: parentId + 1, parentId, action: 'SELL', orderType: 'STP', auxPrice: stop, tif: 'GTC', transmit: false },
      { ...base, orderId: parentId + 2, parentId, action: 'SELL', orderType: 'LMT', lmtPrice: target, tif: 'GTC', transmit: true },
    ];
    // The caller's guard runs last, immediately before the write, and the identity is read once more after it.
    beforeWrite?.();
    session.assertConfirmed();
    try { await gateway.place(contract, orders); } catch (error) {
      if (error instanceof NotSentError) throw error;
      throw new BrokerUnconfirmedError(error instanceof Error ? error.message : 'unreadable', 'IBKR');
    }
    protection.set(parentId, { stopOrderId: parentId + 1, targetOrderId: parentId + 2, conId: contract.conId });
    return { orderId: parentId };
  }

  const terminal = (status: IbOrderStatus | undefined) => status !== undefined && ['Filled', 'Cancelled', 'ApiCancelled', 'Inactive'].includes(status.status);

  async function lookupOpen(expected: { orderId: number; instrument: InstrumentKey; symbol?: string }): Promise<OpenState> {
    session.assertConfirmed();
    const conId = ibkrContractId(expected.instrument);
    if (conId === null) return { state: 'unknown' };
    const statuses = await gateway.openOrderStatuses();
    const status = statuses.find(item => item.orderId === expected.orderId);
    if (!status) return { state: 'unknown' };
    const { executions } = await gateway.executions().then(list => ({ executions: list.filter(item => item.orderId === expected.orderId && item.clientId === clientId) }));
    if (executions.some(item => item.conId !== conId || item.account !== session.account)) return { state: 'unknown' };
    const executed = executions.reduce((sum, item) => sum + item.shares, 0);
    // The status and the executions are two reports of one fact; when they differ the state stays unknown.
    if (executed !== status.filled) return { state: 'unknown' };
    if (status.permId > 0 && !ledger.bindings().some(item => item.clientId === clientId && item.orderId === expected.orderId)) {
      ledger.bind({ account: session.account, lotId: `lot-${expected.orderId}`, clientId, orderId: expected.orderId, permId: status.permId, contractId: conId, side: 'BOT' });
    }
    const fill = fillOf(executions);
    switch (status.status) {
      case 'PendingSubmit': case 'PreSubmitted': case 'PendingCancel': return executed > 0 ? { state: 'partial' } : { state: 'pending', waitingForMarket: false };
      case 'Submitted': return executed > 0 ? { state: 'partial' } : { state: 'pending', waitingForMarket: false };
      case 'Inactive': return executed > 0 ? { state: 'unknown' } : { state: 'rejected', executed: false };
      case 'Cancelled': case 'ApiCancelled':
        return executed > 0 ? { state: 'partial-terminal', orderId: expected.orderId, positionId: expected.orderId, ...(fill ? { fill } : {}) } : { state: 'cancelled', executed: false };
      case 'Filled': {
        const guard = protection.get(expected.orderId);
        const exitStatus = guard ? statuses.filter(item => item.orderId === guard.stopOrderId || item.orderId === guard.targetOrderId).find(item => item.status === 'Filled') : undefined;
        if (exitStatus) return { state: 'filled-closed', positionId: expected.orderId, ...(fill ? { fill } : {}) };
        return { state: 'filled', orderId: expected.orderId, positionId: expected.orderId, ...(fill ? { fill } : {}) };
      }
      default: return { state: 'unknown' };
    }
  }

  // A fill is reported only for dollar executions with a dollar commission; anything else leaves it absent.
  function fillOf(executions: IbExecution[]) {
    if (executions.length === 0 || executions.some(item => item.commission === null || item.commissionCurrency !== 'USD')) return undefined;
    const units = executions.reduce((sum, item) => sum + item.shares, 0);
    const price = executions.reduce((sum, item) => sum + item.price * item.shares, 0) / units;
    return { price, units, at: executions[executions.length - 1].at, conversionRate: 1, feesUsd: executions.reduce((sum, item) => sum + (item.commission ?? 0), 0) };
  }

  async function close(positionId: number, instrument: InstrumentKey, requestId: string, beforeWrite?: () => void) {
    session.assertConfirmed();
    const conId = ibkrContractId(instrument);
    if (conId === null) throw new NotSentError('Not an IBKR instrument');
    if (closing.has(positionId)) throw new NotSentError('A sale of this lot is already open');
    const { lots } = await lotsNow();
    const bound = ledger.bindings().find(item => item.orderId === positionId && item.clientId === clientId && item.side === 'BOT');
    const lot = bound ? lots.find(item => item.lotId === bound.lotId) : undefined;
    if (!bound || !lot || lot.contractId !== conId || bound.account !== session.account) throw new NotSentError('The journal owns no such lot');
    if (lot.remaining < 1) throw new NotSentError('The lot has nothing left to sell');
    const contract = await contractOf(instrument);
    const guard = protection.get(positionId);
    const orderId = await gateway.nextOrderId();
    beforeWrite?.();
    session.assertConfirmed();
    // The protective orders go first so a sale and a stop cannot both sell the lot.
    if (guard) { await gateway.cancel(guard.stopOrderId); await gateway.cancel(guard.targetOrderId); }
    try {
      await gateway.place(contract, [{ orderId, action: 'SELL', orderType: 'MKT', totalQuantity: lot.remaining, tif: 'DAY', transmit: true, account: session.account, orderRef: requestId.slice(0, 64) }]);
    } catch (error) {
      if (error instanceof NotSentError) throw error;
      throw new BrokerUnconfirmedError(error instanceof Error ? error.message : 'unreadable', 'IBKR');
    }
    closing.set(positionId, { orderId, lotId: bound.lotId, conId });
    return { orderId };
  }

  async function lookupClose(orderId: number): Promise<CloseState> {
    session.assertConfirmed();
    const statuses = await gateway.openOrderStatuses();
    const status = statuses.find(item => item.orderId === orderId);
    if (!status) return { state: 'unknown' };
    const executed = (await gateway.executions()).filter(item => item.orderId === orderId && item.clientId === clientId).reduce((sum, item) => sum + item.shares, 0);
    if (executed !== status.filled) return { state: 'unknown' };
    const entry = [...closing.entries()].find(([, sale]) => sale.orderId === orderId);
    const positionId = entry?.[0];
    // The sale joins the lot only once Gateway has given it a permanent id.
    if (entry && status.permId > 0 && !ledger.bindings().some(item => item.clientId === clientId && item.orderId === orderId)) {
      ledger.bind({ account: session.account, lotId: entry[1].lotId, clientId, orderId, permId: status.permId, contractId: entry[1].conId, side: 'SLD' });
    }
    switch (status.status) {
      case 'PendingSubmit': case 'PreSubmitted': case 'PendingCancel': case 'Submitted': return { state: executed > 0 ? 'partial' : 'pending' };
      case 'Inactive': return executed > 0 ? { state: 'unknown' } : { state: 'rejected', executed: false };
      case 'Cancelled': case 'ApiCancelled': return executed > 0 ? { state: 'terminal-partial' } : { state: 'cancelled', executed: false };
      case 'Filled': return positionId === undefined ? { state: 'unknown' } : { state: 'filled', positionId, remainingUnits: 0 };
      default: return { state: 'unknown' };
    }
  }

  async function cancel(orderId: number, _requestId: string, beforeWrite?: () => void) {
    session.assertConfirmed();
    beforeWrite?.();
    session.assertConfirmed();
    await gateway.cancel(orderId);
    return { accepted: true as const };
  }

  async function quoteCosts(order: OpenOrder): Promise<CostQuote> {
    session.assertConfirmed();
    const contract = await contractOf(order.instrument);
    const whatIf = await gateway.whatIf(contract, { orderId: 0, action: 'BUY', orderType: 'LMT', totalQuantity: order.units, lmtPrice: order.limitRate, tif: 'IOC', transmit: false, whatIf: true, account: session.account, orderRef: 'what-if' });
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
      session.assertConfirmed();
      const rows = await gateway.accountSummary(['TotalCashValue']);
      const cash = rows.filter(row => row.tag === 'TotalCashValue' && row.currency === baseCurrency);
      if (cash.length !== 1) throw new Error('IBKR cash is not readable');
      const { lots } = await lotsNow();
      const positions = lots.filter(lot => lot.remaining > 0).map(lot => {
        const bound = ledger.bindings().find(item => item.lotId === lot.lotId && item.side === 'BOT')!;
        return { positionId: bound.orderId, instrument: ibkrKey(lot.contractId), units: lot.remaining, openRate: null, stopLossRate: null, takeProfitRate: null };
      });
      return { cashCents: Math.floor(Number(cash[0].value) * 100), heldOrders: [], positions };
    },
    // Whole shares only; a stock can open only once protection is verified, so unverified answers canOpen false.
    async eligibility(symbols: readonly string[]): Promise<Eligibility[]> {
      session.assertConfirmed();
      return Promise.all(symbols.map(async symbol => {
        const contract = await gateway.contractBySymbol(symbol);
        const found = contract !== null;
        return { symbol, instrument: found ? ibkrKey(contract.conId) : null, canOpen: found && verified, canClose: found, allowOpenPosition: found, allowEntryOrders: found,
          fractionalUnits: false, maxUnits: found ? MAX_UNITS_PER_ORDER : null, minimumCents: found ? 0 : null, allowedOrderQuantityType: null, unitsQuantityType: 'shares' };
      }));
    },
    open, lookupOpen, close, lookupClose, cancel,
    closedPositions: async () => [],
    editStops: async () => { throw new NotSentError('IBKR protective orders are not edited; cancel and replace is a later step'); },
    search: unavailable, instruments: unavailable, rates: unavailable, candles: unavailable,
    quoteCosts,
  } as BrokerAdapter);
}
