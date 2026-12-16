import { NotSentError } from '../../errors.ts';
import type { IbAccountRow, IbContract, IbExecution, IbGateway, IbHistoricalBar, IbHistoricalRequest, IbOrder, IbOrderStatus, IbOrderStatusName, IbPriceIncrement, IbQuote, IbWhatIf } from './gateway.ts';
import { assertGatewayEndpoint } from './endpoint.ts';
import { isoExecutionTime } from './own-orders.ts';
import { isPaperAccountId } from './paper-session.ts';

// The part of @stoqey/ib's IBApi this file calls and listens to, as documented for the TWS API. Typing
// the dependency narrowly keeps the pinned package's own typings out of the rest of the engine and lets a
// recorded event stream drive the same code a live Gateway would. connect and disconnect are optional here: only
// connection.ts calls them, so this file never opens a socket on its own.
export interface IbApiLike {
  on(event: string, listener: (...args: any[]) => void): unknown;
  // Connecting is the one step only connection.ts takes; the wrapper never calls these.
  connect?(clientId?: number): unknown;
  disconnect?(): unknown;
  reqManagedAccts(): unknown;
  reqAccountSummary(reqId: number, group: string, tags: string): unknown;
  cancelAccountSummary(reqId: number): unknown;
  reqAccountUpdates(subscribe: boolean, acctCode: string): unknown;
  reqPositions(): unknown;
  cancelPositions(): unknown;
  reqAllOpenOrders(): unknown;
  reqCompletedOrders(apiOnly: boolean): unknown;
  reqExecutions(reqId: number, filter: Record<string, never>): unknown;
  reqContractDetails(reqId: number, contract: Record<string, unknown>): unknown;
  reqMarketRule(marketRuleId: number): unknown;
  reqMktData(reqId: number, contract: Record<string, unknown>, genericTickList: string, snapshot: boolean, regulatorySnapshot: boolean): unknown;
  cancelMktData(reqId: number): unknown;
  reqHistoricalData(reqId: number, contract: Record<string, unknown>, endDateTime: string, durationStr: string, barSizeSetting: string, whatToShow: string, useRTH: number, formatDate: number, keepUpToDate: boolean): unknown;
  cancelHistoricalData(reqId: number): unknown;
  placeOrder(id: number, contract: Record<string, unknown>, order: Record<string, unknown>): unknown;
  cancelOrder(orderId: number): unknown;
}

// Every event the wrapper listens to and every method it calls, so a check can hold the list against the
// SDK's own surface and see when the two drift apart.
export const LISTENED_EVENTS = Object.freeze(['nextValidId', 'managedAccounts', 'disconnected', 'orderStatus', 'commissionReport', 'accountSummary', 'accountSummaryEnd', 'updateAccountValue', 'accountDownloadEnd', 'position', 'positionEnd', 'openOrder', 'openOrderEnd', 'completedOrder', 'completedOrdersEnd', 'execDetails', 'execDetailsEnd', 'contractDetails', 'contractDetailsEnd', 'marketRule', 'tickPrice', 'tickSnapshotEnd', 'marketDataType', 'historicalData', 'error']);
export const USED_METHODS = Object.freeze(['on', 'reqManagedAccts', 'reqAccountSummary', 'cancelAccountSummary', 'reqAccountUpdates', 'reqPositions', 'cancelPositions', 'reqAllOpenOrders', 'reqCompletedOrders', 'reqExecutions', 'reqContractDetails', 'reqMarketRule', 'reqMktData', 'cancelMktData', 'reqHistoricalData', 'cancelHistoricalData', 'placeOrder', 'cancelOrder']);

// Gateway's paper ports: IB Gateway 4002, Trader Workstation 7497. The live ports (4001, 7496) and any
// other host are refused before an endpoint reaches the SDK.
export function assertPaperEndpoint(host: string, port: number): void {
  assertGatewayEndpoint(host, port, { mode: 'paper' });
}

