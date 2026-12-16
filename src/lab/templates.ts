// Declarative strategy templates: a strategy is a JSON file naming one of these kinds, its settings,
// and the settings the lab may search over. No strategy brings its own code, so every one runs
// through the same backtester and the same gates, and its entries read only bars up to their own.
//
// Every kind is long-only and exits by an ATR-scaled stop and target set from the ATR of the bar
// that signalled the entry, a holding limit, and the kind's own exit signal where it has one. After
// cooldownLosses losing trades in a row a stock takes no entry for cooldownBars bars (0 turns it off).

import { atr, directional, ema, rsi } from './indicators.ts';
import type { RangeBar, Series } from './indicators.ts';

export const TEMPLATE_KINDS = ['breakout', 'pullback', 'gap-hold', 'regime'] as const;
export type TemplateKind = typeof TEMPLATE_KINDS[number];

export type Params = Record<string, number>;

export interface Template {
  id: string;
  kind: TemplateKind;
  description: string;
  // A value for every setting the kind takes; the grid's values replace the ones it names.
  params: Params;
  grid: Record<string, number[]>;
}

interface ParamSpec {
  min: number;
  max: number;
  integer: boolean;
}

const int = (min: number, max: number): ParamSpec => ({ min, max, integer: true });
const real = (min: number, max: number): ParamSpec => ({ min, max, integer: false });

const COMMON: Record<string, ParamSpec> = {
  atrPeriod: int(2, 100),
  stopAtr: real(0.25, 10),
  targetAtr: real(0.25, 20),
  maxHoldBars: int(1, 500),
  cooldownLosses: int(0, 20),
  cooldownBars: int(0, 250),
};

export const PARAM_SPECS: Readonly<Record<TemplateKind, Record<string, ParamSpec>>> = {
  // Close above the highest high of the previous `lookback` bars, and above its EMA when trendPeriod
  // is not 0.
  breakout: { ...COMMON, lookback: int(2, 250), trendPeriod: int(0, 400) },
  // Close above its trend EMA with RSI under rsiBelow; exits when RSI climbs over exitRsiAbove.
  pullback: { ...COMMON, trendPeriod: int(2, 400), rsiPeriod: int(2, 50), rsiBelow: real(1, 50), exitRsiAbove: real(50, 99) },
  // Opened at least gapAtr ATRs above the prior close and closed at or above its open without
  // trading back to the prior close: the gap held through the session.
  'gap-hold': { ...COMMON, gapAtr: real(0.1, 5) },
  // ADX regime switch with hysteresis: trending from ADX >= adxEnter until ADX < adxExit. Above the
  // trend EMA it buys breakouts of `lookback` bars while trending and RSI dips under rsiBelow while
  // not.
  regime: { ...COMMON, trendPeriod: int(2, 400), adxPeriod: int(2, 50), adxEnter: real(5, 60), adxExit: real(5, 60), lookback: int(2, 250), rsiPeriod: int(2, 50), rsiBelow: real(1, 50) },
};

// The most setting combinations one template may search: each is a trial the journal counts, and
// the permutation tests rerun the whole search 1,000 times.
export const MAX_COMBINATIONS = 64;

function constraintErrors(kind: TemplateKind, params: Params): string[] {
  const errors: string[] = [];
  if (kind === 'regime' && !(params.adxExit < params.adxEnter)) errors.push('adxExit must be below adxEnter, or the regime has no hysteresis');
  if (kind === 'pullback' && !(params.rsiBelow < params.exitRsiAbove)) errors.push('rsiBelow must be below exitRsiAbove');
  return errors;
}

