import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The one file that holds every risk default. The engine reads nothing else for its limits, and a
// file that is missing, unreadable or out of range is refused, so the engine never runs without limits.
export const DEFAULT_CONFIG_PATH = fileURLToPath(new URL('../../config/risk.json', import.meta.url));

export const RATINGS = ['Buy', 'Overweight', 'Hold', 'Underweight', 'Sell'] as const;
export type Rating = typeof RATINGS[number];
export const MAX_PER_STOCK_PCT = 25;

export interface RiskConfig {
  quoteMaxAgeSeconds: number;
  buyRatings: Rating[];
  entryMatchMin: number;
  invalidatedMax: number;
  newsBlockScore: number;
  newsBlockMinutes: number;
  escalateScore: number;
  maxEscalationsPerDay: number;
  perStockPct: number;
  grossPct: number;
  maxPositions: number;
  dayLossPausePct: number;
  drawdownHalvePct: number;
  drawdownHaltPct: number;
  leverage: number;
  limitBandPct: number;
  stopLossPct: number;
  takeProfitPct: number;
  maxOrdersPerDay: number;
  aiDailySpendCapUsd: number;
}

interface Field { name: keyof RiskConfig; label: string; unit: string; gate: string; min: number; max: number; integer?: boolean; hundredths?: boolean }

// Percentages are kept to two decimal places so every limit compares as whole basis points. Each
// ceiling bounds what one edit of this file can risk: no single stock above a quarter of equity, no
// more than 50 positions, 200 orders or 24 re-plans a day, and no more than US$50 of AI a day.
const FIELDS: Field[] = [
  { name: 'quoteMaxAgeSeconds', label: 'Oldest quote a buy may use', unit: 's', gate: '3 fresh inputs', min: 1, max: 600, integer: true },
  { name: 'entryMatchMin', label: 'Lowest Jev entry_match for a buy', unit: '', gate: '5 two signals', min: 0, max: 1 },
  { name: 'invalidatedMax', label: 'Highest Jev invalidated for a buy', unit: '', gate: '5 two signals', min: 0, max: 1 },
  { name: 'newsBlockScore', label: 'Contradicts or promotional score that blocks a buy', unit: '', gate: '5 two signals', min: 0, max: 1 },
  { name: 'newsBlockMinutes', label: 'How long such a news item blocks buys on its stock', unit: 'min', gate: '5 two signals', min: 0, max: 1440, integer: true },
  { name: 'escalateScore', label: 'Jev escalate score that asks for a re-plan', unit: '', gate: 'Jev fast lane', min: 0, max: 1 },
  { name: 'maxEscalationsPerDay', label: 'Most Jev re-plan escalations in a London day', unit: 'escalations', gate: 'Jev fast lane', min: 0, max: 24, integer: true },
  { name: 'perStockPct', label: 'Largest buy per stock', unit: '% of equity', gate: '6 size caps', min: 0.01, max: MAX_PER_STOCK_PCT, hundredths: true },
  { name: 'grossPct', label: 'Largest total invested', unit: '% of equity', gate: '6 size caps', min: 0.01, max: 100, hundredths: true },
  { name: 'maxPositions', label: 'Most open positions', unit: 'positions', gate: '6 size caps', min: 1, max: 50, integer: true },
  { name: 'dayLossPausePct', label: 'Day loss that pauses buys until the next day', unit: '% of day start', gate: '7 loss rules', min: 0.01, max: 100, hundredths: true },
  { name: 'drawdownHalvePct', label: 'Drawdown from peak that halves buy sizes', unit: '% of peak', gate: '7 loss rules', min: 0.01, max: 100, hundredths: true },
  { name: 'drawdownHaltPct', label: 'Drawdown from peak that closes all and halts', unit: '% of peak', gate: '7 loss rules', min: 0.01, max: 100, hundredths: true },
  { name: 'leverage', label: 'Leverage', unit: 'x', gate: '8 order shape', min: 1, max: 1, integer: true },
  { name: 'limitBandPct', label: 'Largest gap between limit and quote', unit: '% of quote', gate: '8 order shape', min: 0.01, max: 10, hundredths: true },
  { name: 'stopLossPct', label: 'Stop loss under the limit', unit: '%', gate: '8 order shape', min: 0.01, max: 50, hundredths: true },
  { name: 'takeProfitPct', label: 'Take profit over the limit', unit: '%', gate: '8 order shape', min: 0.01, max: 100, hundredths: true },
  { name: 'maxOrdersPerDay', label: 'Most orders approved in a day, forced closes under the drawdown halt excepted', unit: 'orders', gate: '8 order shape', min: 0, max: 200, integer: true },
  { name: 'aiDailySpendCapUsd', label: 'AI spend a day before planning calls stop', unit: 'US$', gate: 'AI spend cap', min: 0, max: 50, hundredths: true },
];

