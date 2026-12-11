import type { IbAccountRow, IbContract, IbExecution, IbGateway, IbOrder, IbOrderStatus, IbPriceIncrement, IbQuote, IbWhatIf } from './gateway.ts';

// An offline Gateway for checks: it answers what a test scripts, records every call, and opens no socket.
// What it cannot show is how a real Gateway orders, rejects or delays these answers.
export function createGatewayStandIn(script: {
  contracts?: IbContract[];
  increments?: IbPriceIncrement[];
  statuses?: IbOrderStatus[];
  executions?: IbExecution[];
  summary?: IbAccountRow[];
  whatIf?: IbWhatIf;
  nextId?: number;
  placeFails?: Error;
} = {}) {
  const calls: string[] = [];
  const placed: { contract: IbContract; orders: IbOrder[] }[] = [];
  const cancelled: number[] = [];
  const state = { statuses: [...(script.statuses ?? [])], executions: [...(script.executions ?? [])], nextId: script.nextId ?? 100 };
  let onDisconnect: () => void = () => {};
  let onAccounts: (list: string) => void = () => {};
  const contracts = script.contracts ?? [];
  const gateway: IbGateway = {
    async nextOrderId() { calls.push('nextOrderId'); const id = state.nextId; state.nextId += 3; return id; },
    async managedAccounts() { calls.push('managedAccounts'); return ''; },
    async accountSummary() { calls.push('accountSummary'); return script.summary ?? []; },
    async positions() { calls.push('positions'); return []; },
    async openOrderStatuses() { calls.push('openOrderStatuses'); return state.statuses; },
    async executions() { calls.push('executions'); return state.executions; },
    async priceIncrements() { calls.push('priceIncrements'); return script.increments ?? [{ lowEdge: 0, increment: 0.01 }]; },
    async contract(conId) { calls.push('contract'); return contracts.find(item => item.conId === conId) ?? null; },
    async contractBySymbol(symbol) { calls.push('contractBySymbol'); return contracts.find(item => item.symbol === symbol) ?? null; },
    async quote(conId): Promise<IbQuote> { calls.push('quote'); return { conId, ask: null, bid: null, marketDataType: null, tickType: null, sourceTimeMs: null }; },
    async place(contract, orders) {
      calls.push('place');
      if (script.placeFails) throw script.placeFails;
      placed.push({ contract, orders: [...orders] });
    },
    async whatIf() { calls.push('whatIf'); return script.whatIf ?? { commission: null, commissionCurrency: null }; },
    async cancel(orderId) { calls.push('cancel'); cancelled.push(orderId); },
    onDisconnect(listener) { onDisconnect = listener; },
    onManagedAccounts(listener) { onAccounts = listener; },
  };
  return { gateway, calls, placed, cancelled, state, disconnect: () => onDisconnect(), managedAccounts: (list: string) => onAccounts(list) };
}
