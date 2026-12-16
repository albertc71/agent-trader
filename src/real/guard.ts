// What a Real engine checks on top of the risk engine's gates: that its order writes are armed, a
// person's approval of each of its first orders, buys and closes alike, the venue's quoted costs before
// every buy, and a run of the venue's rejections, which turns the kill switch on and stops every later
// send. Each check refuses the order when it cannot tell, never lets it through.
import type { BrokerAdapter, CostQuote, InstrumentKey, OpenOrder } from '../broker/adapter.ts';
import type { Intent, Journal } from '../orders/journal.ts';
import { UNRESOLVED } from '../orders/journal.ts';
import { marketOf, withTax } from '../risk/engine.ts';
import type { SendCheck } from '../risk/engine.ts';
import { bps } from '../risk/config.ts';
import type { RealLimits } from './config.ts';
import type { Approval, RealStore } from './store.ts';

export interface CostVerdict {
  ok: boolean;
  spreadBps: number | null;
  totalBps: number | null;
  reason: string | null;
}

const MARKET_SPREAD_KIND = 'marketSpread';
const SPREAD_KINDS = [MARKET_SPREAD_KIND, 'markup'];
const STAMP_DUTY_KIND = 'sdrt';

// How one venue's orders are read: its name in every refusal, and whether an intent shows that the venue got
// the order and answered it.
export interface HeldMark {
  positionId: number;
  instrument: InstrumentKey;
  units: number;
  price: number;
  valueCents: number;
}

export interface GuardVenue {
  name: string;
  answered(intent: Intent): boolean;
  // When set, a held stock is valued only at a quote whose source time is this recent; without one the book
  // is not valued, which holds buys and no exit.
  markMaxAgeMs?: number;
  // Every lot held, at the quotes the venue's adapter read for the write now being made.
  heldAtWrite?: () => readonly HeldMark[] | null;
}

// Turns eToro's quoted charges for a buy costing costCents into whole basis points of that cost,
// rounded up, and judges them against the Real limits. Charges come as money, not percentages; a
// charge in any currency but US dollars cannot be compared with a dollar cost, and a quote naming no
// market spread leaves the spread unmeasured, so either refuses the buy. eToro quotes its markup
// apart from the market spread; the spread judged is the two together. A London buy is charged at least
// the stamp duty the law sets, whatever smaller duty the answer names.
export function judgeCosts(quote: CostQuote, symbol: string, costCents: number, limits: Pick<RealLimits, 'maxSpreadPct' | 'maxTotalCostPct'>, buyTaxBps: { uk: number; us: number }, venue = 'eToro'): CostVerdict {
  const refuse = (reason: string, spreadBps: number | null = null, totalBps: number | null = null): CostVerdict => ({ ok: false, spreadBps, totalBps, reason });
  if (!Number.isSafeInteger(costCents) || costCents <= 0) return refuse('The buy has no readable cost');
  if (!quote || !Array.isArray(quote.charges)) return refuse(`${venue} sent no readable costs`);
  if (quote.charges.some(charge => charge.currency.toUpperCase() !== 'USD')) return refuse(`${venue} quoted a cost in a currency other than US dollars`);
  const spreads = quote.charges.filter(charge => SPREAD_KINDS.includes(charge.kind));
  if (!spreads.some(charge => charge.kind === MARKET_SPREAD_KIND)) return refuse(`${venue}'s quote names no market spread, so the spread is not measured`);
  const cents = (amount: number) => Math.ceil(amount * 100 - 1e-9);
  const spreadCents = spreads.reduce((sum, charge) => sum + cents(charge.amount), 0);
  let totalCents = quote.charges.reduce((sum, charge) => sum + cents(charge.amount), 0);
  const tax = buyTaxBps[marketOf(symbol)];
  if (tax > 0) {
    const quotedDuty = quote.charges.filter(charge => charge.kind === STAMP_DUTY_KIND).reduce((sum, charge) => sum + cents(charge.amount), 0);
    const lawDuty = withTax(costCents, tax) - costCents;
    if (quotedDuty < lawDuty) totalCents += lawDuty - quotedDuty;
  }
  const toBps = (part: number) => Math.ceil(part * 10_000 / costCents);
  const spreadBps = toBps(spreadCents);
  const totalBps = toBps(totalCents);
  if (spreadBps > bps(limits.maxSpreadPct)) return refuse(`${venue}'s spread is ${(spreadBps / 100).toFixed(2)}% of the buy, over ${limits.maxSpreadPct}%`, spreadBps, totalBps);
  if (totalBps > bps(limits.maxTotalCostPct)) return refuse(`${venue}'s costs are ${(totalBps / 100).toFixed(2)}% of the buy, over ${limits.maxTotalCostPct}%`, spreadBps, totalBps);
  return { ok: true, spreadBps, totalBps, reason: null };
}

const rejectedByVenue = (intent: Intent) => intent.state === 'rejected' || (intent.state === 'refused' && /^HTTP 4\d\d/.test(intent.detail ?? ''));
// An order eToro is known to have answered: it gave the order a number, or it rejected it. One saved
// but never shown sent, or sent with no answer, may not have reached eToro, so it is not counted.
const ETORO: GuardVenue = { name: 'eToro', answered: intent => intent.orderId !== null || rejectedByVenue(intent) };

