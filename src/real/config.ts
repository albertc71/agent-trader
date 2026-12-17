// Real engine limits, kept per live broker in config/risk-real.json (eToro Real) and
// config/risk-saxo-live.json (Saxo Live) beside the shared risk settings. Each ceiling below is the
// most an edit of either file can set: an edit may tighten a Real limit, never loosen it past the
// amounts agreed for real money.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseRiskConfig } from '../risk/config.ts';
import type { RiskConfig } from '../risk/config.ts';

export const DEFAULT_REAL_CONFIG_PATH = fileURLToPath(new URL('../../config/risk-real.json', import.meta.url));
export const DEFAULT_SAXO_LIVE_CONFIG_PATH = fileURLToPath(new URL('../../config/risk-saxo-live.json', import.meta.url));

export interface RealLimits {
  // The most one buy may cost in US cents, London stamp duty included.
  maxOrderCents: number;
  // The most the engine's own open positions and unsettled buys may cost together, in US cents.
  maxOpenCents: number;
  // A fall of the engine's own book this many US cents under the day's start pauses buys until the next London day.
  dayLossPauseCents: number;
  // How many of the first buys a person approves one by one on the dashboard.
  approvalsRequired: number;
  approvalExpiryMinutes: number;
  // eToro's quoted spread (market spread plus markup), and every charge together, as a share of the buy.
  maxSpreadPct: number;
  maxTotalCostPct: number;
  // How many buys eToro rejects in a row before the kill switch turns on.
  rejectionsToHalt: number;
}

export interface RealRiskConfig {
  risk: RiskConfig;
  real: RealLimits;
}

interface Bound { min: number; max: number; integer?: boolean; hundredths?: boolean }

const REAL_FIELDS: Record<keyof RealLimits, Bound> = {
  maxOrderCents: { min: 1, max: 5_000, integer: true },
  maxOpenCents: { min: 1, max: 25_000, integer: true },
  dayLossPauseCents: { min: 1, max: 2_500, integer: true },
  approvalsRequired: { min: 10, max: 1_000, integer: true },
  approvalExpiryMinutes: { min: 1, max: 10, integer: true },
  maxSpreadPct: { min: 0.01, max: 0.5, hundredths: true },
  maxTotalCostPct: { min: 0.01, max: 1, hundredths: true },
  rejectionsToHalt: { min: 1, max: 5, integer: true },
};

// The shared settings a Real book may not loosen past: three positions and a 10% fall of its own book.
export const REAL_MAX_POSITIONS = 3;
export const REAL_MAX_DRAWDOWN_HALT_PCT = 10;

export function parseRealLimits(value: unknown): RealLimits {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Real limits must be an object');
  const input = value as Record<string, unknown>;
  for (const key of Object.keys(input)) if (!Object.hasOwn(REAL_FIELDS, key)) throw new TypeError(`Unknown Real limit ${key}`);
  const result = {} as Record<string, number>;
  for (const [name, bound] of Object.entries(REAL_FIELDS)) {
    const raw = input[name];
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < bound.min || raw > bound.max) throw new RangeError(`Real limit ${name} must be a number from ${bound.min} to ${bound.max}`);
    if (bound.integer && !Number.isInteger(raw)) throw new RangeError(`Real limit ${name} must be a whole number`);
    if (bound.hundredths && Math.abs(Math.round(raw * 100) - raw * 100) > 1e-9) throw new RangeError(`Real limit ${name} allows two decimal places`);
    result[name] = raw;
  }
  const limits = result as unknown as RealLimits;
  if (limits.maxOrderCents > limits.maxOpenCents) throw new RangeError('maxOrderCents must not be over maxOpenCents');
  if (limits.maxSpreadPct > limits.maxTotalCostPct) throw new RangeError('maxSpreadPct must not be over maxTotalCostPct');
  return limits;
}

export function parseRealRiskConfig(value: unknown): RealRiskConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Risk config must be an object');
  const { real, ...shared } = value as Record<string, unknown>;
  if (real === undefined) throw new TypeError('A Real risk config needs its real limits');
  const risk = parseRiskConfig(shared);
  if (risk.maxPositions > REAL_MAX_POSITIONS) throw new RangeError(`A Real book holds at most ${REAL_MAX_POSITIONS} positions`);
  if (risk.drawdownHaltPct > REAL_MAX_DRAWDOWN_HALT_PCT) throw new RangeError(`A Real book halts at a fall of ${REAL_MAX_DRAWDOWN_HALT_PCT}% or less`);
  return { risk, real: parseRealLimits(real) };
}

export function loadRealRiskConfig(path: string): RealRiskConfig {
  return parseRealRiskConfig(JSON.parse(readFileSync(path, 'utf8')));
}
