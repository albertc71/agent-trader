import { NotSentError } from '../../errors.ts';
import { executionIdentity, sameEconomics } from './execution-reconciliation.ts';
import { toRecorded, validatedExecutions } from './own-orders.ts';
import type { IbAccountRow, IbContract, IbExecution, IbGateway, IbHistoricalBar, IbHistoricalRequest, IbOrder, IbOrderStatus, IbPriceIncrement, IbQuote, IbSide, IbWhatIf } from './gateway.ts';

// Marks a Gateway that answers from a script and opens no socket. Only such a gateway may be given
// simulated writes or the verified-protection setting: a real connection stays read-only until a paper
// run has shown what IBKR accepts.
const STAND_IN = Symbol('ibkr-gateway-stand-in');
export const isGatewayStandIn = (gateway: unknown): boolean => typeof gateway === 'object' && gateway !== null && (gateway as Record<symbol, unknown>)[STAND_IN] === true;
export const preserveStandIn = <T extends object>(source: unknown, target: T): T =>
  isGatewayStandIn(source) ? Object.assign(target, { [STAND_IN]: true }) : target;

// An offline Gateway for checks: it answers what a test scripts, records every call, and opens no socket.
// What it cannot show is how a real Gateway orders, rejects or delays these answers.
export function createGatewayStandIn(script: {
  contracts?: IbContract[];
  increments?: IbPriceIncrement[];
  statuses?: IbOrderStatus[];
  completed?: IbOrderStatus[];
  executions?: IbExecution[];
  summary?: IbAccountRow[];
  accountValues?: IbAccountRow[];
  positions?: Awaited<ReturnType<IbGateway['positions']>>;
  // Marks by contract id, as a market-data snapshot would give them; a contract with none answers empty.
  quotes?: Record<number, IbQuote>;
  // Historical bars keyed by `${conId}:${barSizeSetting}`, `${symbol}:${barSizeSetting}`, or `${conId}`.
  bars?: Record<string, IbHistoricalBar[]>;
  historical?: (request: IbHistoricalRequest) => IbHistoricalBar[];
  whatIf?: IbWhatIf;
  nextId?: number;
  placeFails?: Error;
  // Runs after the named call answers, so a check can disconnect between two steps of one request.
  afterCall?: (call: string) => void;
} = {}) {
  const calls: string[] = [];
  const placed: { contract: IbContract; orders: IbOrder[] }[] = [];
  const cancelled: number[] = [];
  const state = { statuses: [...(script.statuses ?? [])], completed: [...(script.completed ?? [])], executions: [...(script.executions ?? [])], nextId: script.nextId ?? 100 };
  let onDisconnect: () => void = () => {};
  let onAccounts: (list: string) => void = () => {};
  const contracts = script.contracts ?? [];
  const note = <T>(call: string, value: T): T => { calls.push(call); queueMicrotask(() => script.afterCall?.(call)); return value; };
  // Every row that names an order, open or completed: by its client and number, or by its permanent id. A row that
  // names it carries the whole identity the caller checked, or it is a conflict; the first row does not stand for the rest.
  const namedRows = (order: { clientId?: number; orderId: number; permId: number }) => [...state.statuses, ...state.completed].filter(item => (!item.completed && item.clientId === order.clientId && item.orderId === order.orderId) || (order.permId > 0 && item.permId === order.permId));
  const isTheOrder = (row: IbOrderStatus, order: { clientId?: number; orderId: number; permId: number; conId: number; account: string; action: IbSide }) =>
    row.permId === order.permId && row.conId === order.conId && row.account === order.account && row.action === order.action && (row.completed || (row.clientId === order.clientId && row.orderId === order.orderId));
  const matchContracts = (symbol: string): IbContract[] => {
    const exact = contracts.filter(item => item.symbol === symbol);
    if (exact.length > 0) return exact.map(item => ({ ...item }));
    if (symbol.toUpperCase() === 'GBPUSD') {
      return contracts
        .filter(item => (item.secType === 'CASH' && item.symbol === 'GBP' && item.currency === 'USD') || item.symbol === 'GBPUSD')
        .map(item => ({ ...item }));
    }
    if (symbol.toUpperCase().endsWith('.L')) {
      const bare = symbol.slice(0, -2).toUpperCase();
      return contracts
        .filter(item => item.symbol.toUpperCase() === bare && (item.exchange === 'LSE' || item.primaryExch === 'LSE' || item.currency === 'GBP'))
        .map(item => ({ ...item }));
    }
    return [];
  };
  const gateway: IbGateway = {
    async nextOrderId() { const id = state.nextId; state.nextId += 3; return note('nextOrderId', id); },
    async managedAccounts() { return note('managedAccounts', ''); },
    async accountSummary() { return note('accountSummary', (script.summary ?? []).map(row => ({ ...row }))); },
    async accountValues() { return note('accountValues', script.accountValues ?? []); },
    async positions() { return note('positions', (script.positions ?? []).map(row => ({ ...row }))); },
    async openOrderStatuses() { return note('openOrderStatuses', state.statuses.map(item => ({ ...item }))); },
    async completedOrders() { return note('completedOrders', state.completed.map(item => ({ ...item }))); },
    async executions() { return note('executions', state.executions.map(item => ({ ...item }))); },
    async priceIncrements() { return note('priceIncrements', script.increments ?? [{ lowEdge: 0, increment: 0.01 }]); },
    async contract(conId) { const found = contracts.find(item => item.conId === conId); return note('contract', found ? { ...found } : null); },
    async contractBySymbol(symbol) { const found = matchContracts(symbol); return note('contractBySymbol', found.length === 1 ? found[0] : null); },
    async searchContracts(symbol) { return note('searchContracts', matchContracts(symbol)); },
    async quote(conId): Promise<IbQuote> { return note('quote', script.quotes?.[conId] ?? { conId, ask: null, bid: null, marketDataType: null, tickType: null, sourceTimeMs: null }); },
    async historicalData(request): Promise<IbHistoricalBar[]> {
      if (script.historical) return note('historicalData', script.historical(request).map(bar => ({ ...bar })));
      const key = `${request.contract.conId}:${request.barSizeSetting}`;
      const symKey = `${request.contract.symbol}:${request.barSizeSetting}`;
      const rows = script.bars?.[key] ?? script.bars?.[symKey] ?? script.bars?.[String(request.contract.conId)] ?? [];
      return note('historicalData', rows.map(bar => ({ ...bar })));
    },
    async place(contract, orders, expect) {
      if (script.placeFails) { calls.push('place'); throw script.placeFails; }
      const ended = ['Filled', 'Cancelled', 'ApiCancelled', 'Inactive'];
      // The lot as the gateway holds it right now: a sale sized to an older reading of it is refused here, at dispatch.
      // Every row that names an order of the lot, by its pair or its permanent id, open or completed, has to agree
      // with what was checked and has to be ended, so one cancelled row cannot hide another that works or filled.
      // Each execution the gateway lists for the lot has to be the one that was validated, and no other, so a
      // different row under the same id, or a new one, is a refusal and never a replacement.
      if (expect && 'lot' in expect) {
        const stale = (why: string): never => { calls.push('place-refused'); throw new NotSentError(`The lot changed after the sale was sized: ${why}`); };
        if (expect.holding) {
          const rows = (script.positions ?? []).filter(item => item.account === expect.holding!.account && item.conId === expect.holding!.conId);
          if (rows.length !== 1 || !(rows[0].pos >= expect.holding.units)) stale('the account no longer holds the shares');
        }
        for (const order of expect.lot.orders) {
          const rows = namedRows(order);
          if (rows.length === 0 || rows.some(row => !isTheOrder(row, order) || row.filled !== order.filled)) stale('an order of the lot reports another identity or fill');
          if (rows.some(row => !ended.includes(row.status))) stale('an order of the lot is working again');
        }
        // A listed execution is compared as a whole with the validated one under its id (identity and economics, a
        // pending fee excepted); one of the lot that was not validated is a change too.
        const checked = new Map(expect.lot.executions.map(item => [item.execId, item]));
        const ofLot = (item: IbExecution) => expect.lot.orders.some(order => (order.clientId === item.clientId && order.orderId === item.orderId) || order.permId === item.permId);
        for (const item of state.executions) {
          const known = checked.get(item.execId);
          const seen = toRecorded(item);
          if (known ? executionIdentity(known) !== executionIdentity(seen) || !sameEconomics(known, seen) : ofLot(item)) stale('an execution of the lot differs from the one checked');
        }
        const left = expect.lot.executions.reduce((sum, item) => sum + (item.side === 'BOT' ? item.shares : -item.shares), 0);
        if (left !== expect.lot.units) stale('the lot holds other units');
      }
      if (expect && 'buy' in expect) {
        const { account, cash, orders: checked, executions, holdings } = expect.buy;
        const moving = (rows: readonly IbOrderStatus[]) => JSON.stringify(rows.filter(row => row.filled > 0 || (!row.completed && row.action !== 'SELL' && !ended.includes(row.status))));
        // The same executions and no other, by the sale's own identity and economics; an exact repeat is one row.
        const unchanged = () => {
          const known = new Map(executions.map(item => [item.execId, item]));
          let listed: ReturnType<typeof toRecorded>[];
          try { listed = validatedExecutions(state.executions).map(toRecorded); } catch { return false; }
          return listed.length === known.size && listed.every(seen => {
            const item = known.get(seen.execId);
            return item !== undefined && executionIdentity(item) === executionIdentity(seen) && sameEconomics(item, seen);
          });
        };
        const moved = holdings.some(({ conId, pos }) => {
          const rows = (script.positions ?? []).filter(item => item.account === account && item.conId === conId);
          return rows.length > 1 || (rows[0]?.pos ?? 0) !== pos;
        });
        if (JSON.stringify((script.summary ?? []).filter(row => row.tag !== 'NetLiquidation')) !== JSON.stringify(cash) || moving([...state.statuses, ...state.completed]) !== moving(checked) ||
            !unchanged() || moved) {
          calls.push('place-refused');
          throw new NotSentError('The account\'s cash, orders, fills or holdings changed after the buy was checked');
        }
      }
      if (expect && 'editOrders' in expect) {
        for (const target of expect.editOrders) {
          const rows = namedRows({ clientId: target.clientId, orderId: target.orderId, permId: target.permId });
          if (rows.length === 0 || rows.some(row => row.completed || !isTheOrder(row, target) || ended.includes(row.status))) {
            calls.push('place-refused');
            throw new NotSentError('The protective order changed before it was modified');
          }
        }
        for (const next of orders) {
          for (const row of state.statuses) {
            if (row.orderId === next.orderId && !row.completed) {
              if (next.lmtPrice !== undefined) row.lmtPrice = next.lmtPrice;
              if (next.auxPrice !== undefined) row.auxPrice = next.auxPrice;
            }
          }
        }
      }
      placed.push({ contract, orders: [...orders] });
      note('place', undefined);
    },
    async whatIf() { return note('whatIf', script.whatIf ?? { commission: null, commissionCurrency: null }); },
    // A cancel moves the order to Cancelled the way Gateway reports it, unless the check scripted otherwise.
    async cancel(orderId, clientId, expect) {
      const status = state.statuses.find(item => item.orderId === orderId && item.clientId === clientId);
      if (expect) {
        const rows = namedRows({ clientId, orderId, permId: expect.permId });
        if (!status || rows.some(row => !isTheOrder(row, { clientId, orderId, ...expect }))) {
          calls.push('cancel-refused');
          throw new NotSentError('The order now carrying that number is not the one that was checked');
        }
      }
      cancelled.push(orderId);
      // Copies of one corroborated order are one order, so the cancellation reaches every copy.
      for (const row of state.statuses) if (row.orderId === orderId && row.clientId === clientId && row.status !== 'Filled') row.status = 'Cancelled';
      note('cancel', undefined);
    },
    onDisconnect(listener) { onDisconnect = listener; },
    onManagedAccounts(listener) { onAccounts = listener; },
  };
  return { gateway: Object.assign(gateway, { [STAND_IN]: true }) as IbGateway, calls, placed, cancelled, state, disconnect: () => onDisconnect(), managedAccounts: (list: string) => onAccounts(list) };
}
