import { NotSentError } from '../../errors.ts';
import type { IbAccountRow, IbContract, IbExecution, IbGateway, IbOrder, IbOrderStatus, IbOrderStatusName, IbPriceIncrement, IbQuote, IbWhatIf } from './gateway.ts';

// The part of @stoqey/ib's IBApi this file calls and listens to, as documented for the TWS API. Typing
// the dependency narrowly keeps the pinned package's own typings out of the rest of the engine and lets a
// recorded event stream drive the same code a live Gateway would.
export interface IbApiLike {
  on(event: string, listener: (...args: any[]) => void): unknown;
  reqManagedAccts(): unknown;
  reqAccountSummary(reqId: number, group: string, tags: string): unknown;
  cancelAccountSummary(reqId: number): unknown;
  reqPositions(): unknown;
  reqAllOpenOrders(): unknown;
  reqExecutions(reqId: number, filter: Record<string, never>): unknown;
  reqContractDetails(reqId: number, contract: Record<string, unknown>): unknown;
  reqMarketRule(marketRuleId: number): unknown;
  reqMktData(reqId: number, contract: Record<string, unknown>, genericTickList: string, snapshot: boolean, regulatorySnapshot: boolean): unknown;
  placeOrder(id: number, contract: Record<string, unknown>, order: Record<string, unknown>): unknown;
  cancelOrder(orderId: number): unknown;
}

// Gateway's paper ports: IB Gateway 4002, Trader Workstation 7497. The live ports (4001, 7496) and any
// other host are refused before an endpoint reaches the SDK.
export function assertPaperEndpoint(host: string, port: number): void {
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) throw new NotSentError('IBKR Gateway must run on this computer');
  if (port !== 4002 && port !== 7497) throw new NotSentError('IBKR port is not a paper port');
}

const STATUSES: readonly string[] = ['PendingSubmit', 'PendingCancel', 'PreSubmitted', 'Submitted', 'ApiCancelled', 'Cancelled', 'Filled', 'Inactive'];

