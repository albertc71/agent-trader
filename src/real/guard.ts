// What a Real engine checks on top of the risk engine's gates: a person's approval of each of the
// first buys, eToro's quoted costs before every buy, and a run of eToro rejections, which turns the
// kill switch on. Each check refuses the buy when it cannot tell, never lets it through.
import type { BrokerAdapter, CostQuote, OpenOrder } from '../broker/adapter.ts';
import type { Intent, Journal } from '../orders/journal.ts';
import { UNRESOLVED } from '../orders/journal.ts';
import { marketOf, withTax } from '../risk/engine.ts';
import { bps } from '../risk/config.ts';
import type { RealLimits } from './config.ts';
import type { RealStore } from './store.ts';

export interface CostVerdict {
  ok: boolean;
  spreadBps: number | null;
  totalBps: number | null;
  reason: string | null;
}

const SPREAD_KINDS = ['marketSpread', 'markup'];
const STAMP_DUTY_KIND = 'sdrt';

// Turns eToro's quoted charges for a buy costing costCents into whole basis points of that cost,
// rounded up, and judges them against the Real limits. Charges come as money, not percentages; a
// charge in any currency but US dollars cannot be compared with a dollar cost, so it refuses the
// buy. A London buy whose answer names no stamp duty is charged the duty the law sets.
export function judgeCosts(quote: CostQuote, symbol: string, costCents: number, limits: Pick<RealLimits, 'maxSpreadPct' | 'maxTotalCostPct'>, buyTaxBps: { uk: number; us: number }): CostVerdict {
  const refuse = (reason: string, spreadBps: number | null = null, totalBps: number | null = null): CostVerdict => ({ ok: false, spreadBps, totalBps, reason });
  if (!Number.isSafeInteger(costCents) || costCents <= 0) return refuse('The buy has no readable cost');
  if (!quote || !Array.isArray(quote.charges)) return refuse('eToro sent no readable costs');
  if (quote.charges.some(charge => charge.currency.toUpperCase() !== 'USD')) return refuse('eToro quoted a cost in a currency other than US dollars');
  const cents = (amount: number) => Math.ceil(amount * 100 - 1e-9);
  const spreadCents = quote.charges.filter(charge => SPREAD_KINDS.includes(charge.kind)).reduce((sum, charge) => sum + cents(charge.amount), 0);
  let totalCents = quote.charges.reduce((sum, charge) => sum + cents(charge.amount), 0);
  const tax = buyTaxBps[marketOf(symbol)];
  if (tax > 0 && !quote.charges.some(charge => charge.kind === STAMP_DUTY_KIND)) totalCents += withTax(costCents, tax) - costCents;
  const toBps = (part: number) => Math.ceil(part * 10_000 / costCents);
  const spreadBps = toBps(spreadCents);
  const totalBps = toBps(totalCents);
  if (spreadBps > bps(limits.maxSpreadPct)) return refuse(`eToro's spread is ${(spreadBps / 100).toFixed(2)}% of the buy, over ${limits.maxSpreadPct}%`, spreadBps, totalBps);
  if (totalBps > bps(limits.maxTotalCostPct)) return refuse(`eToro's costs are ${(totalBps / 100).toFixed(2)}% of the buy, over ${limits.maxTotalCostPct}%`, spreadBps, totalBps);
  return { ok: true, spreadBps, totalBps, reason: null };
}

// An open eToro answered: one it accepted, settled or rejected. An open refused before it was sent
// (the kill switch, a failed check) never reached eToro.
const reachedEtoro = (intent: Intent) => intent.state !== 'refused' || /^HTTP 4\d\d/.test(intent.detail ?? '');
const rejectedByEtoro = (intent: Intent) => intent.state === 'rejected' || (intent.state === 'refused' && /^HTTP 4\d\d/.test(intent.detail ?? ''));

// How many of the newest buys since `since` eToro rejected in a row. Buys still unsettled, and buys
// refused before sending, neither count nor end the run; any other settled buy ends it.
export function rejectionStreak(opens: readonly Intent[]): number {
  let streak = 0;
  for (const intent of opens) {
    if (UNRESOLVED.includes(intent.state)) continue;
    if (rejectedByEtoro(intent)) { streak++; continue; }
    if (intent.state === 'refused') continue;
    break;
  }
  return streak;
}

export interface RealGuardOptions {
  limits: RealLimits;
  buyTaxBps: { uk: number; us: number };
  store: RealStore;
  journal: Pick<Journal, 'opensSince'>;
  broker: Pick<BrokerAdapter, 'quoteCosts'>;
  now: () => Date;
}

export const STREAK_RESET_KEY = 'rejections.resetAt';
const EPOCH = '1970-01-01T00:00:00.000Z';

export function createRealGuard({ limits, buyTaxBps, store, journal, broker, now }: RealGuardOptions) {
  // Buys sent to eToro so far, every one since the engine's first.
  const sentBuys = () => journal.opensSince(EPOCH, 100_000).filter(reachedEtoro).length;
  const approvalsNeeded = () => sentBuys() < limits.approvalsRequired;

  // Runs after the gates approve a buy and before it is saved or written: eToro's costs first, then,
  // while approvals are needed, the stock's approved request, which is used up here. A refusal names why.
  async function beforeSend(order: OpenOrder, costCents: number): Promise<string | null> {
    const at = now();
    if (!broker.quoteCosts) return 'The venue answers no costs before a buy';
    let quote: CostQuote;
    try {
      quote = await broker.quoteCosts(order);
    } catch (error) {
      const reason = `eToro's costs could not be read: ${error instanceof Error ? error.message : 'unknown'}`;
      store.recordCosts({ at: at.toISOString(), symbol: order.symbol, instrument: order.instrument, costCents, spreadBps: null, totalBps: null, verdict: reason, answer: null });
      return reason;
    }
    const verdict = judgeCosts(quote, order.symbol, costCents, limits, buyTaxBps);
    store.recordCosts({ at: at.toISOString(), symbol: order.symbol, instrument: order.instrument, costCents, spreadBps: verdict.spreadBps, totalBps: verdict.totalBps,
      verdict: verdict.reason ?? 'within limits', answer: quote });
    if (!verdict.ok) return verdict.reason;
    if (approvalsNeeded()) {
      const approval = store.useApproved(now(), order.instrument);
      if (!approval) return 'This buy needs a person\'s approval on the dashboard';
      if (costCents > approval.costCents) return `The buy now costs US$${(costCents / 100).toFixed(2)}, over the US$${(approval.costCents / 100).toFixed(2)} approved`;
    }
    return null;
  }

  function streak(): number {
    return rejectionStreak(journal.opensSince(store.getState(STREAK_RESET_KEY) ?? EPOCH, 100));
  }

  // A person turning the kill switch off starts a new run of rejections.
  function resetStreak() { store.setState(STREAK_RESET_KEY, now().toISOString()); }

  return { approvalsNeeded, sentBuys, beforeSend, streak, resetStreak };
}

export type RealGuard = ReturnType<typeof createRealGuard>;