// Reads a template from parsed JSON, or throws naming every problem found.
export function parseTemplate(value: unknown): Template {
  const errors: string[] = [];
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  if (!raw) throw new Error('A template must be a JSON object');
  const known = new Set(['id', 'kind', 'description', 'params', 'grid']);
  for (const key of Object.keys(raw)) if (!known.has(key)) errors.push(`unknown field ${key}`);
  const id = raw.id;
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{1,63}$/.test(id)) errors.push('id must be 2 to 64 lower-case letters, digits or hyphens');
  const kind = raw.kind as TemplateKind;
  if (!TEMPLATE_KINDS.includes(kind)) {
    errors.push(`kind must be one of ${TEMPLATE_KINDS.join(', ')}`);
    throw new Error(`Invalid template: ${errors.join('; ')}`);
  }
  if (typeof raw.description !== 'string' || raw.description.trim() === '') errors.push('description must say what the strategy bets on');
  const specs = PARAM_SPECS[kind];
  const checkValue = (name: string, value: unknown, where: string) => {
    const spec = specs[name];
    if (!spec) errors.push(`${where} names ${name}, which ${kind} does not take`);
    else if (typeof value !== 'number' || !Number.isFinite(value) || value < spec.min || value > spec.max || (spec.integer && !Number.isInteger(value))) {
      errors.push(`${where} ${name} must be ${spec.integer ? 'a whole number' : 'a number'} from ${spec.min} to ${spec.max}`);
    }
  };
  const params = raw.params && typeof raw.params === 'object' && !Array.isArray(raw.params) ? raw.params as Record<string, unknown> : null;
  if (!params) errors.push('params must be an object');
  else {
    for (const [name, v] of Object.entries(params)) checkValue(name, v, 'params');
    for (const name of Object.keys(specs)) if (!(name in params)) errors.push(`params is missing ${name}`);
  }
  const grid = raw.grid && typeof raw.grid === 'object' && !Array.isArray(raw.grid) ? raw.grid as Record<string, unknown> : null;
  if (!grid) errors.push('grid must be an object');
  else {
    for (const [name, values] of Object.entries(grid)) {
      if (!Array.isArray(values) || values.length < 2) errors.push(`grid ${name} must list at least two values`);
      else {
        values.forEach(v => checkValue(name, v, 'grid'));
        if (new Set(values).size !== values.length || values.some((v, i) => i > 0 && !(v > values[i - 1]))) errors.push(`grid ${name} must list distinct values in rising order`);
      }
    }
  }
  if (errors.length > 0) throw new Error(`Invalid template: ${errors.join('; ')}`);
  const template: Template = { id: id as string, kind, description: (raw.description as string).trim(), params: { ...params } as Params, grid: { ...grid } as Record<string, number[]> };
  const combos = combinations(template);
  if (combos.length > MAX_COMBINATIONS) throw new Error(`Invalid template: its grid has ${combos.length} combinations, more than ${MAX_COMBINATIONS}`);
  const broken = combos.flatMap(combo => constraintErrors(kind, combo));
  if (broken.length > 0) throw new Error(`Invalid template: ${[...new Set(broken)].join('; ')}`);
  return template;
}

// Every combination of the grid's values over the fixed params, in a fixed order: the grid's
// settings in name order, each value in its listed order, the last setting varying fastest.
export function combinations(template: Template): Params[] {
  const names = Object.keys(template.grid).sort();
  let out: Params[] = [{ ...template.params }];
  for (const name of names) out = out.flatMap(combo => template.grid[name].map(value => ({ ...combo, [name]: value })));
  return out;
}

// The grid neighbours of a combination: one step up or down in one gridded setting.
export function neighbours(template: Template, combo: Params): Params[] {
  const out: Params[] = [];
  for (const name of Object.keys(template.grid).sort()) {
    const values = template.grid[name];
    const at = values.indexOf(combo[name]);
    for (const step of [-1, 1]) if (at + step >= 0 && at + step < values.length) out.push({ ...combo, [name]: values[at + step] });
  }
  return out;
}

export interface SignalBar extends RangeBar {
  open: number;
}

export interface Signals {
  // entry[i]: buy at the next bar's open. exit[i]: sell a held position at the next bar's open.
  entry: boolean[];
  exit: boolean[];
  // The ATR at each bar, which sets the stop and target of an entry signalled there.
  atr: Series;
  // The comparisons the entry rule makes at bar i, in words; they give ratios and indicator values, never prices.
  compare(i: number): string[];
}

function highestBefore(bars: readonly SignalBar[], i: number, lookback: number): number | null {
  if (i < lookback) return null;
  let high = -Infinity;
  for (let j = i - lookback; j < i; j++) high = Math.max(high, bars[j].high);
  return high;
}

const above = (value: number, level: number | null) => level !== null && value > level;
const below = (value: number | null, level: number) => value !== null && value < level;

// Three significant figures, or as many more as keep the value on its own side of each threshold.
function figure(value: number, ...thresholds: number[]): string {
  let shown = value;
  for (let digits = 3; digits <= 17; digits++) {
    shown = Number(value.toPrecision(digits));
    if (thresholds.every(threshold => Math.sign(shown - threshold) === Math.sign(value - threshold))) break;
  }
  return String(shown);
}

function against(name: string, value: number, level: number | null, levelName: string): string {
  if (level === null) return `no ${levelName} yet`;
  if (value === level) return `${name} equals ${levelName}`;
  return `${name} is ${figure(Math.abs(value / level - 1) * 100)}% ${value > level ? 'above' : 'below'} ${levelName}`;
}

