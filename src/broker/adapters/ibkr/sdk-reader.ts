import type { IbGateway } from './gateway.ts';
import { createPaperGatewayClient } from './stoqey-gateway.ts';
import type { IbApiLike } from './stoqey-gateway.ts';
import { createPaperSession } from './paper-session.ts';
import type { PaperSession } from './paper-session.ts';

// The read-only surface of a Gateway for a later one-shot read: it names no order, cancel, what-if or
// connect method, so code holding it cannot send anything.
export type ReadOnlyGateway = Pick<IbGateway, 'managedAccounts' | 'accountSummary' | 'positions' | 'openOrderStatuses' | 'completedOrders' | 'executions'>;

export interface PaperSummary {
  account: string;
  cashDollars: number | null;
  positions: { conId: number; units: number }[];
  workingOrders: number;
  completedOrders: number;
  executions: number;
}

// One pass over the account: what it holds, what works and what has happened. A reading that fails ends
// the pass; nothing is guessed, and nothing here loops.
export async function readPaperSummary(gateway: ReadOnlyGateway, expectedAccount: string): Promise<PaperSummary> {
  const account = await gateway.managedAccounts();
  if (account !== expectedAccount) throw new Error('Gateway does not name the expected paper account');
  const cash = (await gateway.accountSummary(['TotalCashValue'])).filter(row => row.tag === 'TotalCashValue' && row.currency === 'USD');
  const dollars = cash.length === 1 && cash[0].value.trim() !== '' ? Number(cash[0].value) : NaN;
  const positions = (await gateway.positions()).filter(row => row.pos !== 0).map(row => ({ conId: row.conId, units: row.pos }));
  const working = await gateway.openOrderStatuses();
  const completed = await gateway.completedOrders();
  const executions = await gateway.executions();
  return { account, cashDollars: Number.isFinite(dollars) ? dollars : null, positions, workingOrders: working.length, completedOrders: completed.length, executions: executions.length };
}

// The read methods and nothing else, copied by name: a caller holding this cannot place, cancel, price a
// what-if or reach the SDK object behind it. With a session, the whole read and its return belong to the one
// connection the view was made on: a request starts and its answer counts only while that connection stands,
// so a disconnect and a fresh confirmation of the same account between two requests ends the read.
export const readOnlyOf = (gateway: IbGateway, session?: PaperSession): ReadOnlyGateway => {
  const token = session?.begin();
  const pin = async <T>(call: () => Promise<T>): Promise<T> => {
    if (session) session.assertCurrent(token!);
    const value = await call();
    if (session) session.assertCurrent(token!);
    return value;
  };
  return Object.freeze({
    managedAccounts: () => pin(() => gateway.managedAccounts()), accountSummary: tags => pin(() => gateway.accountSummary(tags)), positions: () => pin(() => gateway.positions()),
    openOrderStatuses: () => pin(() => gateway.openOrderStatuses()), completedOrders: () => pin(() => gateway.completedOrders()), executions: () => pin(() => gateway.executions()),
  });
};

// Recorded replies for one one-shot read: for each request method, the events Gateway answered it with, in
// the documented callback shape. "$id" stands for the request id the adapter chose.
export interface ReplayScript { account: string; replies: Partial<Record<keyof IbApiLike, unknown[][]>> }

// A stand-in for the SDK object that answers each request from the recording. It has no connect and no write:
// placing or cancelling an order throws here as well.
export function replayApi(script: ReplayScript): new (options: { host: string; port: number; clientId: number }) => IbApiLike {
  return class implements IbApiLike {
    private listeners = new Map<string, ((...args: any[]) => void)[]>();
    on(event: string, listener: (...args: any[]) => void) { this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]); return this; }
    private answer(method: keyof IbApiLike, id?: number) {
      queueMicrotask(() => { for (const [event, ...args] of script.replies[method] ?? []) for (const listener of this.listeners.get(String(event)) ?? []) listener(...args.map(item => item === '$id' ? id : item)); });
    }
    reqManagedAccts() { this.answer('reqManagedAccts'); }
    reqAccountSummary(reqId: number) { this.answer('reqAccountSummary', reqId); }
    cancelAccountSummary() {}
    reqAccountUpdates() {}
    reqPositions() { this.answer('reqPositions'); }
    cancelPositions() {}
    reqAllOpenOrders() { this.answer('reqAllOpenOrders'); }
    reqCompletedOrders() { this.answer('reqCompletedOrders'); }
    reqExecutions(reqId: number) { this.answer('reqExecutions', reqId); }
    reqContractDetails(reqId: number) { this.answer('reqContractDetails', reqId); }
    reqMarketRule() { throw new Error('This read-only replay answers no market-rule request'); }
    reqMktData() { throw new Error('This read-only replay answers no market-data request'); }
    cancelMktData() {}
    reqHistoricalData() { throw new Error('This read-only replay answers no historical-data request'); }
    cancelHistoricalData() {}
    placeOrder(): never { throw new Error('This read-only replay sends no order'); }
    cancelOrder(): never { throw new Error('This read-only replay cancels no order'); }
  };
}

// One pass over a recording through the same adapter a live read would use; the connect call is not written.
export async function readFromReplay(script: ReplayScript): Promise<PaperSummary> {
  const { gateway } = createPaperGatewayClient(replayApi(script), { host: '127.0.0.1', port: 4002, clientId: 7, account: script.account, timeoutMs: 2_000 });
  const session = createPaperSession(script.account);
  gateway.onManagedAccounts(list => session.onManagedAccounts(list));
  gateway.onDisconnect(() => session.onDisconnect());
  (gateway as IbGateway & { handshake(): void }).handshake();
  await new Promise(resolve => setImmediate(resolve));
  return readPaperSummary(readOnlyOf(gateway, session), script.account);
}
