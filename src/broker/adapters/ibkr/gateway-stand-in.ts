import { NotSentError } from '../../errors.ts';
import type { IbAccountRow, IbContract, IbExecution, IbGateway, IbOrder, IbOrderStatus, IbPriceIncrement, IbQuote, IbWhatIf } from './gateway.ts';

// Marks a Gateway that answers from a script and opens no socket. Only such a gateway may be given
// simulated writes or the verified-protection setting: a real connection stays read-only until a paper
// run has shown what IBKR accepts.
const STAND_IN = Symbol('ibkr-gateway-stand-in');
export const isGatewayStandIn = (gateway: unknown): boolean => typeof gateway === 'object' && gateway !== null && (gateway as Record<symbol, unknown>)[STAND_IN] === true;

// An offline Gateway for checks: it answers what a test scripts, records every call, and opens no socket.
// What it cannot show is how a real Gateway orders, rejects or delays these answers.
export function createGatewayStandIn(script: {
  contracts?: IbContract[];
  increments?: IbPriceIncrement[];
  statuses?: IbOrderStatus[];
  completed?: IbOrderStatus[];
  executions?: IbExecution[];
  summary?: IbAccountRow[];
  positions?: Awaited<ReturnType<IbGateway['positions']>>;
  // Marks by contract id, as a market-data snapshot would give them; a contract with none answers empty.
  quotes?: Record<number, IbQuote>;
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
  const gateway: IbGateway = {
    async nextOrderId() { const id = state.nextId; state.nextId += 3; return note('nextOrderId', id); },
    async managedAccounts() { return note('managedAccounts', ''); },
    async accountSummary() { return note('accountSummary', script.summary ?? []); },
    async positions() { return note('positions', [...(script.positions ?? [])]); },
    async openOrderStatuses() { return note('openOrderStatuses', state.statuses.map(item => ({ ...item }))); },
    async completedOrders() { return note('completedOrders', state.completed.map(item => ({ ...item }))); },
    async executions() { return note('executions', state.executions.map(item => ({ ...item }))); },
    async priceIncrements() { return note('priceIncrements', script.increments ?? [{ lowEdge: 0, increment: 0.01 }]); },
    async contract(conId) { return note('contract', contracts.find(item => item.conId === conId) ?? null); },
    async contractBySymbol(symbol) { return note('contractBySymbol', contracts.find(item => item.symbol === symbol) ?? null); },
    async quote(conId): Promise<IbQuote> { return note('quote', script.quotes?.[conId] ?? { conId, ask: null, bid: null, marketDataType: null, tickType: null, sourceTimeMs: null }); },
    async place(contract, orders, expect) {
      if (script.placeFails) { calls.push('place'); throw script.placeFails; }
      // The lot as the gateway holds it right now: a sale sized to an older reading of it is refused here, at dispatch.
      if (expect) {
        const mine = state.executions.filter(item => expect.lot.orders.some(order => order.clientId === item.clientId && order.orderId === item.orderId));
        const left = mine.reduce((sum, item) => sum + (item.side === 'BOT' ? item.shares : -item.shares), 0);
        if (left !== expect.lot.units) { calls.push('place-refused'); throw new NotSentError('The lot changed after the sale was sized'); }
      }
      placed.push({ contract, orders: [...orders] });
      note('place', undefined);
    },
    async whatIf() { return note('whatIf', script.whatIf ?? { commission: null, commissionCurrency: null }); },
    // A cancel moves the order to Cancelled the way Gateway reports it, unless the check scripted otherwise.
    async cancel(orderId, clientId, expect) {
      const status = state.statuses.find(item => item.orderId === orderId && item.clientId === clientId);
      if (expect && (!status || status.permId !== expect.permId || status.conId !== expect.conId || status.account !== expect.account || status.action !== expect.action)) {
        calls.push('cancel-refused');
        throw new NotSentError('The order now carrying that number is not the one that was checked');
      }
      cancelled.push(orderId);
      if (status && status.status !== 'Filled') status.status = 'Cancelled';
      note('cancel', undefined);
    },
    onDisconnect(listener) { onDisconnect = listener; },
    onManagedAccounts(listener) { onAccounts = listener; },
  };
  return { gateway: Object.assign(gateway, { [STAND_IN]: true }) as IbGateway, calls, placed, cancelled, state, disconnect: () => onDisconnect(), managedAccounts: (list: string) => onAccounts(list) };
}