// The entry rule `signals` applies with these settings, in words for a reader that sees no bars.
export function describeEntry(kind: TemplateKind, p: Params): string {
  const breakout = `the daily close is above the highest high of the ${p.lookback} sessions before it`;
  const dip = `the ${p.rsiPeriod}-day RSI is under ${p.rsiBelow}`;
  if (kind === 'breakout') return `Breakout: ${breakout}${p.trendPeriod > 0 ? `, and above its ${p.trendPeriod}-day exponential average` : ''}`;
  if (kind === 'pullback') return `Pullback: the daily close is above its ${p.trendPeriod}-day exponential average, and ${dip}`;
  if (kind === 'gap-hold') return `Gap that held: the session opened at least ${p.gapAtr} times the prior session's ${p.atrPeriod}-day average true range above the prior close, closed at or above its open, and never traded back to the prior close`;
  return `Regime: the daily close is above its ${p.trendPeriod}-day exponential average; while the stock is trending (${p.adxPeriod}-day ADX from ${p.adxEnter}, until under ${p.adxExit}) ${breakout}, and otherwise ${dip}`;
}

// Each bar's signals, worked out from that bar and the ones before it only.
export function signals(kind: TemplateKind, p: Params, bars: readonly SignalBar[]): Signals {
  const closes = bars.map(bar => bar.close);
  const ranges = atr(bars, p.atrPeriod);
  const entry = new Array<boolean>(bars.length).fill(false);
  const exit = new Array<boolean>(bars.length).fill(false);
  const close = (i: number, level: number | null, levelName: string) => against('the close', bars[i].close, level, levelName);
  const high = (i: number) => close(i, highestBefore(bars, i, p.lookback), `the highest high of the ${p.lookback} sessions before it`);
  const rsiLine = (value: number | null) => `the ${p.rsiPeriod}-day RSI is ${value === null ? 'not known' : figure(value, p.rsiBelow)}; the rule needs under ${p.rsiBelow}`;
  let compare: Signals['compare'];
  if (kind === 'breakout') {
    const trend = p.trendPeriod > 0 ? ema(closes, p.trendPeriod) : null;
    bars.forEach((bar, i) => {
      entry[i] = above(bar.close, highestBefore(bars, i, p.lookback)) && (trend === null || above(bar.close, trend[i]));
    });
    compare = i => [high(i), ...(trend === null ? [] : [close(i, trend[i], `its ${p.trendPeriod}-day exponential average`)])];
  } else if (kind === 'pullback') {
    const trend = ema(closes, p.trendPeriod);
    const strength = rsi(closes, p.rsiPeriod);
    bars.forEach((bar, i) => {
      entry[i] = above(bar.close, trend[i]) && below(strength[i], p.rsiBelow);
      exit[i] = strength[i] !== null && strength[i]! > p.exitRsiAbove;
    });
    compare = i => [close(i, trend[i], `its ${p.trendPeriod}-day exponential average`), rsiLine(strength[i])];
  } else if (kind === 'gap-hold') {
    bars.forEach((bar, i) => {
      if (i === 0) return;
      const prior = bars[i - 1].close;
      const range = ranges[i - 1];
      entry[i] = range !== null && bar.open - prior >= p.gapAtr * range && bar.close >= bar.open && bar.low > prior;
    });
    compare = i => {
      const prior = bars[i - 1].close;
      const range = ranges[i - 1];
      const rise = bars[i].open - prior;
      // The quotient can round to the other side of gapAtr from the product the rule compares.
      const times = range ? (rise >= p.gapAtr * range ? Math.max(rise / range, p.gapAtr) : rise / range) : null;
      return [
        range === 0
          ? `the prior session's ${p.atrPeriod}-day average true range is zero, so ${p.gapAtr} times it is zero; ${against('the open', bars[i].open, prior, 'the prior close')}`
          : `the open less the prior close is ${times === null ? 'not measurable' : figure(times, p.gapAtr)} times the prior session's ${p.atrPeriod}-day average true range; the rule needs at least ${p.gapAtr}`,
        close(i, bars[i].open, 'the open'),
        against('the low', bars[i].low, prior, 'the prior close'),
      ];
    };
  } else {
    const trend = ema(closes, p.trendPeriod);
    const strength = rsi(closes, p.rsiPeriod);
    const { adx } = directional(bars, p.adxPeriod);
    let trending = false;
    const trendingAt: boolean[] = [];
    bars.forEach((bar, i) => {
      const level = adx[i];
      if (level !== null) trending = trending ? level >= p.adxExit : level >= p.adxEnter;
      trendingAt[i] = trending;
      if (level === null || !above(bar.close, trend[i])) return;
      entry[i] = trending ? above(bar.close, highestBefore(bars, i, p.lookback)) : below(strength[i], p.rsiBelow);
    });
    compare = i => [
      close(i, trend[i], `its ${p.trendPeriod}-day exponential average`),
      `the ${p.adxPeriod}-day ADX is ${adx[i] === null ? 'not known' : figure(adx[i]!, p.adxEnter, p.adxExit)}, so the ${trendingAt[i] ? 'trending' : 'non-trending'} branch applies`,
      trendingAt[i] ? high(i) : rsiLine(strength[i]),
    ];
  }
  return { entry, exit, atr: ranges, compare };
}
