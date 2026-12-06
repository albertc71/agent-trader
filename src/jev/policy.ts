import type { NewsItem } from '../risk/engine.ts';
import type { NewsScreenResult } from './client.ts';

// Deterministic code policy for Jev's fast-lane scores. Item text is untrusted, so no single
// news item ever permits a buy; buys require the code chart condition, entry_match >= 0.8,
// invalidated <= 0.3, and no recent contradicts/promo block.

export interface JevPolicyThresholds {
  entryMatchMin: number;
  invalidatedMax: number;
  newsBlockScore: number;
  newsBlockMinutes: number;
  escalateScore: number;
  maxEscalationsPerDay: number;
}

export const JEV_POLICY_DEFAULTS: Readonly<JevPolicyThresholds> = Object.freeze({
  entryMatchMin: 0.8,
  invalidatedMax: 0.3,
  newsBlockScore: 0.7,
  newsBlockMinutes: 30,
  escalateScore: 0.7,
  maxEscalationsPerDay: 4,
});

export interface BuyPolicyInput {
  chartCondition: boolean;
  entryMatch: number | null;
  invalidated: number | null;
  newsItems: readonly NewsItem[];
  now: Date;
  thresholds?: JevPolicyThresholds;
}

export type BuyPolicyDecision =
  | { allowed: true; reason: null }
  | { allowed: false; reason: string };

const isScore = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

export function evaluateBuyPolicy(input: BuyPolicyInput): BuyPolicyDecision {
  const t = input.thresholds ?? JEV_POLICY_DEFAULTS;
  if (input.chartCondition !== true) {
    return { allowed: false, reason: 'Code chart condition is false' };
  }
  if (!isScore(input.entryMatch)) {
    return { allowed: false, reason: `Jev entry_match ${String(input.entryMatch)} is not a valid score` };
  }
  if (input.entryMatch < t.entryMatchMin) {
    return { allowed: false, reason: `Jev entry_match ${input.entryMatch} is under ${t.entryMatchMin}` };
  }
  if (!isScore(input.invalidated)) {
    return { allowed: false, reason: `Jev invalidated ${String(input.invalidated)} is not a valid score` };
  }
  if (input.invalidated > t.invalidatedMax) {
    return { allowed: false, reason: `Jev invalidated ${input.invalidated} is over ${t.invalidatedMax}` };
  }
  if (!Array.isArray(input.newsItems)) {
    return { allowed: false, reason: 'News items cannot be read' };
  }
  const cutoff = input.now.getTime() - t.newsBlockMinutes * 60_000;
  for (const item of input.newsItems) {
    const at = item && typeof item.at === 'string' ? Date.parse(item.at) : NaN;
    // Unreadable timestamps are treated as recent so a bad timestamp cannot bypass a block.
    if (Number.isFinite(at) && at < cutoff) continue;
    if (!isScore(item?.contradicts) || !isScore(item?.promotional)) {
      return { allowed: false, reason: 'A news item has unreadable scores' };
    }
    if (item.contradicts >= t.newsBlockScore) {
      return { allowed: false, reason: `Contradicting news (${item.contradicts}) blocks buys for ${t.newsBlockMinutes} minutes` };
    }
    if (item.promotional >= t.newsBlockScore) {
      return { allowed: false, reason: `Promotional news (${item.promotional}) blocks buys for ${t.newsBlockMinutes} minutes` };
    }
  }
  return { allowed: true, reason: null };
}

export interface NewsPolicyInput {
  result: Pick<NewsScreenResult, 'ticker' | 'contradicts' | 'promo' | 'escalate'>;
  isHeld: boolean;
  escalationsToday: number;
  thresholds?: JevPolicyThresholds;
}

export interface NewsPolicyAction {
  symbol: string;
  allowBuy: false;
  blockBuy: boolean;
  proposeEarlyExit: boolean;
  requestReplan: boolean;
}

export function evaluateNewsPolicy(input: NewsPolicyInput): NewsPolicyAction {
  const t = input.thresholds ?? JEV_POLICY_DEFAULTS;
  const symbol = input.result.ticker;
  const matched = symbol !== 'none';
  const contradicts = isScore(input.result.contradicts) && input.result.contradicts >= t.newsBlockScore;
  const promo = isScore(input.result.promo) && input.result.promo >= t.newsBlockScore;
  const escalate = isScore(input.result.escalate) && input.result.escalate >= t.escalateScore;
  const capOk = Number.isSafeInteger(input.escalationsToday) && input.escalationsToday >= 0 && input.escalationsToday < t.maxEscalationsPerDay;

  return {
    symbol,
    // Item text is untrusted; no single news item ever triggers or permits a buy.
    allowBuy: false,
    blockBuy: matched && (contradicts || promo),
    proposeEarlyExit: matched && input.isHeld && contradicts,
    requestReplan: escalate && capOk,
  };
}