export function createStoqeyGateway(api: IbApiLike, options: { timeoutMs?: number } = {}): IbGateway & { handshake(): void } {
  const timeoutMs = options.timeoutMs ?? 10_000;
  let reqId = 1000;
  let nextValid: number | null = null;
  let accounts = '';
  const statuses = new Map<number, IbOrderStatus>();
  const reports = new Map<string, { commission: number | null; currency: string | null }>();
  const waiting = new Set<(event: string, args: unknown[]) => void>();
  const disconnectListeners: (() => void)[] = [];
  const accountListeners: ((list: string) => void)[] = [];
  const emit = (event: string, ...args: unknown[]) => { for (const waiter of [...waiting]) waiter(event, args); };
  const listen = (event: string, handler: (...args: any[]) => void) => api.on(event, (...args: unknown[]) => { handler(...args); emit(event, ...args); });

  listen('nextValidId', (id: number) => { nextValid = id; });
  listen('managedAccounts', (list: string) => { accounts = list; for (const item of accountListeners) item(list); });
  listen('disconnected', () => { nextValid = null; accounts = ''; for (const item of disconnectListeners) item(); });
  listen('orderStatus', (orderId: number, status: string, filled: number, remaining: number, avgFillPrice: number, permId: number) => {
    if (STATUSES.includes(status)) statuses.set(orderId, { orderId, permId, status: status as IbOrderStatusName, filled, remaining, avgFillPrice });
  });
  listen('commissionReport', (report: { execId?: string; commission?: number; currency?: string }) => {
    if (report.execId) reports.set(report.execId, { commission: Number.isFinite(report.commission) ? report.commission! : null, currency: report.currency ?? null });
  });

  for (const event of ['accountSummary', 'accountSummaryEnd', 'position', 'positionEnd', 'openOrder', 'openOrderEnd', 'execDetails', 'execDetailsEnd', 'contractDetails', 'contractDetailsEnd', 'marketRule', 'tickPrice', 'tickSnapshotEnd', 'marketDataType', 'error']) {
    api.on(event, (...args: unknown[]) => emit(event, ...args));
  }

  // Collects events until done says the answer is complete; a missing answer is an error, never an empty reading.
  function gather<T>(start: () => void, done: (event: string, args: unknown[], sink: T[]) => boolean, sink: T[] = []): Promise<T[]> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiting.delete(waiter); reject(new Error('IBKR request timed out')); }, timeoutMs);
      const waiter = (event: string, args: unknown[]) => {
        if (event === 'error' && args[0] === -1) return;
        if (done(event, args, sink)) { clearTimeout(timer); waiting.delete(waiter); resolve(sink); }
      };
      waiting.add(waiter);
      start();
    });
  }

  const contractOf = (details: any): IbContract => ({ conId: details.contract.conId, symbol: details.contract.symbol, currency: details.contract.currency, exchange: details.contract.primaryExch ?? details.contract.exchange });

  async function details(query: Record<string, unknown>) {
    const id = ++reqId;
    const rows = await gather<any>(() => api.reqContractDetails(id, query), (event, args, sink) => {
      if (event === 'contractDetails' && args[0] === id) sink.push(args[1]);
      return (event === 'contractDetailsEnd' && args[0] === id) || (event === 'error' && args[0] === id);
    });
    return rows;
  }

  const toApiOrder = (order: IbOrder): Record<string, unknown> => ({
    orderId: order.orderId, parentId: order.parentId, action: order.action, orderType: order.orderType, totalQuantity: order.totalQuantity,
    lmtPrice: order.lmtPrice, auxPrice: order.auxPrice, tif: order.tif, transmit: order.transmit, account: order.account, orderRef: order.orderRef, whatIf: order.whatIf ?? false,
  });
  const apiContract = (contract: IbContract) => ({ conId: contract.conId, symbol: contract.symbol, currency: contract.currency, exchange: 'SMART', secType: 'STK' });

  return {
    // Asks for the account list and order ids a connection answers on its own; the connect call itself is not here.
    handshake() { api.reqManagedAccts(); },
    async nextOrderId() {
      if (nextValid === null) throw new NotSentError('IBKR order id is not known on this connection');
      const id = nextValid; nextValid += 3; return id;
    },
    async managedAccounts() { return accounts; },
    async accountSummary(tags) {
      const id = ++reqId;
      try {
        return await gather<IbAccountRow>(() => api.reqAccountSummary(id, 'All', tags.join(',')), (event, args, sink) => {
          if (event === 'accountSummary' && args[0] === id) sink.push({ tag: String(args[2]), value: String(args[3]), currency: String(args[4]) });
          return event === 'accountSummaryEnd' && args[0] === id;
        });
      } finally { api.cancelAccountSummary(id); }
    },
    async positions() {
      return (await gather<{ account: string; conId: number; pos: number; avgCost: number }>(() => api.reqPositions(), (event, args, sink) => {
        if (event === 'position') sink.push({ account: String(args[0]), conId: (args[1] as { conId: number }).conId, pos: Number(args[2]), avgCost: Number(args[3]) });
        return event === 'positionEnd';
      }));
    },
    async openOrderStatuses() {
      await gather<never>(() => api.reqAllOpenOrders(), event => event === 'openOrderEnd');
      return [...statuses.values()];
    },
    async executions() {
      const id = ++reqId;
      const rows = await gather<IbExecution>(() => api.reqExecutions(id, {}), (event, args, sink) => {
        if (event === 'execDetails' && args[0] === id) {
          const e = args[2] as { execId: string; orderId: number; permId: number; clientId: number; acctNumber: string; side: string; shares: number; price: number; time: string };
          const contract = args[1] as { conId: number };
          sink.push({ execId: e.execId, orderId: e.orderId, permId: e.permId, clientId: e.clientId, conId: contract.conId, account: e.acctNumber, side: e.side === 'BOT' ? 'BOT' : 'SLD', shares: e.shares, price: e.price, at: e.time, commission: null, commissionCurrency: null });
        }
        return event === 'execDetailsEnd' && args[0] === id;
      });
      return rows.map(row => { const report = reports.get(row.execId); return report ? { ...row, commission: report.commission, commissionCurrency: report.currency } : row; });
    },
    async priceIncrements(conId) {
      const [first] = await details({ conId });
      const ruleId = Number(String(first?.marketRuleIds ?? '').split(',')[0]);
      if (!first || !Number.isSafeInteger(ruleId)) throw new Error('IBKR gave no market rule');
      const rule = await gather<IbPriceIncrement>(() => api.reqMarketRule(ruleId), (event, args, sink) => {
        if (event === 'marketRule' && args[0] === ruleId) for (const item of args[1] as { lowEdge: number; increment: number }[]) sink.push({ lowEdge: item.lowEdge, increment: item.increment });
        return event === 'marketRule' && args[0] === ruleId;
      });
      return rule;
    },
    async contract(conId) { const [first] = await details({ conId }); return first ? contractOf(first) : null; },
    async contractBySymbol(symbol) { const rows = await details({ symbol, secType: 'STK', currency: 'USD', exchange: 'SMART' }); return rows.length === 1 ? contractOf(rows[0]) : null; },
    async quote(conId): Promise<IbQuote> {
      const id = ++reqId;
      const quote: IbQuote = { conId, ask: null, bid: null, marketDataType: null, tickType: null, sourceTimeMs: null };
      await gather<never>(() => api.reqMktData(id, { conId, exchange: 'SMART' }, '', true, false), (event, args) => {
        if (event === 'tickPrice' && args[0] === id) {
          if (args[1] === 2 || args[1] === 67) { quote.ask = Number(args[2]); quote.tickType = Number(args[1]); }
          if (args[1] === 1 || args[1] === 66) quote.bid = Number(args[2]);
        }
        if (event === 'marketDataType' && args[0] === id) quote.marketDataType = Number(args[1]);
        return event === 'tickSnapshotEnd' && args[0] === id;
      });
      // Gateway's tick carries no source time, so a quote from here never counts as fresh.
      return quote;
    },
    async place(contract, orders) {
      if (orders.length === 0 || orders[orders.length - 1].transmit !== true || orders.slice(0, -1).some(order => order.transmit)) throw new NotSentError('Only the last order of a placement transmits');
      for (const order of orders) api.placeOrder(order.orderId, apiContract(contract), toApiOrder(order));
    },
    async whatIf(contract, order): Promise<IbWhatIf> {
      const id = order.orderId || ++reqId;
      let answer: IbWhatIf = { commission: null, commissionCurrency: null };
      await gather<never>(() => api.placeOrder(id, apiContract(contract), toApiOrder({ ...order, orderId: id, whatIf: true, transmit: false })), (event, args) => {
        if (event === 'openOrder' && args[0] === id) {
          const state = args[3] as { commission?: number; commissionCurrency?: string };
          answer = { commission: Number.isFinite(state.commission) && state.commission! < 1e300 ? state.commission! : null, commissionCurrency: state.commissionCurrency ?? null };
          return true;
        }
        return false;
      });
      return answer;
    },
    async cancel(orderId) { api.cancelOrder(orderId); },
    onDisconnect(listener) { disconnectListeners.push(listener); },
    onManagedAccounts(listener) { accountListeners.push(listener); },
  };
}
