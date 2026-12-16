import type { IbExecution, IbGateway, IbOrderStatus } from './gateway.ts';
import type { PaperSession } from './paper-session.ts';
import type { RecordedExecution, RecordedOrderBinding } from './execution-reconciliation.ts';
import { projectRecordedLots } from './execution-reconciliation.ts';
import type { OwnIntent, UnprotectedLot } from './recorded-stores.ts';

// The journal's side of lot ownership. A contract id names an instrument, not a lot, so a sale is sized
// only from a lot the journal bound to an order this app sent.
export interface LotLedger {
  bindings(): RecordedOrderBinding[];
  trustedExecutions(): RecordedExecution[];
  bind(binding: RecordedOrderBinding): void;
  intents(): OwnIntent[];
  addIntents(intents: readonly OwnIntent[]): void;
  reserveSale(lotId: string): void;
  markSale(lotId: string, intent: OwnIntent): void;
  releaseSale(lotId: string): void;
  releaseEndedSale(lotId: string, sale: Pick<OwnIntent, 'clientId' | 'orderId'>): void;
  dropIntents(intents: readonly OwnIntent[]): void;
  appendTrusted(account: string, seen: readonly RecordedExecution[], own: readonly RecordedExecution[]): number;
  unprotected(): UnprotectedLot[];
  markUnprotected(lot: UnprotectedLot): void;
  clearUnprotected(lotId: string): void;
}

export const toRecorded = (execution: IbExecution): RecordedExecution => ({
  account: execution.account, clientId: execution.clientId, orderId: execution.orderId, permId: execution.permId,
  contractId: execution.conId, execId: execution.execId, side: execution.side, shares: execution.shares,
  price: execution.price, at: execution.at, commission: execution.commission, commissionCurrency: execution.commissionCurrency,
});

export const TERMINAL = ['Filled', 'Cancelled', 'ApiCancelled', 'Inactive'];

// A status is this app's own order only when a durable intent names it and every identity field Gateway
// reported agrees with the intent: client, instrument, account and side.
// A field Gateway left out is a mismatch, not a pass, and a permanent id the journal already bound must agree.
// A completed order carries no client or order number, so it counts only through the permanent id the journal
// bound to this intent.
export function statusMatches(status: IbOrderStatus, intent: OwnIntent, boundPermId?: number): boolean {
  if (status.conId !== intent.contractId || status.account !== intent.account) return false;
  if (status.action !== (intent.side === 'BOT' ? 'BUY' : 'SELL')) return false;
  if (status.completed) return boundPermId !== undefined && status.permId === boundPermId;
  if (status.orderId !== intent.orderId || status.clientId !== intent.clientId) return false;
  return boundPermId === undefined || status.permId === boundPermId;
}

// The rows that bear on one own order: every row with its client and order number, and every row carrying
// the permanent id the journal bound to it. A same-number row of another client with another permanent id
// bears on nothing here; a row that claims this order's identity but disagrees on any field is a conflict.
export function relatedRows(ledger: LotLedger, statuses: readonly IbOrderStatus[], intent: OwnIntent) {
  const bound = ledger.bindings().find(item => item.clientId === intent.clientId && item.orderId === intent.orderId);
  const own = statuses.filter(item => !item.completed && item.orderId === intent.orderId && item.clientId === intent.clientId);
  // Before the first binding the candidate permanent id is the one the order's own row names; another pair
  // claiming it makes the identity ambiguous, so that row is related and is a conflict.
  const permId = bound?.permId ?? own.find(item => item.permId > 0)?.permId;
  const related = statuses.filter(item => own.includes(item) || (permId !== undefined && item.permId === permId));
  return { permId, related };
}

// The one status of an own order: found by the full identity, never by the bare order number. Every row
// that claims the order has to agree on identity, permanent id, status and fill, and no fill may exceed the
// units the intent was saved for; otherwise the order is unknown, whichever source the rows came from.
export function statusOf(ledger: LotLedger, statuses: readonly IbOrderStatus[], intent: OwnIntent): IbOrderStatus | undefined {
  const { permId, related } = relatedRows(ledger, statuses, intent);
  if (related.some(item => !statusMatches(item, intent, permId))) return undefined;
  if (related.some(item => item.status !== related[0].status || item.filled !== related[0].filled || item.permId !== related[0].permId)) return undefined;
  if (related.some(item => !Number.isFinite(item.filled) || item.filled < 0 || item.filled > intent.units)) return undefined;
  return related[0];
}

