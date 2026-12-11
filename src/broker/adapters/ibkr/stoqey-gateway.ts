import { NotSentError } from '../../errors.ts';
import type { IbAccountRow, IbContract, IbExecution, IbGateway, IbOrder, IbOrderStatus, IbOrderStatusName, IbPriceIncrement, IbQuote, IbWhatIf } from './gateway.ts';
import { isoExecutionTime } from './own-orders.ts';
import { isPaperAccountId } from './paper-session.ts';

// The part of @stoqey/ib's IBApi this file calls and listens to, as documented for the TWS API. Typing
// the dependency narrowly keeps the pinned package's own typings out of the rest of the engine and lets a
// recorded event stream drive the same code a live Gateway would. Connecting is left out on purpose: no
// call here opens a socket.
export interface IbApiLike {
  on(event: string, listener: (...args: any[]) => void): unknown;
  reqManagedAccts(): unknown;
  reqAccountSummary(reqId: number, group: string, tags: string): unknown;
  cancelAccountSummary(reqId: number): unknown;
  reqPositions(): unknown;
  cancelPositions(): unknown;
  reqAllOpenOrders(): unknown;
  reqCompletedOrders(apiOnly: boolean): unknown;
  reqExecutions(reqId: number, filter: Record<string, never>): unknown;
  reqContractDetails(reqId: number, contract: Record<string, unknown>): unknown;
  reqMarketRule(marketRuleId: number): unknown;
  reqMktData(reqId: number, contract: Record<string, unknown>, genericTickList: string, snapshot: boolean, regulatorySnapshot: boolean): unknown;
  placeOrder(id: number, contract: Record<string, unknown>, order: Record<string, unknown>): unknown;
  cancelOrder(orderId: number): unknown;
}

// Every event the wrapper listens to and every method it calls, so a check can hold the list against the
// SDK's own surface and see when the two drift apart.
export const LISTENED_EVENTS = Object.freeze(['nextValidId', 'managedAccounts', 'disconnected', 'orderStatus', 'commissionReport', 'accountSummary', 'accountSummaryEnd', 'position', 'positionEnd', 'openOrder', 'openOrderEnd', 'completedOrder', 'completedOrdersEnd', 'execDetails', 'execDetailsEnd', 'contractDetails', 'contractDetailsEnd', 'marketRule', 'tickPrice', 'tickSnapshotEnd', 'marketDataType', 'error']);
export const USED_METHODS = Object.freeze(['on', 'reqManagedAccts', 'reqAccountSummary', 'cancelAccountSummary', 'reqPositions', 'cancelPositions', 'reqAllOpenOrders', 'reqCompletedOrders', 'reqExecutions', 'reqContractDetails', 'reqMarketRule', 'reqMktData', 'placeOrder', 'cancelOrder']);

// Gateway's paper ports: IB Gateway 4002, Trader Workstation 7497. The live ports (4001, 7496) and any
// other host are refused before an endpoint reaches the SDK.
export function assertPaperEndpoint(host: string, port: number): void {
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) throw new NotSentError('IBKR Gateway must run on this computer');
  if (port !== 4002 && port !== 7497) throw new NotSentError('IBKR port is not a paper port');
}

// The only place an SDK object is built: the endpoint and client id are checked first, and the object
// comes back unconnected. The connect call is a separate step this file does not take.
export function createPaperGatewayClient(Api: new (options: { host: string; port: number; clientId: number }) => IbApiLike, options: { host: string; port: number; clientId: number; account: string; timeoutMs?: number }) {
  assertPaperEndpoint(options.host, options.port);
  if (!Number.isSafeInteger(options.clientId) || options.clientId < 0) throw new NotSentError('IBKR client id is not valid');
  const api = new Api({ host: options.host, port: options.port, clientId: options.clientId });
  // The SDK object stays inside the gateway: callers get no handle that could send an order or connect.
  return Object.freeze({ gateway: createStoqeyGateway(api, { account: options.account, timeoutMs: options.timeoutMs }) });
}