// How many of the given orders (buys and closes), newest outcome first, eToro rejected in a row. Orders
// still unsettled, and orders refused before sending, neither count nor end the run; any other
// settled order ends it. The journal's venueOutcomesAfter already leaves out refusals before sending
// and orders a person released by hand.
export function rejectionStreak(orders: readonly Intent[]): number {
  let streak = 0;
  for (const intent of orders) {
    if (UNRESOLVED.includes(intent.state)) continue;
    if (rejectedByVenue(intent)) { streak++; continue; }
    if (intent.state === 'refused') continue;
    break;
  }
  return streak;
}

// How an order about to be sent differs from what the person approved, or null. A buy may cost no
// more, buy no more units and set no higher limit; a close must be of the approved position.
export function approvalMismatch(approval: Approval, order: { kind: 'buy'; order: OpenOrder; costCents: number } | { kind: 'close'; positionId: number; instrument: InstrumentKey }): string | null {
  if (approval.kind !== order.kind) return `The approval is for a ${approval.kind}, not a ${order.kind}`;
  if (order.kind === 'close') {
    if (approval.positionId !== order.positionId || approval.instrument !== order.instrument) return `The approval is for position ${approval.positionId}`;
    return null;
  }
  if (approval.instrument !== order.order.instrument) return `The approval is for ${approval.symbol}`;
  if (order.costCents > approval.costCents) return `The buy now costs US$${(order.costCents / 100).toFixed(2)}, over the US$${(approval.costCents / 100).toFixed(2)} approved`;
  if (approval.units === null || order.order.units > approval.units) return `The buy is now ${order.order.units} units, more than the ${approval.units} approved`;
  if (approval.limitRate === null || order.order.limitRate > approval.limitRate) return `The buy's limit is now ${order.order.limitRate}, above the ${approval.limitRate} approved`;
  return null;
}

// The open buy request a decision may send on: only the one it asked for itself. A request another
// decision asked for, an earlier fire, an every-check tick or a store made before requests named
// their decision, is not this decision's approval.
export function boundApproval(open: Approval | null, decision: string): Approval | null {
  return open !== null && open.kind === 'buy' && open.decision === decision ? open : null;
}

// A strategy's buy is a different decision from a plan-only buy or another strategy's, even at the same
// schedule fire and terms, so its approval names the strategy after the schedule's decision.
const SOURCE_MARK = ' via ';
export const approvalSource = (decision: string, strategyId: string | null) => strategyId === null ? decision : `${decision}${SOURCE_MARK}${strategyId}`;

// The open request, if it was asked for the schedule's decision `base` by a plan-only buy or by any
// strategy. A resumed decision is admitted on this before its source is chosen; the buy then checks the
// source with boundApproval(open, approvalSource(base, strategyId)).
export function askedForDecision(open: Approval | null, base: string): Approval | null {
  return open !== null && open.kind === 'buy' && open.decision !== null && (open.decision === base || open.decision.startsWith(`${base}${SOURCE_MARK}`)) ? open : null;
}

export interface RealGuardOptions {
  limits: RealLimits;
  buyTaxBps: { uk: number; us: number };
  store: RealStore;
  journal: Pick<Journal, 'opensSince' | 'ordersSince' | 'venueOutcomesAfter' | 'lastEventSeq' | 'realizedPnlCents' | 'heldUnits'>;
  broker: Pick<BrokerAdapter, 'quoteCosts'>;
  now: () => Date;
  // Whether this engine was started armed to place orders; unarmed, every order is refused here.
  ordersArmed: boolean;
  venue?: GuardVenue;
}

// The journal event number a person last turned the kill switch off at.
export const STREAK_RESET_KEY = 'rejections.resetAfterEvent';
const EPOCH = '1970-01-01T00:00:00.000Z';