// Whether every row is explained by one own intent and no intent sees a conflict: the verdict an admission
// needs before it trusts a snapshot of working orders as complete.
export function explainsAll(ledger: LotLedger, statuses: readonly IbOrderStatus[]): boolean {
  const intents = ledger.intents();
  for (const intent of intents) {
    const { related } = relatedRows(ledger, statuses, intent);
    if (related.length > 0 && statusOf(ledger, statuses, intent) === undefined) return false;
  }
  return statuses.every(row => intents.some(intent => statusOf(ledger, statuses, intent) !== undefined && relatedRows(ledger, statuses, intent).related.includes(row)));
}

// Every row of Gateway's answer for one execution id has to be identical in every field, price, time and
// commission included; exact repeats collapse to one, and any difference refuses the whole answer.
export function validatedExecutions(executions: readonly IbExecution[]): IbExecution[] {
  const first = new Map<string, IbExecution>();
  for (const item of executions) {
    // A non-finite commission is a conflicting report, not a fee that has not arrived (that one is null).
    if (typeof item.commission === 'number' && !Number.isFinite(item.commission)) throw new Error('IBKR reported an unreadable or conflicting commission for one execution');
    const earlier = first.get(item.execId);
    if (earlier && JSON.stringify(earlier) !== JSON.stringify(item)) throw new Error('IBKR execution id was reported with different content');
    if (!earlier) first.set(item.execId, item);
  }
  return [...first.values()];
}

// The executions of one own order never add up to more than the units its intent was saved for, trusted or
// newly reported alike, so a size that cannot be this order's never enters the ledger.
export function checkSizes(ledger: LotLedger, reported: readonly RecordedExecution[]): void {
  const rows = new Map<string, RecordedExecution>();
  for (const item of [...ledger.trustedExecutions(), ...reported]) rows.set(item.execId, item);
  for (const intent of ledger.intents()) {
    let shares = 0;
    for (const item of rows.values()) if (item.clientId === intent.clientId && item.orderId === intent.orderId) shares += item.shares;
    if (shares > intent.units) throw new Error('IBKR executions exceed the units this order was saved for');
  }
}

export function ownIntent(ledger: LotLedger, clientId: number, orderId: number): OwnIntent | undefined {
  return ledger.intents().find(item => item.clientId === clientId && item.orderId === orderId);
}

// Gives each own order Gateway has named a permanent id its lot binding, protective orders included, so
// a stop or target that sells shows up as a sale of the lot it protects. Nothing is kept until the whole
// answer holds together: every order row that claims an own order agrees on identity, and the executions
// reported with it, when given, add up to no more than each intent was saved for and carry the identity the
// bindings (the ones kept and the ones about to be written) give their orders.
export function bindOwnOrders(ledger: LotLedger, statuses: readonly IbOrderStatus[], executions?: readonly IbExecution[]): void {
  for (const binding of prepareBindings(ledger, statuses, executions)) ledger.bind(binding);
}

// The bindings an answer would add, once the whole answer has been judged; nothing is written. A read that appends no
// executions judges its other conditions too before it binds, so a refused read leaves nothing behind.
export function prepareBindings(ledger: LotLedger, statuses: readonly IbOrderStatus[], executions?: readonly IbExecution[]): RecordedOrderBinding[] {
  const reported = executions ? validatedExecutions(executions).map(toRecorded) : [];
  if (executions) checkSizes(ledger, reported);
  const intents = ledger.intents();
  for (const intent of intents) {
    if (relatedRows(ledger, statuses, intent).related.length > 0 && statusOf(ledger, statuses, intent) === undefined) throw new Error('IBKR order rows disagree about one of this app\'s orders');
  }
  const bound = new Set(ledger.bindings().map(item => `${item.clientId}:${item.orderId}`));
  const pending: RecordedOrderBinding[] = [];
  for (const intent of intents) {
    if (bound.has(`${intent.clientId}:${intent.orderId}`)) continue;
    const status = statusOf(ledger, statuses, intent);
    if (!status || !(status.permId > 0)) continue;
    pending.push({ account: intent.account, lotId: intent.lotId, clientId: intent.clientId, orderId: intent.orderId, permId: status.permId, contractId: intent.contractId, side: intent.side });
  }
  // The executions are judged against the bindings as they would stand, before any of them is written.
  const prospective = [...ledger.bindings(), ...pending];
  for (const item of reported) {
    const binding = prospective.find(entry => entry.clientId === item.clientId && entry.orderId === item.orderId);
    if (binding && (item.permId !== binding.permId || item.contractId !== binding.contractId || item.side !== binding.side || item.account !== binding.account)) throw new Error('IBKR execution contradicts the identity of the order it belongs to');
    if (!binding && prospective.some(entry => entry.permId === item.permId)) throw new Error('IBKR execution claims the permanent id of another order');
  }
  // The whole answer is replayed exactly as the append that follows will see it: the bindings as they would stand,
  // the rows that append would store (the same filter), and everything reported, so a refusal the append would give
  // is given here, before any binding is written, whether or not the answer carries executions.
  const account = intents[0]?.account;
  if (account) {
    const trusted = ledger.trustedExecutions();
    const known = new Set(trusted.map(item => item.execId));
    const present = new Set(reported.map(item => item.execId));
    const storable = storableOwn(reported, new Set(prospective.map(item => `${item.clientId}:${item.orderId}`))).filter(item => !known.has(item.execId));
    projectRecordedLots(account, prospective, [...reported, ...trusted.filter(item => !present.has(item.execId))], [...trusted, ...storable]);
  }
  return pending;
}

