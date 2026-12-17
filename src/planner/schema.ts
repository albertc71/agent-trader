import { MAX_PER_STOCK_PCT, RATINGS, type Rating, type RiskConfig } from '../risk/config.ts';
import type { LlmPlannerMode, PlannerMode } from './config.ts';
import type { FeedDataset } from '../market/clearance.ts';

// Fixed menu of entry conditions a session plan may permit. The fast lane (Jev + code) checks
// whether the live chart matches the permitted entry condition.
export const ENTRY_CONDITIONS = [
  'breakout_above_prior_high',
  'pullback_to_20_avg',
  'gap_holding_after_30_minutes',
  'none',
] as const;
export type EntryCondition = typeof ENTRY_CONDITIONS[number];

export const MAX_POSITION_SHARE_PCT = 5;
export const PLAN_VERSION = 'tradingagents-v0.7.1' as const;
export type PlanTrigger = 'scheduled' | 'jev-escalation' | 'manual';

export interface PlannedStock {
  symbol: string;
  rating: Rating;
  conviction: number;
  thesis: string;
  entryCondition: EntryCondition;
  invalidation: string;
  positionSharePct: number;
}

export interface PlanUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  costMicros: number;
  calls: number;
}

export interface SessionPlan {
  version: typeof PLAN_VERSION;
  date: string;
  market: 'uk' | 'us';
  generatedAt: string;
  trigger: PlanTrigger;
  mode: PlannerMode;
  fallbackFrom?: LlmPlannerMode;
  liveCodexDraft?: string;
  marketProvenance?: { source: 'tiingo'; generation: string; planId?: string; datasets: readonly FeedDataset[]; products: Readonly<Record<FeedDataset, string>> };
  marketView: string;
  noTradeReasons: string[];
  stocks: Record<string, PlannedStock>;
  // Matches src/risk/engine.ts Plan.ratings so a SessionPlan passes directly into checkBuy.
  ratings: Record<string, Rating>;
  usage: PlanUsage;
}

export function emptyUsage(): PlanUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    costMicros: 0,
    calls: 0,
  };
}

export function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1));
    }
    throw new SyntaxError('Planner reply did not contain valid JSON');
  }
}

export interface PlanEnvelope {
  date: string;
  market: 'uk' | 'us';
  generatedAt: string;
  trigger: PlanTrigger;
  mode: PlannerMode;
  fallbackFrom?: LlmPlannerMode;
  symbols: string[];
  usage: PlanUsage;
}

const BUY_PERMITTED = new Set<Rating>(['Buy', 'Overweight']);

// Both Demo and Real use providers mode. Only the live engine supplies a limit, never the reply or the route.
type LiveLimits = Pick<RiskConfig, 'perStockPct'>;

function shareLimit(live?: LiveLimits): number {
  if (live === undefined) return MAX_POSITION_SHARE_PCT;
  const { perStockPct } = live;
  if (!Number.isFinite(perStockPct) || perStockPct <= 0 || perStockPct > MAX_PER_STOCK_PCT) {
    throw new RangeError(`Live perStockPct must be positive and at most ${MAX_PER_STOCK_PCT}`);
  }
  return perStockPct;
}