// One of the two places an SDK object is built (connection.ts is the other): the endpoint and client id are checked first, and the object
// comes back unconnected. Connecting is a separate step this file does not take; connection.ts is the one place that does.
export function createPaperGatewayClient(Api: new (options: { host: string; port: number; clientId: number }) => IbApiLike, options: { host: string; port: number; clientId: number; account: string; timeoutMs?: number }) {
  assertPaperEndpoint(options.host, options.port);
  if (!Number.isSafeInteger(options.clientId) || options.clientId < 0) throw new NotSentError('IBKR client id is not valid');
  const api = new Api({ host: options.host, port: options.port, clientId: options.clientId });
  // The SDK object stays inside the gateway: callers get no handle that could send an order or connect.
  return Object.freeze({ gateway: createStoqeyGateway(api, { account: options.account, clientId: options.clientId, timeoutMs: options.timeoutMs }) });
}

const STATUSES: readonly string[] = ['PendingSubmit', 'PendingCancel', 'PreSubmitted', 'Submitted', 'ApiCancelled', 'Cancelled', 'Filled', 'Inactive'];

interface Waiter { handle(event: string, args: unknown[]): void; abort(error: Error): void }

// How many order ids one placement takes from the sequence: a parent and its two children.
const ORDER_ID_STEP = 3;
// Request ids start here, so no order id the sequence can hold reaches them.
const REQUEST_ID_BASE = 1_000_000_000;

// Checks the shape of a placement and spends each of its order ids once. Used by the gateway's place just
// before it refuses, so the shape is tested without any path to the transport.
export function planPlacement(mine: string, orders: readonly IbOrder[], reserved: Set<number>): void {
  if (orders.length === 0 || orders[orders.length - 1].transmit !== true || orders.slice(0, -1).some(order => order.transmit)) throw new NotSentError('Only the last order of a placement transmits');
  if (orders.some(order => order.account !== mine || order.whatIf)) throw new NotSentError('Order does not name the confirmed paper account');
  if (orders.some(order => !reserved.has(order.orderId)) || new Set(orders.map(order => order.orderId)).size !== orders.length) throw new NotSentError('Order id was not reserved on this connection');
  for (const order of orders) reserved.delete(order.orderId);
}

// account pins every request to the one paper account the engine expects. Placement and cancellation refuse
// here whatever the engine above does: this wrapper has no path that sends either.
// A read that fails like this leaves its kind refused until the connection ends.
export const isPoisoningFailure = (error: unknown): boolean => error instanceof Error && /timed out|account list changed|did not finish on this connection/.test(error.message);