// Gateway's executions must agree with the trusted set before a lot is read from it: every bound or own
// execution has to be trusted already and unchanged, and an unbound one may not claim a bound permanent id.
export function checkAgainstTrusted(account: string, executions: readonly IbExecution[], ledger: LotLedger): void {
  const reported = validatedExecutions(executions).map(toRecorded);
  const present = new Set(reported.map(item => item.execId));
  const trusted = ledger.trustedExecutions();
  const own = new Set(ledger.intents().map(item => `${item.clientId}:${item.orderId}`));
  // Gateway's window is short, so a trusted execution it no longer lists still counts: the replay is of what
  // Gateway lists plus what was trusted before, and a lot sold after its buy aged out is not an oversell.
  projectRecordedLots(account, ledger.bindings(), [...reported, ...trusted.filter(item => !present.has(item.execId))], trusted);
  checkSizes(ledger, reported);
  const known = new Set(trusted.map(item => item.execId));
  if (reported.some(item => own.has(`${item.clientId}:${item.orderId}`) && !known.has(item.execId))) throw new Error('IBKR execution is not reconciled yet');
}

// Trusts what Gateway reports of this app's own orders. Everything Gateway reported is validated first, then
// only the own part is kept, so a foreign execution cannot hide a conflicting permanent id or a correction.
export function reconcileOwn(account: string, executions: readonly IbExecution[], ledger: LotLedger): number {
  const reported = validatedExecutions(executions).map(toRecorded);
  checkSizes(ledger, reported);
  return ledger.appendTrusted(account, reported, storableOwn(reported, new Set(ledger.bindings().map(item => `${item.clientId}:${item.orderId}`))));
}

// Reconciles Gateway's open orders, completed orders, and executions against one confirmed connection epoch
// and stores any new trusted executions in the ledger. Shared by paper-engine and paper-loop.
export async function reconcileGateway(
  gateway: Pick<IbGateway, 'openOrderStatuses' | 'completedOrders' | 'executions'>,
  session: PaperSession,
  ledger: LotLedger,
  pinnedToken?: number,
): Promise<number> {
  const token = pinnedToken ?? session.begin();
  session.assertCurrent(token);
  const open = await gateway.openOrderStatuses();
  session.assertCurrent(token);
  const completed = await gateway.completedOrders();
  session.assertCurrent(token);
  const statuses: IbOrderStatus[] = [...open, ...completed];
  const executions = validatedExecutions(await gateway.executions());
  session.assertCurrent(token);
  bindOwnOrders(ledger, statuses, executions);
  return reconcileOwn(session.account, executions, ledger);
}

// What of Gateway's answer the ledger may store as trusted: only a bound pair is trusted (an execution of an
// intended order with no permanent id yet stays untrusted and keeps blocking reads), and only once its commission
// is reported, so what is stored is final. The commit and the check before any binding share this one filter.
function storableOwn(reported: readonly RecordedExecution[], bound: ReadonlySet<string>): RecordedExecution[] {
  return reported.filter(item => bound.has(`${item.clientId}:${item.orderId}`) && item.commission !== null && item.commission !== undefined && Number.isFinite(item.price) && !!item.commissionCurrency);
}

// Gateway's time for an execution as an ISO string, or null when it names no zone this engine can read.
export function isoExecutionTime(value: string): string | null {
  if (/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(value)) return Number.isNaN(Date.parse(value)) ? null : new Date(value).toISOString();
  const match = /^(\d{4})(\d{2})(\d{2}) (\d{2}):(\d{2}):(\d{2}) (UTC|GMT)$/.exec(value);
  if (!match) return null;
  const at = new Date(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}
