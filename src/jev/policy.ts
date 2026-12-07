import type { RiskConfig } from '../risk/config.ts';
import type { NewsScreenResult } from './client.ts';

// Deterministic news policy for Jev's fast-lane scores. Thresholds come from config/risk.json
// (via RiskConfig), and buy gating lives in risk engine Gate 5 (chartCondition, entry_match,
// invalidated, and 30-minute news block).

export type NewsPolicyThresholds = Pick<RiskConfig, 'newsBlockScore' | 'escalateScore' | 'maxEscalationsPerDay'>;

export interface NewsPolicyInput {
  result: Pick<NewsScreenResult, 'ticker' | 'contradicts' | 'promo' | 'escalate'>;
  isHeld: boolean;
  escalationsToday: number;
  thresholds: NewsPolicyThresholds;
}

export interface NewsPolicyAction {
  symbol: string;
  blockBuy: boolean;
  proposeEarlyExit: boolean;
  requestReplan: boolean;
}

const isScore = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

export function evaluateNewsPolicy(input: NewsPolicyInput): NewsPolicyAction {
  const t = input.thresholds;
  const symbol = input.result.ticker;
  const matched = symbol !== 'none';
  const contradicts = isScore(input.result.contradicts) && input.result.contradicts >= t.newsBlockScore;
  const promo = isScore(input.result.promo) && input.result.promo >= t.newsBlockScore;
  const escalate = isScore(input.result.escalate) && input.result.escalate >= t.escalateScore;
  const capOk = Number.isSafeInteger(input.escalationsToday) && input.escalationsToday >= 0 && input.escalationsToday < t.maxEscalationsPerDay;

  return {
    symbol,
    blockBuy: matched && (contradicts || promo),
    proposeEarlyExit: matched && input.isHeld && contradicts,
    // An item Jev cannot tie to one watched stock has no plan to re-read, so it asks for no re-plan.
    requestReplan: matched && escalate && capOk,
  };
}