export function createRealGuard({ limits, buyTaxBps, store, journal, broker, now, ordersArmed, venue = ETORO }: RealGuardOptions) {
  // Orders the venue has answered so far, buys and closes, every one since the engine's first. Approvals
  // stay needed until ten are established, so an order whose sending is in doubt never stands in
  // for one a person approved.
  const sentOrders = () => journal.ordersSince(['open', 'close'], EPOCH, 100_000).filter(venue.answered).length;
  const approvalsNeeded = () => sentOrders() < limits.approvalsRequired;

  // Counted over outcomes recorded after the journal event the last reset saved, so an order sent
  // before a person resumed but rejected afterwards counts toward the new run, and one rejected before
  // it never does, even within the same millisecond. A saved value that is not an event number counts
  // from the journal's first event, the side that holds orders.
  function streak(): number {
    const after = Number(store.getState(STREAK_RESET_KEY) ?? 0);
    return rejectionStreak(journal.venueOutcomesAfter(['open', 'close'], Number.isSafeInteger(after) ? after : 0, 100));
  }

  // The book the latest loss check was marked on: the closed trades' result and the units each own
  // position holds by the journal. A close or fill recorded after it, by the scheduled reconciliation
  // while a buy waits for its costs or its turn to be written, leaves that check stale, so the buy is
  // not written until a fresh check has counted it. The units are compared too, since a close at its
  // buying price, or two that offset, leave the result unchanged. Null when a result is not recorded.
  function book(): string | null {
    const realized = journal.realizedPnlCents();
    if (realized === null) return null;
    return JSON.stringify([realized, [...journal.heldUnits()].sort((a, b) => a[0] - b[0])]);
  }
  let checkedBook: string | null = null;
  function markLossChecked() { checkedBook = book(); }
  function lossHold(): string | null {
    const current = book();
    if (current === null) return "A closed trade's result is not recorded, so the loss cannot be measured; the buy needs a fresh check";
    if (current !== checkedBook) return 'A close or fill was recorded after the loss check; the buy needs a fresh check';
    return null;
  }

  // What stops any order: writes not armed, or a run of rejections that has reached the limit,
  // whether or not the kill switch has been turned on for it yet. It runs before the order-specific
  // checks and again immediately before each write, buys, closes and flatten cancels alike.
  function heldReason(): string | null {
    if (!ordersArmed) return 'Real order writes are not armed for this engine';
    const run = streak();
    if (run >= limits.rejectionsToHalt) return `${run} orders rejected by ${venue.name} in a row; no order is sent until a person turns the kill switch off`;
    return null;
  }

  // Uses up the approved request for an order while approvals are needed. A buy is sent only on the
  // request its decision selected; once selected, that request is used, its terms matched and its
  // deadline carried to the write even if another order became the tenth meanwhile. A refusal names
  // why; a used approval gives its deadline, which the write itself must still be inside.
  function takeApproval(target: Parameters<RealStore['useApproved']>[1], check: (approval: Approval) => string | null, what: string, selected?: number): SendCheck {
    if (selected === undefined && !approvalsNeeded()) return null;
    if (selected === undefined && target.kind === 'buy') return `This ${what} needs a person's approval on the dashboard`;
    const taken = store.useApproved(now(), target, check, selected);
    if (!taken) return `This ${what} needs a person's approval on the dashboard`;
    return taken.mismatch === null ? { approvedUntil: Date.parse(taken.approval.expiresAt) } : `${taken.mismatch}; it needs a fresh approval`;
  }

  // Runs after the gates approve a buy and before it is saved or written: the hold, the venue's costs,
  // then the approved request selected for the buy's decision, which is used up here.
  async function beforeSend(order: OpenOrder, costCents: number, selected?: number, sourceStillPermitted?: () => boolean): Promise<SendCheck> {
    const held = heldReason();
    if (held) return held;
    const planRefusal = 'This buy has no matching approved live session plan';
    if (sourceStillPermitted && !sourceStillPermitted()) return planRefusal;
    const at = now();
    if (!broker.quoteCosts) return 'The venue answers no costs before a buy';
    let quote: CostQuote;
    try {
      quote = await broker.quoteCosts(order);
    } catch (error) {
      const reason = `${venue.name}'s costs could not be read: ${error instanceof Error ? error.message : 'unknown'}`;
      store.recordCosts({ at: at.toISOString(), symbol: order.symbol, instrument: order.instrument, costCents, spreadBps: null, totalBps: null, verdict: reason, answer: null });
      return reason;
    }
    const verdict = judgeCosts(quote, order.symbol, costCents, limits, buyTaxBps, venue.name);
    store.recordCosts({ at: at.toISOString(), symbol: order.symbol, instrument: order.instrument, costCents, spreadBps: verdict.spreadBps, totalBps: verdict.totalBps,
      verdict: verdict.reason ?? 'within limits', answer: quote });
    if (!verdict.ok) return verdict.reason;
    if (sourceStillPermitted && !sourceStillPermitted()) return planRefusal;
    return takeApproval({ kind: 'buy', instrument: order.instrument }, approval => approvalMismatch(approval, { kind: 'buy', order, costCents }), 'buy', selected);
  }

  const beforeSessionPlanSend = (order: OpenOrder, costCents: number, selected: number | undefined, sourceStillPermitted: () => boolean) =>
    beforeSend(order, costCents, selected, sourceStillPermitted);

  // Runs after the engine approves a close and before it is written: the hold, then, while approvals
  // are needed, the position's approved request.
  async function beforeClose(position: { positionId: number; instrument: InstrumentKey }): Promise<SendCheck> {
    const held = heldReason();
    if (held) return held;
    return takeApproval({ kind: 'close', positionId: position.positionId }, approval => approvalMismatch(approval, { kind: 'close', ...position }), 'close');
  }

  // A person turning the kill switch off starts a new run of rejections.
  function resetStreak() { store.setState(STREAK_RESET_KEY, String(journal.lastEventSeq())); }

  return { approvalsNeeded, sentOrders, beforeSend, beforeSessionPlanSend, beforeClose, heldReason, lossHold, markLossChecked, streak, resetStreak, ordersArmed };
}

export type RealGuard = ReturnType<typeof createRealGuard>;