export function createStoqeyGateway(api: IbApiLike, options: { account: string; clientId: number; timeoutMs?: number; reserved?: Set<number> }): IbGateway & { handshake(): void } {
  if (!isPaperAccountId(options.account)) throw new NotSentError('Expected account is not a paper account id');
  const timeoutMs = options.timeoutMs ?? 10_000;
  // Request ids live far above any order id, so one error id cannot belong to both.
  let reqId = REQUEST_ID_BASE;
  let epoch = 0;
  const reserved = options.reserved ?? new Set<number>();
  const poisoned = new Set<string>();
  let nextValid: number | null = null;
  let accounts = '';
  // An order is a (client, order number) pair; the number alone is reused across clients.
  const keyOf = (clientId: number | undefined, orderId: number) => `${clientId}:${orderId}`;
  let statuses = new Map<string, IbOrderStatus>();
  // What each open order's own report named, with the permanent id the status row has to agree with.
  const identities = new Map<string, Pick<IbOrderStatus, 'conId' | 'account' | 'action' | 'permId' | 'lmtPrice' | 'auxPrice'>>();
  // Set when one order was reported two different ways inside a read; that read then fails.
  let contradictory = false;
  // Order ids a what-if used: their replies are not orders of the account and never enter a snapshot.
  const whatIfIds = new Set<number>();
  const reports = new Map<string, { commission: number | null; currency: string | null }>();
  const waiting = new Set<Waiter>();
  const disconnectListeners: (() => void)[] = [];
  const accountListeners: ((list: string) => void)[] = [];
  const emit = (event: string, ...args: unknown[]) => { for (const waiter of [...waiting]) waiter.handle(event, args); };
  const abortAll = (message: string) => { for (const waiter of [...waiting]) waiter.abort(new NotSentError(message)); };
  // One path in for every event: the state handler runs first, then waiting requests see it.
  const listen = (event: string, handler: (...args: any[]) => void = () => {}) => api.on(event, (...args: unknown[]) => { handler(...args); emit(event, ...args); });

  // An id outside the order range could reach the request ids, so it is not taken.
  listen('nextValidId', (id: number) => { if (Number.isSafeInteger(id) && id > 0 && id < REQUEST_ID_BASE - ORDER_ID_STEP) nextValid = nextValid === null ? id : Math.max(nextValid, id); });
  // Only a disconnect resets the transport; an account change aborts waiting reads but leaves their kinds
  // refused, since their old streams may still answer.
  listen('managedAccounts', (list: string) => { accounts = list; epoch += 1; reserved.clear(); abortAll('IBKR account list changed during the request'); for (const item of accountListeners) item(list); });
  listen('disconnected', () => { nextValid = null; accounts = ''; epoch += 1; poisoned.clear(); reserved.clear(); whatIfIds.clear(); reports.clear(); statuses = new Map(); identities.clear(); contradictory = false; abortAll('IBKR connection ended during the request'); for (const item of disconnectListeners) item(); });
  // The pinned decoder gives orderStatus its client id as the ninth argument.
  listen('orderStatus', (orderId: number, status: string, filled: number, remaining: number, avgFillPrice: number, permId: number, _parentId: number, _lastFill: number, clientId: number) => {
    if (!(STATUSES.includes(status) && Number.isSafeInteger(clientId))) return;
    const key = keyOf(clientId, orderId), earlier = statuses.get(key);
    // Status progresses, but the permanent id of one order never changes once Gateway has named it.
    if (earlier && earlier.permId > 0 && permId > 0 && earlier.permId !== permId) contradictory = true;
    statuses.set(key, { orderId, clientId, permId: earlier && earlier.permId > 0 && !(permId > 0) ? earlier.permId : permId, status: status as IbOrderStatusName, filled, remaining, avgFillPrice });
  });
  listen('openOrder', (orderId: number, contract: { conId?: number }, order: { clientId?: number; account?: string; action?: string; permId?: number; lmtPrice?: number; auxPrice?: number }) => {
    if (whatIfIds.has(orderId) && order?.clientId === options.clientId) return;
    const key = keyOf(order?.clientId, orderId);
    const next: Pick<IbOrderStatus, 'conId' | 'account' | 'action' | 'permId' | 'lmtPrice' | 'auxPrice'> = {
      conId: contract?.conId,
      account: order?.account,
      action: order?.action === 'BUY' ? 'BUY' as const : order?.action === 'SELL' ? 'SELL' as const : undefined,
      permId: Number(order?.permId),
    };
    if (typeof order?.lmtPrice === 'number' && Number.isFinite(order.lmtPrice) && order.lmtPrice > 0 && order.lmtPrice < 1e300) next.lmtPrice = order.lmtPrice;
    if (typeof order?.auxPrice === 'number' && Number.isFinite(order.auxPrice) && order.auxPrice > 0 && order.auxPrice < 1e300) next.auxPrice = order.auxPrice;
    const earlier = identities.get(key);
    if (earlier && JSON.stringify(earlier) !== JSON.stringify(next)) contradictory = true;
    identities.set(key, next);
  });
  listen('commissionReport', (report: { execId?: string; commission?: number; currency?: string }) => {
    if (!report.execId) return;
    // A report with no usable number is malformed, never a fee still to come: NaN, while null is only for no report at all.
    const next = { commission: Number.isFinite(report.commission) ? report.commission! : NaN, currency: report.currency ?? null };
    const earlier = reports.get(report.execId);
    // A second report that disagrees marks the commission as conflicting instead of replacing the first.
    // The conflict is NaN, never null: null means the fee has not arrived, and a conflict must not pass for that.
    reports.set(report.execId, earlier && (earlier.commission !== next.commission || earlier.currency !== next.currency) ? { commission: NaN, currency: null } : next);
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
      try { return await work(); } catch (error) { if (isPoisoningFailure(error)) poisoned.add(kind); throw error; }
    };
    const next = turn.then(guarded, guarded);
    turn = next.catch(() => {});
    return next;
  };

  const contractOf = (row: any): IbContract => {
    const out: IbContract = { conId: row.contract.conId, symbol: row.contract.symbol, currency: row.contract.currency, exchange: row.contract.primaryExch ?? row.contract.exchange };
    if (typeof row.contract.secType === 'string' && row.contract.secType) out.secType = row.contract.secType;
    if (typeof row.contract.primaryExch === 'string' && row.contract.primaryExch && row.contract.primaryExch !== out.exchange) out.primaryExch = row.contract.primaryExch;
    if (typeof row.longName === 'string' && row.longName) out.longName = row.longName;
    if (typeof row.priceMagnifier === 'number' && Number.isFinite(row.priceMagnifier) && row.priceMagnifier > 0) out.priceMagnifier = row.priceMagnifier;
    if (typeof row.orderTypes === 'string' && row.orderTypes) out.orderTypes = row.orderTypes;
    if (typeof row.minSize === 'number' && Number.isFinite(row.minSize)) out.minSize = row.minSize;
    if (typeof row.sizeIncrement === 'number' && Number.isFinite(row.sizeIncrement)) out.sizeIncrement = row.sizeIncrement;
    if (Array.isArray(row.ineligibilityReasonList) && row.ineligibilityReasonList.length > 0) {
      out.ineligibilityReasons = row.ineligibilityReasonList.map((reason: any) => String(reason?.description || reason?.id || reason));
    }
    return out;
  };

  const contractQuery = (symbol: string): Record<string, unknown> => {
    const upper = symbol.trim().toUpperCase();
    if (upper === 'GBPUSD') return { symbol: 'GBP', secType: 'CASH', currency: 'USD', exchange: 'IDEALPRO' };
    if (upper.endsWith('.L')) return { symbol: symbol.trim().slice(0, -2).toUpperCase(), secType: 'STK', currency: 'GBP', exchange: 'SMART', primaryExch: 'LSE' };
    return { symbol: symbol.trim(), secType: 'STK', currency: 'USD', exchange: 'SMART' };
  };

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
  const apiContract = (contract: IbContract) => ({
    conId: contract.conId,
    symbol: contract.symbol,
    currency: contract.currency,
    exchange: contract.secType === 'CASH' ? (contract.exchange || 'IDEALPRO') : 'SMART',
    secType: contract.secType ?? 'STK',
  });
  // The snapshot is anchored on the open-order rows this read brought back: each needs the status row of
  // its own client and order, and the two have to agree on the permanent id. A status row with no open-order
  // row is an asynchronous update, not part of the snapshot, so it is left out; an incomplete or
  // contradictory order fails the read instead of passing for an empty answer.
  const statusList = (mine: string, snapshot: { statuses: Map<string, IbOrderStatus>; identities: Map<string, Pick<IbOrderStatus, 'conId' | 'account' | 'action' | 'permId' | 'lmtPrice' | 'auxPrice'>>; contradictory: boolean }): IbOrderStatus[] => {
    if (snapshot.contradictory) throw new Error('IBKR reported one open order two different ways');
    return [...snapshot.identities.entries()].map(([key, identity]) => {
      const status = snapshot.statuses.get(key);
      if (!status) throw new Error('IBKR open order came with no status');
      if (identity.account !== mine || !Number.isSafeInteger(identity.conId) || identity.action === undefined) throw new Error('IBKR open order does not name this paper account and a contract');
      if (status.permId !== identity.permId) throw new Error('IBKR open order and its status name different permanent ids');
      return { ...status, ...identity };
    });
  };
  // Order ids come from one sequence for every request that names an order, what-if included.
  const takeOrderId = (): number => {
    if (nextValid === null) throw new NotSentError('IBKR order id is not known on this connection');
    // The whole reserved block has to stay below the request ids, not only the id Gateway announced.
    if (nextValid + ORDER_ID_STEP > REQUEST_ID_BASE) throw new NotSentError('IBKR order ids are exhausted on this connection');
    const id = nextValid; nextValid += ORDER_ID_STEP; for (let step = 0; step < ORDER_ID_STEP; step++) reserved.add(id + step); return id;
  };

  return {
    // Asks for the account list and order ids a connection answers on its own; the connect call itself is not here.
    handshake() { api.reqManagedAccts(); },
    async nextOrderId() { account(); return takeOrderId(); },
    async managedAccounts() { return accounts; },
    async accountSummary(tags) {
      const mine = account();
      const asked = epoch;
      const id = ++reqId;
      try {
        const rows = await gather<IbAccountRow & { account: string }>(() => api.reqAccountSummary(id, 'All', tags.join(',')), (event, args, sink) => {
          if (event === 'accountSummary' && args[0] === id) sink.push({ account: String(args[1]), tag: String(args[2]), value: String(args[3]), currency: String(args[4]) });
          return event === 'accountSummaryEnd' && args[0] === id;
        }, [], [id]);
        return rows.filter(row => row.account === mine).map(({ tag, value, currency }) => ({ tag, value, currency }));
      } finally { if (asked === epoch) api.cancelAccountSummary(id); }
    },
    async accountValues() {
      const mine = account();
      const asked = epoch;
      return serial('accountUpdates', async () => {
        try {
          return await gather<IbAccountRow>(() => api.reqAccountUpdates(true, mine), (event, args, sink) => {
            if (event === 'updateAccountValue' && String(args[3]) === mine) {
              sink.push({ tag: String(args[0]), value: String(args[1]), currency: String(args[2]) });
            }
            return event === 'accountDownloadEnd' && String(args[0]) === mine;
          });
        } finally { if (asked === epoch) api.reqAccountUpdates(false, mine); }
      });
    },
    async positions() {
      const mine = account();
      const asked = epoch;
      return serial('positions', async () => {
        try {
          const rows = await gather<{ account: string; conId: number; pos: number; avgCost: number }>(() => api.reqPositions(), (event, args, sink) => {
            if (event === 'position') sink.push({ account: String(args[0]), conId: (args[1] as { conId: number }).conId, pos: Number(args[2]), avgCost: Number(args[3]) });
            return event === 'positionEnd';
          });
          return rows.filter(row => row.account === mine);
        } finally { if (asked === epoch) api.cancelPositions(); }
      });
    },
    async openOrderStatuses() {
      const mine = account();
      return serial('open', async () => {
        // reqAllOpenOrders re-lists every working order, so rows kept from earlier answers are dropped first and only
        // what this read brought back is reported.
        statuses = new Map(); identities.clear(); contradictory = false;
        // The snapshot is what stood when the end marker arrived: rows that come after it are not part of this read.
        let taken: Parameters<typeof statusList>[1] | null = null;
        await gather<never>(() => api.reqAllOpenOrders(), event => {
          if (event !== 'openOrderEnd') return false;
          taken = { statuses: new Map(statuses), identities: new Map(identities), contradictory };
          return true;
        });
        return statusList(mine, taken!);
      });
    },
    async completedOrders() {
      const mine = account();
      return serial('completed', async () => {
        const rows = await gather<IbOrderStatus>(() => api.reqCompletedOrders(true), (event, args, sink) => {
          if (event === 'completedOrder') {
            // The pinned decoder reads no order id or client id for a completed order, so the row is known only
            // by its permanent id; the broker matches it through the journal's binding.
            const contract = args[0] as { conId: number }, order = args[1] as { permId: number; account: string; action: string; totalQuantity: number; filledQuantity: number }, state = args[2] as { status: string };
            const filled = Number(order.filledQuantity);
            if (STATUSES.includes(state.status) && order.account === mine && (order.action === 'BUY' || order.action === 'SELL') && order.permId > 0) {
              sink.push({ orderId: 0, completed: true, permId: order.permId, status: state.status as IbOrderStatusName, filled, remaining: Number(order.totalQuantity) - filled, avgFillPrice: 0, conId: contract.conId, account: order.account, action: order.action });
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
          if (e.acctNumber === mine) {
            if (e.side !== 'BOT' && e.side !== 'SLD') throw new Error('IBKR execution names no known side');
            if (!Number.isFinite(e.shares) || !(e.shares > 0) || !Number.isFinite(e.price) || !(e.price > 0)) throw new Error('IBKR execution has no usable size or price');
            sink.push({ execId: e.execId, orderId: e.orderId, permId: e.permId, clientId: e.clientId, conId: contract.conId, account: e.acctNumber, side: e.side, shares: e.shares, price: e.price, at: isoExecutionTime(e.time) ?? e.time, commission: null, commissionCurrency: null });
          }
        }
        return event === 'execDetailsEnd' && args[0] === id;
      }, [], [id]);
      return rows.map(row => { const report = reports.get(row.execId); return report ? { ...row, commission: report.commission, commissionCurrency: report.currency } : row; });
    },
    // The tick rule is the one Gateway pairs with the SMART route the orders use: validExchanges and
    // marketRuleIds are parallel lists, and anything missing, blank or ambiguous is refused.
    async priceIncrements(conId) {
      const asked = epoch;
      const rows = await details({ conId });
      if (rows.length !== 1) throw new Error('IBKR gave no single contract for the market rule');
      const routes = String(rows[0].validExchanges ?? '').split(',').map((item: string) => item.trim());
      const rules = String(rows[0].marketRuleIds ?? '').split(',').map((item: string) => item.trim());
      const at = routes.indexOf('SMART');
      if (at < 0 || routes.lastIndexOf('SMART') !== at || routes.length !== rules.length || !/^[0-9]+$/.test(rules[at] ?? '')) throw new Error('IBKR gave no market rule for the SMART route');
      const ruleId = Number(rules[at]);
      if (asked !== epoch) throw new NotSentError('IBKR connection changed during the request');
      return serial('marketRule', () => gather<IbPriceIncrement>(() => api.reqMarketRule(ruleId), (event, args, sink) => {
        if (event === 'marketRule' && args[0] === ruleId) for (const item of args[1] as { lowEdge: number; increment: number }[]) sink.push({ lowEdge: item.lowEdge, increment: item.increment });
        return event === 'marketRule' && args[0] === ruleId;
      }));
    },
    async contract(conId) { const rows = await details({ conId }); return rows.length === 1 ? contractOf(rows[0]) : null; },
    async contractBySymbol(symbol) { const rows = await details(contractQuery(symbol)); return rows.length === 1 ? contractOf(rows[0]) : null; },
    async searchContracts(symbol) { const rows = await details(contractQuery(symbol)); return rows.map(contractOf); },
    async quote(conId): Promise<IbQuote> {
      account();
      const asked = epoch;
      const rows = await details({ conId });
      if (rows.length !== 1) throw new Error('IBKR gave no single contract for the quote');
      if (asked !== epoch) throw new NotSentError('IBKR connection changed during the request');
      const mktContract = apiContract(contractOf(rows[0]));
      const id = ++reqId;
      const quote: IbQuote = { conId, ask: null, bid: null, last: null, marketDataType: null, tickType: null, sourceTimeMs: null };
      try {
        await gather<never>(() => api.reqMktData(id, mktContract, '', true, false), (event, args) => {
          if (event === 'tickPrice' && args[0] === id) {
            const price = Number(args[2]);
            if (args[1] === 2 || args[1] === 67) { quote.ask = price > 0 ? price : null; quote.tickType = Number(args[1]); }
            if (args[1] === 1 || args[1] === 66) quote.bid = price > 0 ? price : null;
            if (args[1] === 4 || args[1] === 68) quote.last = price > 0 ? price : null;
          }
          if (event === 'marketDataType' && args[0] === id) quote.marketDataType = Number(args[1]);
          return event === 'tickSnapshotEnd' && args[0] === id;
        }, [], [id]);
      } catch (error) {
        if (asked === epoch) { try { api.cancelMktData(id); } catch { /* ignore */ } }
        throw error;
      }
      // Gateway's tick carries no source time, so a quote from here never counts as fresh.
      return quote;
    },
    async historicalData(request: IbHistoricalRequest): Promise<IbHistoricalBar[]> {
      account();
      const asked = epoch;
      const id = ++reqId;
      try {
        return await gather<IbHistoricalBar>(
          () => api.reqHistoricalData(
            id,
            apiContract(request.contract),
            request.endDateTime ?? '',
            request.durationStr,
            request.barSizeSetting,
            request.whatToShow ?? 'TRADES',
            request.useRTH ?? 1,
            request.formatDate ?? 2,
            false,
          ),
          (event, args, sink) => {
            if (event !== 'historicalData' || args[0] !== id) return false;
            const time = String(args[1] ?? '');
            if (time.startsWith('finished')) return true;
            const volume = Number(args[6]);
            sink.push({
              time,
              open: Number(args[2]),
              high: Number(args[3]),
              low: Number(args[4]),
              close: Number(args[5]),
              volume: Number.isFinite(volume) && volume >= 0 ? volume : null,
            });
            return false;
          },
          [],
          [id],
        );
      } catch (error) {
        if (asked === epoch) { try { api.cancelHistoricalData(id); } catch { /* ignore */ } }
        throw error;
      }
    },
    async place(contract, orders) {
      planPlacement(account(), orders, reserved);
      throw new NotSentError('IBKR orders are off at the SDK boundary');
    },
    async whatIf(contract, order): Promise<IbWhatIf> {
      const mine = account();
      if (order.account !== mine) throw new NotSentError('Order does not name the confirmed paper account');
      const id = takeOrderId();
      let answer: IbWhatIf = { commission: null, commissionCurrency: null };
      const spare = [id, id + 1, id + 2];
      whatIfIds.add(id);
      try { await gather<never>(() => api.placeOrder(id, apiContract(contract), toApiOrder({ ...order, orderId: id, whatIf: true, transmit: false })), (event, args) => {
        // The reply is this client's own: another client's same-number callback names another client id.
        if (event === 'openOrder' && args[0] === id && (args[2] as { clientId?: number; account?: string })?.clientId === options.clientId && (args[2] as { account?: string })?.account === mine) {
          const state = args[3] as { commission?: number; commissionCurrency?: string };
          answer = { commission: Number.isFinite(state.commission) && state.commission! < 1e300 ? state.commission! : null, commissionCurrency: state.commissionCurrency ?? null };
          return true;
        }
        return false;
      }, [], [id]); } finally { for (const item of spare) reserved.delete(item); }
      return answer;
    },
    async cancel(_orderId, _clientId) {
      account();
      throw new NotSentError('IBKR orders are off at the SDK boundary');
    },
    onDisconnect(listener) { disconnectListeners.push(listener); },
    onManagedAccounts(listener) { accountListeners.push(listener); },
  };
}