export function parseRiskConfig(value: unknown): RiskConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Risk config must be an object');
  const input = value as Record<string, unknown>;
  const known = new Set<string>([...FIELDS.map(field => field.name), 'buyRatings']);
  for (const key of Object.keys(input)) if (!known.has(key)) throw new TypeError(`Unknown risk setting ${key}`);
  const config = {} as Record<string, unknown>;
  for (const field of FIELDS) {
    const raw = input[field.name];
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < field.min || raw > field.max) throw new RangeError(`Risk setting ${field.name} must be a number from ${field.min} to ${field.max}`);
    if (field.integer && !Number.isInteger(raw)) throw new RangeError(`Risk setting ${field.name} must be a whole number`);
    if (field.hundredths && Math.abs(Math.round(raw * 100) - raw * 100) > 1e-9) throw new RangeError(`Risk setting ${field.name} allows two decimal places`);
    config[field.name] = raw;
  }
  const ratings = input.buyRatings;
  if (!Array.isArray(ratings) || ratings.length === 0 || ratings.some(item => !(RATINGS as readonly unknown[]).includes(item))) throw new TypeError(`Risk setting buyRatings must list some of ${RATINGS.join(', ')}`);
  if (ratings.some(item => item === 'Hold' || item === 'Underweight' || item === 'Sell')) throw new RangeError('Risk setting buyRatings allows only Buy and Overweight');
  config.buyRatings = [...new Set(ratings)];
  const result = config as unknown as RiskConfig;
  if (result.drawdownHalvePct >= result.drawdownHaltPct) throw new RangeError('drawdownHalvePct must be under drawdownHaltPct');
  if (result.perStockPct > result.grossPct) throw new RangeError('perStockPct must not be over grossPct');
  if (result.dayLossPausePct > result.drawdownHaltPct) throw new RangeError('dayLossPausePct must not be over drawdownHaltPct');
  if (result.invalidatedMax >= result.entryMatchMin) throw new RangeError('invalidatedMax must be under entryMatchMin');
  return result;
}

export function loadRiskConfig(path = DEFAULT_CONFIG_PATH): RiskConfig {
  return parseRiskConfig(JSON.parse(readFileSync(path, 'utf8')));
}

// What the dashboard lists: every limit with its label, value, unit and the gate that uses it.
export function describeRiskConfig(config: RiskConfig): { name: string; label: string; value: string; unit: string; gate: string }[] {
  return [
    ...FIELDS.slice(0, 1).map(field => ({ name: field.name, label: field.label, value: String(config[field.name]), unit: field.unit, gate: field.gate })),
    { name: 'buyRatings', label: 'Plan ratings that allow a buy', value: config.buyRatings.join(', '), unit: '', gate: '4 plan permits' },
    ...FIELDS.slice(1).map(field => ({ name: field.name, label: field.label, value: String(config[field.name]), unit: field.unit, gate: field.gate })),
  ];
}

// Whole basis points of a percentage setting, so limits are computed in integers.
export const bps = (pct: number) => Math.round(pct * 100);