const STATUSES: readonly string[] = ['PendingSubmit', 'PendingCancel', 'PreSubmitted', 'Submitted', 'ApiCancelled', 'Cancelled', 'Filled', 'Inactive'];

interface Waiter { handle(event: string, args: unknown[]): void; abort(error: Error): void }

// account pins every request to the one paper account the engine expects. writes 'for-checks' lets an offline
// check observe how a placement would be shaped; the application factory never sets it, so place and cancel
// refuse at this boundary whatever the engine above does.
export function createStoqeyGateway(api: IbApiLike, options: { account: string; timeoutMs?: number; writes?: 'refused' | 'for-checks' }): IbGateway & { handshake(): void } {
  if (!isPaperAccountId(options.account)) throw new NotSentError('Expected account is not a paper account id');
  const timeoutMs = options.timeoutMs ?? 10_000;
  // Request ids live far above any order id, so one error id cannot belong to both.
  let reqId = 1_000_000_000;
  let epoch = 0;
  const reserved = new Set<number>();
  const poisoned = new Set<string>();
  let nextValid: number | null = null;
  let accounts = '';
  let statuses = new Map<number, IbOrderStatus>();
  const identities = new Map<number, Pick<IbOrderStatus, 'clientId' | 'conId' | 'account' | 'action'>>();
  const reports = new Map<string, { commission: number | null; currency: string | null }>();
  const waiting = new Set<Waiter>();
  const disconnectListeners: (() => void)[] = [];
  const accountListeners: ((list: string) => void)[] = [];
  const emit = (event: string, ...args: unknown[]) => { for (const waiter of [...waiting]) waiter.handle(event, args); };
  const abortAll = (message: string) => { for (const waiter of [...waiting]) waiter.abort(new NotSentError(message)); };
  // One path in for every event: the state handler runs first, then waiting requests see it.
  const listen = (event: string, handler: (...args: any[]) => void = () => {}) => api.on(event, (...args: unknown[]) => { handler(...args); emit(event, ...args); });

  listen('nextValidId', (id: number) => { nextValid = nextValid === null ? id : Math.max(nextValid, id); });
  listen('managedAccounts', (list: string) => { accounts = list; epoch += 1; poisoned.clear(); abortAll('IBKR account list changed during the request'); for (const item of accountListeners) item(list); });
  listen('disconnected', () => { nextValid = null; accounts = ''; epoch += 1; poisoned.clear(); reserved.clear(); reports.clear(); statuses = new Map(); identities.clear(); abortAll('IBKR connection ended during the request'); for (const item of disconnectListeners) item(); });
  listen('orderStatus', (orderId: number, status: string, filled: number, remaining: number, avgFillPrice: number, permId: number) => {
    if (STATUSES.includes(status)) statuses.set(orderId, { orderId, permId, status: status as IbOrderStatusName, filled, remaining, avgFillPrice });
  });
  listen('openOrder', (orderId: number, contract: { conId?: number }, order: { clientId?: number; account?: string; action?: string }) => {
    identities.set(orderId, { conId: contract?.conId, clientId: order?.clientId, account: order?.account, action: order?.action === 'BUY' || order?.action === 'SELL' ? order.action : undefined });
  });
  listen('commissionReport', (report: { execId?: string; commission?: number; currency?: string }) => {
    if (report.execId) reports.set(report.execId, { commission: Number.isFinite(report.commission) ? report.commission! : null, currency: report.currency ?? null });
  });
  for (const event of LISTENED_EVENTS) if (!['nextValidId', 'managedAccounts', 'disconnected', 'orderStatus', 'openOrder', 'commissionReport'].includes(event)) listen(event);

  // The one paper account every request is fenced to: Gateway names exactly one managed account and it is
  // a paper id, or the request does not start.
  const account = (): string => {
    const list = accounts.split(',').map(item => item.trim()).filter(Boolean);
    if (list.length !== 1 || !isPaperAccountId(list[0]) || list[0] !== options.account) throw new NotSentError('IBKR Gateway does not name exactly one paper account');
    return list[0];
  };

  // Collects events until done says the answer is complete; a missing answer is an error, never an empty
  // reading. An error Gateway sends for this request's id ends it; a disconnect ends every request.
  function gather<T>(start: () => void, done: (event: string, args: unknown[], sink: T[]) => boolean, sink: T[] = [], ids: readonly number[] = []): Promise<T[]> {
    return new Promise((resolve, reject) => {
      const finish = () => { clearTimeout(timer); waiting.delete(waiter); };
      const timer = setTimeout(() => { finish(); reject(new Error('IBKR request timed out')); }, timeoutMs);
      const waiter: Waiter = {
        // The SDK reports errors as (error, code, reqId, ...): the request id is the third argument.
        handle(event, args) {
          if (event === 'error') {
            if (typeof args[2] === 'number' && ids.includes(args[2])) { finish(); reject(new Error(`IBKR error ${String(args[1])} for the request: ${args[0] instanceof Error ? args[0].message : String(args[0])}`)); }
            return;
          }
          try { if (done(event, args, sink)) { finish(); resolve(sink); } } catch (error) { finish(); reject(error); }
        },
        abort(error) { finish(); reject(error); },
      };
      waiting.add(waiter);
      try { start(); } catch (error) { finish(); reject(error); }
    });
  }

  // Requests that carry no id share their answers, so two at once would mix them; they take turns.
  let turn: Promise<unknown> = Promise.resolve();
  // A queued read starts only on the connection it was asked on, and a read that timed out leaves its kind
  // refused until the connection resets, since its late end marker could close the next read of that kind.
  const serial = <T>(kind: string, work: () => Promise<T>): Promise<T> => {
    const asked = epoch;
    const guarded = async () => {
      if (asked !== epoch) throw new NotSentError('IBKR connection changed before the request started');
      if (poisoned.has(kind)) throw new NotSentError('An earlier IBKR read of this kind did not finish on this connection');
      try { return await work(); } catch (error) { if (error instanceof Error && /timed out/.test(error.message)) poisoned.add(kind); throw error; }
    };
    const next = turn.then(guarded, guarded);
    turn = next.catch(() => {});
    return next;
  };

  const contractOf = (row: any): IbContract => ({ conId: row.contract.conId, symbol: row.contract.symbol, currency: row.contract.currency, exchange: row.contract.primaryExch ?? row.contract.exchange });

  async function details(query: Record<string, unknown>) {
    account();
    const id = ++reqId;
    return gather<any>(() => api.reqContractDetails(id, query), (event, args, sink) => {
      if (event === 'contractDetails' && args[0] === id) sink.push(args[1]);
      return event === 'contractDetailsEnd' && args[0] === id;
    }, [], [id]);
  }

  const toApiOrder = (order: IbOrder): Record<string, unknown> => ({
    orderId: order.orderId, parentId: order.parentId, action: order.action, orderType: order.orderType, totalQuantity: order.totalQuantity,
    lmtPrice: order.lmtPrice, auxPrice: order.auxPrice, tif: order.tif, transmit: order.transmit, account: order.account, orderRef: order.orderRef, whatIf: order.whatIf ?? false,
  });
  const apiContract = (contract: IbContract) => ({ conId: contract.conId, symbol: contract.symbol, currency: contract.currency, exchange: 'SMART', secType: 'STK' });
  const statusList = (): IbOrderStatus[] => [...statuses.values()].map(status => ({ ...status, ...identities.get(status.orderId) }));
  // Order ids come from one sequence for every request that names an order, what-if included.
  const takeOrderId = (): number => {
    if (nextValid === null) throw new NotSentError('IBKR order id is not known on this connection');
    const id = nextValid; nextValid += 3; for (let step = 0; step < 3; step++) reserved.add(id + step); return id;
  };

  return {
    // Asks for the account list and order ids a connection answers on its own; the connect call itself is not here.
    handshake() { api.reqManagedAccts(); },
    async nextOrderId() { account(); return takeOrderId(); },
    async managedAccounts() { return accounts; },
    async accountSummary(tags) {
      const mine = account();
      const id = ++reqId;
      try {
        const rows = await gather<IbAccountRow & { account: string }>(() => api.reqAccountSummary(id, 'All', tags.join(',')), (event, args, sink) => {
          if (event === 'accountSummary' && args[0] === id) sink.push({ account: String(args[1]), tag: String(args[2]), value: String(args[3]), currency: String(args[4]) });
          return event === 'accountSummaryEnd' && args[0] === id;
        }, [], [id]);
        return rows.filter(row => row.account === mine).map(({ tag, value, currency }) => ({ tag, value, currency }));
      } finally { api.cancelAccountSummary(id); }
    },
    async positions() {
      const mine = account();
      return serial('positions', async () => {
        try {
          const rows = await gather<{ account: string; conId: number; pos: number; avgCost: number }>(() => api.reqPositions(), (event, args, sink) => {
            if (event === 'position') sink.push({ account: String(args[0]), conId: (args[1] as { conId: number }).conId, pos: Number(args[2]), avgCost: Number(args[3]) });
            return event === 'positionEnd';
          });
          return rows.filter(row => row.account === mine);
        } finally { api.cancelPositions(); }
      });
    },
    async openOrderStatuses() {
      account();
      return serial('open', async () => {
        await gather<never>(() => api.reqAllOpenOrders(), event => event === 'openOrderEnd');
        return statusList();
      });
    },
    async completedOrders() {
      const mine = account();
      return serial('completed', async () => {
        const rows = await gather<IbOrderStatus>(() => api.reqCompletedOrders(true), (event, args, sink) => {
          if (event === 'completedOrder') {
            const contract = args[0] as { conId: number }, order = args[1] as { orderId: number; permId: number; clientId: number; account: string; action: string; totalQuantity: number; filledQuantity: number }, state = args[2] as { status: string };
            const filled = Number(order.filledQuantity);
            if (STATUSES.includes(state.status) && order.account === mine && (order.action === 'BUY' || order.action === 'SELL')) {
              sink.push({ orderId: order.orderId, permId: order.permId, status: state.status as IbOrderStatusName, filled, remaining: Number(order.totalQuantity) - filled, avgFillPrice: 0, clientId: order.clientId, conId: contract.conId, account: order.account, action: order.action });
            }
          }
          return event === 'completedOrdersEnd';
        });
        return rows;
      });
    },
    async executions() {
      const mine = account();
      const id = ++reqId;
      const rows = await gather<IbExecution>(() => api.reqExecutions(id, {}), (event, args, sink) => {
        if (event === 'execDetails' && args[0] === id) {
          const e = args[2] as { execId: string; orderId: number; permId: number; clientId: number; acctNumber: string; side: string; shares: number; price: number; time: string };
          const contract = args[1] as { conId: number };
          if (e.acctNumber === mine) sink.push({ execId: e.execId, orderId: e.orderId, permId: e.permId, clientId: e.clientId, conId: contract.conId, account: e.acctNumber, side: e.side === 'BOT' ? 'BOT' : 'SLD', shares: e.shares, price: e.price, at: isoExecutionTime(e.time) ?? e.time, commission: null, commissionCurrency: null });
        }
        return event === 'execDetailsEnd' && args[0] === id;
      }, [], [id]);
      return rows.map(row => { const report = reports.get(row.execId); return report ? { ...row, commission: report.commission, commissionCurrency: report.currency } : row; });
    },
    // The tick rule is the one Gateway pairs with the SMART route the orders use: validExchanges and
    // marketRuleIds are parallel lists, and anything missing, blank or ambiguous is refused.
    async priceIncrements(conId) {
      const rows = await details({ conId });
      if (rows.length !== 1) throw new Error('IBKR gave no single contract for the market rule');
      const routes = String(rows[0].validExchanges ?? '').split(',').map((item: string) => item.trim());
      const rules = String(rows[0].marketRuleIds ?? '').split(',').map((item: string) => item.trim());
      const at = routes.indexOf('SMART');
      if (at < 0 || routes.lastIndexOf('SMART') !== at || routes.length !== rules.length || !/^[0-9]+$/.test(rules[at] ?? '')) throw new Error('IBKR gave no market rule for the SMART route');
      const ruleId = Number(rules[at]);
      return gather<IbPriceIncrement>(() => api.reqMarketRule(ruleId), (event, args, sink) => {
        if (event === 'marketRule' && args[0] === ruleId) for (const item of args[1] as { lowEdge: number; increment: number }[]) sink.push({ lowEdge: item.lowEdge, increment: item.increment });
        return event === 'marketRule' && args[0] === ruleId;
      });
    },
    async contract(conId) { const rows = await details({ conId }); return rows.length === 1 ? contractOf(rows[0]) : null; },
    async contractBySymbol(symbol) { const rows = await details({ symbol, secType: 'STK', currency: 'USD', exchange: 'SMART' }); return rows.length === 1 ? contractOf(rows[0]) : null; },
    async quote(conId): Promise<IbQuote> {
      account();
      const id = ++reqId;
      const quote: IbQuote = { conId, ask: null, bid: null, marketDataType: null, tickType: null, sourceTimeMs: null };
      await gather<never>(() => api.reqMktData(id, { conId, exchange: 'SMART' }, '', true, false), (event, args) => {
        if (event === 'tickPrice' && args[0] === id) {
          if (args[1] === 2 || args[1] === 67) { quote.ask = Number(args[2]); quote.tickType = Number(args[1]); }
          if (args[1] === 1 || args[1] === 66) quote.bid = Number(args[2]);
        }
        if (event === 'marketDataType' && args[0] === id) quote.marketDataType = Number(args[1]);
        return event === 'tickSnapshotEnd' && args[0] === id;
      }, [], [id]);
      // Gateway's tick carries no source time, so a quote from here never counts as fresh.
      return quote;
    },
    async place(contract, orders) {
      const mine = account();
      if (options.writes !== 'for-checks') throw new NotSentError('IBKR orders are off at the SDK boundary');
      if (orders.some(order => !reserved.has(order.orderId))) throw new NotSentError('Order id was not reserved on this connection');
      if (orders.length === 0 || orders[orders.length - 1].transmit !== true || orders.slice(0, -1).some(order => order.transmit)) throw new NotSentError('Only the last order of a placement transmits');
      if (orders.some(order => order.account !== mine || order.whatIf)) throw new NotSentError('Order does not name the confirmed paper account');
      for (const order of orders) api.placeOrder(order.orderId, apiContract(contract), toApiOrder(order));
    },
    async whatIf(contract, order): Promise<IbWhatIf> {
      const mine = account();
      if (order.account !== mine) throw new NotSentError('Order does not name the confirmed paper account');
      const id = takeOrderId();
      let answer: IbWhatIf = { commission: null, commissionCurrency: null };
      await gather<never>(() => api.placeOrder(id, apiContract(contract), toApiOrder({ ...order, orderId: id, whatIf: true, transmit: false })), (event, args) => {
        if (event === 'openOrder' && args[0] === id) {
          const state = args[3] as { commission?: number; commissionCurrency?: string };
          answer = { commission: Number.isFinite(state.commission) && state.commission! < 1e300 ? state.commission! : null, commissionCurrency: state.commissionCurrency ?? null };
          return true;
        }
        return false;
      }, [], [id]);
      return answer;
    },
    async cancel(orderId) {
      account();
      if (options.writes !== 'for-checks') throw new NotSentError('IBKR orders are off at the SDK boundary');
      api.cancelOrder(orderId);
    },
    onDisconnect(listener) { disconnectListeners.push(listener); },
    onManagedAccounts(listener) { accountListeners.push(listener); },
  };
}