function parseStockEntry(symbol: string, raw: unknown, maxShare: number): PlannedStock {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError(`Plan entry for ${symbol} must be an object`);
  }
  const obj = raw as Record<string, unknown>;
  const rating = obj.rating;
  if (typeof rating !== 'string' || !(RATINGS as readonly string[]).includes(rating)) {
    throw new TypeError(`Plan rating for ${symbol} must be one of ${RATINGS.join(', ')}`);
  }
  const conviction = obj.conviction;
  if (typeof conviction !== 'number' || !Number.isFinite(conviction) || conviction < -1 || conviction > 1) {
    throw new RangeError(`Plan conviction for ${symbol} must be a number from -1 to 1`);
  }
  const thesis = typeof obj.thesis === 'string' ? obj.thesis.trim() : '';
  if (!thesis) throw new TypeError(`Plan thesis for ${symbol} must be a non-empty string`);

  const entryCondition = obj.entryCondition;
  if (typeof entryCondition !== 'string' || !(ENTRY_CONDITIONS as readonly string[]).includes(entryCondition)) {
    throw new TypeError(`Plan entryCondition for ${symbol} must be one of ${ENTRY_CONDITIONS.join(', ')}`);
  }
  const invalidation = typeof obj.invalidation === 'string' ? obj.invalidation.trim() : '';
  if (!invalidation) throw new TypeError(`Plan invalidation for ${symbol} must be a non-empty string`);

  const rawShare = obj.positionSharePct;
  if (typeof rawShare !== 'number' || !Number.isFinite(rawShare) || rawShare < 0 || rawShare > maxShare) {
    throw new RangeError(`Plan positionSharePct for ${symbol} must be from 0 to ${maxShare}`);
  }
  // Non-buy ratings never carry a buy allocation.
  const positionSharePct = BUY_PERMITTED.has(rating as Rating) ? rawShare : 0;

  return {
    symbol,
    rating: rating as Rating,
    conviction,
    thesis,
    entryCondition: entryCondition as EntryCondition,
    invalidation,
    positionSharePct,
  };
}

export function parseSessionPlan(raw: unknown, envelope: PlanEnvelope, live?: LiveLimits): SessionPlan {
  const maxShare = shareLimit(live);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('Session plan JSON must be an object');
  }
  const obj = raw as Record<string, unknown>;
  const marketView = typeof obj.marketView === 'string' ? obj.marketView.trim() : '';
  if (!marketView) throw new TypeError('Session plan marketView must be a non-empty string');

  if (!Array.isArray(obj.noTradeReasons) || obj.noTradeReasons.some(item => typeof item !== 'string')) {
    throw new TypeError('Session plan noTradeReasons must be an array of strings');
  }
  const noTradeReasons = obj.noTradeReasons.map(s => s.trim()).filter(Boolean);

  if (!obj.stocks || typeof obj.stocks !== 'object' || Array.isArray(obj.stocks)) {
    throw new TypeError('Session plan stocks must be an object keyed by symbol');
  }
  const rawStocks = obj.stocks as Record<string, unknown>;
  const stocks: Record<string, PlannedStock> = {};
  const ratings: Record<string, Rating> = {};
  for (const symbol of envelope.symbols) {
    const parsed = parseStockEntry(symbol, rawStocks[symbol], maxShare);
    stocks[symbol] = parsed;
    ratings[symbol] = parsed.rating;
  }

  return {
    version: PLAN_VERSION,
    date: envelope.date,
    market: envelope.market,
    generatedAt: envelope.generatedAt,
    trigger: envelope.trigger,
    mode: envelope.mode,
    ...(envelope.fallbackFrom ? { fallbackFrom: envelope.fallbackFrom } : {}),
    marketView,
    noTradeReasons,
    stocks,
    ratings,
    usage: envelope.usage,
  };
}

export function sessionPlanJsonSchema(symbols: string[], live?: LiveLimits): Record<string, unknown> {
  const stockEntrySchema = {
    type: 'object',
    properties: {
      rating: { type: 'string', enum: [...RATINGS] },
      conviction: { type: 'number' },
      thesis: { type: 'string' },
      entryCondition: { type: 'string', enum: [...ENTRY_CONDITIONS] },
      invalidation: { type: 'string' },
      // Demo also routes to providers that reject numeric constraints in structured output.
      positionSharePct: { type: 'number', ...(live ? { minimum: 0, maximum: shareLimit(live) } : {}) },
    },
    required: ['rating', 'conviction', 'thesis', 'entryCondition', 'invalidation', 'positionSharePct'],
    additionalProperties: false,
  };
  const stockProperties: Record<string, unknown> = {};
  for (const symbol of symbols) stockProperties[symbol] = stockEntrySchema;
  return {
    type: 'object',
    properties: {
      marketView: { type: 'string' },
      noTradeReasons: { type: 'array', items: { type: 'string' } },
      stocks: {
        type: 'object',
        properties: stockProperties,
        required: symbols,
        additionalProperties: false,
      },
    },
    required: ['marketView', 'noTradeReasons', 'stocks'],
    additionalProperties: false,
  };
}
