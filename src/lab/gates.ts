// The validation a strategy must pass before an operator may approve it: the seven gates of the
// paper's Table IV, the parameter plateau, and the in-sample and walk-forward bar permutation tests.
// Every figure is worked out at the stressed cost (2x by default) and every check must pass.
//
// The search: the template's grid is run over the first 70% of the dates (in-sample) and the
// combination with the best Sharpe ratio there is the strategy. The last 30% is held out and read
// only by the unseen-data gate. Walk-forward re-chooses the best combination on a trailing training
// window every step and trades it for the next step; it reads each combination's own continuous
// return stream, so a step inherits the positions that combination already held.

import type { MarketCosts, VenueCostModel } from '../broker/adapter.ts';
import type { Security } from './data.ts';
import { backtest, costLegs } from './backtest.ts';
import type { CostLegs, PortfolioResult } from './backtest.ts';
import { generator, permuteBars } from './permute.ts';
import { annualSharpe, dailySharpe, deflatedSharpe, minBacktestYears, sampleVariance, tStatistic, TRADING_DAYS } from './stats.ts';
import { combinations, neighbours, signals } from './templates.ts';
import type { Params, Signals, Template } from './templates.ts';

export const GATE_RULES = Object.freeze({
  minTrades: 100,
  holdoutShare: 0.3,
  minHoldoutSharpe: 0.5,
  walkForwardWindows: 6,
  minProfitableWindows: 5,
  minT: 3.0,
  minDeflatedSharpe: 0.95,
  plateauShare: 0.5,
  minInSamplePermutations: 1000,
  inSampleP: 0.01,
  minWalkForwardPermutations: 200,
  // The article's walk-forward permutation bar: p under 5% over one year out of sample, under 1% over
  // two years or more.
  walkForwardP: (outOfSampleYears: number) => (outOfSampleYears >= 2 ? 0.01 : 0.05),
  lookAheadCuts: 32,
});

export interface ValidationOptions {
  stress: number;
  notionalCents: number;
  assumedCosts: Record<string, Partial<MarketCosts>>;
  seed: string;
  inSamplePermutations: number;
  walkForwardPermutations: number;
  // Sessions in each walk-forward training window, and in each traded step.
  trainBars: number;
  stepBars: number;
}

export const DEFAULT_OPTIONS = Object.freeze({
  stress: 2,
  notionalCents: 5_000,
  inSamplePermutations: GATE_RULES.minInSamplePermutations,
  walkForwardPermutations: GATE_RULES.minWalkForwardPermutations,
  trainBars: 4 * TRADING_DAYS,
  stepBars: 63,
});

export interface Gate {
  id: string;
  name: string;
  value: number | null;
  rule: string;
  pass: boolean;
  detail?: string;
}

export interface Validation {
  chosen: Params;
  combinations: number;
  gates: Gate[];
  pass: boolean;
  failed: string[];
  dates: string[];
  // The chosen combination's daily returns over every date, at the stressed cost.
  returns: number[];
  trades: number;
  // The per-day Sharpe ratio of each combination over every date, for later trials' deflation.
  combinationDailySharpes: (number | null)[];
  inSampleEnd: string;
  info: { sharpeUnstressed: number | null; sharpe: number | null; minBacktestYears: number | null; walkForwardSharpe: number | null };
}

export interface PriorTrials {
  // Trials the journal counted before this one.
  count: number;
  // Their combinations' per-day Sharpe ratios.
  dailySharpes: number[];
}

const sharpeOr = (values: readonly number[]) => annualSharpe(values) ?? -Infinity;
const growth = (values: readonly number[]) => values.reduce((sum, value) => sum + Math.log1p(value), 0);

function slice(result: PortfolioResult, from: string, to: string): number[] {
  return result.returns.filter((_, i) => result.dates[i] >= from && result.dates[i] <= to);
}

function cacheFor(securities: readonly Security[], template: Template, combo: Params): Map<string, Signals> {
  return new Map(securities.map(security => [security.symbol, signals(template.kind, combo, security.bars)]));
}

function legsBuilder(costs: VenueCostModel, options: ValidationOptions, stress: number) {
  const memo = new Map<string, CostLegs>();
  return (market: string) => {
    if (!memo.has(market)) memo.set(market, costLegs(costs, market, options.notionalCents, stress, options.assumedCosts[market] ?? {}));
    return memo.get(market)!;
  };
}

// The walk-forward out-of-sample returns: on each step the combination whose full-run returns had
// the best Sharpe ratio over the trailing window trades the step.
export function walkForward(dates: readonly string[], streams: readonly number[][], trainBars: number, stepBars: number): number[] {
  const out: number[] = [];
  for (let start = trainBars; start < dates.length; start += stepBars) {
    let best = 0;
    let bestSharpe = -Infinity;
    streams.forEach((stream, g) => {
      const sharpe = sharpeOr(stream.slice(start - trainBars, start));
      if (sharpe > bestSharpe) { best = g; bestSharpe = sharpe; }
    });
    out.push(...streams[best].slice(start, Math.min(start + stepBars, dates.length)));
  }
  return out;
}

// Every combination run over the same dates, as return streams aligned to `dates`.
function streamsFor(securities: readonly Security[], template: Template, combos: readonly Params[], from: string, to: string, legsFor: (market: string) => CostLegs): { dates: string[]; streams: number[][]; runs: PortfolioResult[] } {
  const runs = combos.map(combo => backtest(securities, { kind: template.kind, params: combo, from, to, legsFor }, cacheFor(securities, template, combo)));
  const dates = runs[0]?.dates ?? [];
  const streams = runs.map(run => {
    const at = new Map(run.dates.map((date, i) => [date, run.returns[i]]));
    return dates.map(date => at.get(date) ?? 0);
  });
  return { dates, streams, runs };
}

// Each entry and exit signal of the combination, worked out again from the bars up to its own bar
// only, at evenly spaced cuts of every stock: a difference means a signal read a later bar.
export function lookAheadFailures(securities: readonly Security[], template: Template, combo: Params, cuts = GATE_RULES.lookAheadCuts): string[] {
  const failures: string[] = [];
  for (const security of securities) {
    const full = signals(template.kind, combo, security.bars);
    const n = security.bars.length;
    const points = new Set<number>();
    for (let k = 1; k <= cuts; k++) points.add(Math.min(n - 1, Math.floor((k * n) / cuts) - 1));
    for (const cut of points) {
      if (cut < 0) continue;
      const part = signals(template.kind, combo, security.bars.slice(0, cut + 1));
      if (part.entry[cut] !== full.entry[cut] || part.exit[cut] !== full.exit[cut] || part.atr[cut] !== full.atr[cut]) {
        failures.push(`${security.symbol} ${security.bars[cut].date}`);
      }
    }
  }
  return failures;
}

export function validate(securities: readonly Security[], template: Template, costs: VenueCostModel, options: ValidationOptions, prior: PriorTrials): Validation {
  const combos = combinations(template);
  const legs = legsBuilder(costs, options, options.stress);
  const allDates = [...new Set(securities.flatMap(security => security.bars.map(bar => bar.date)))].sort();
  if (allDates.length < 2) throw new Error('The dataset has fewer than two dates');
  const first = allDates[0], lastDate = allDates[allDates.length - 1];
  const holdoutStart = Math.floor(allDates.length * (1 - GATE_RULES.holdoutShare));
  const inSampleEnd = allDates[holdoutStart - 1];

  const inSample = combos.map(combo => backtest(securities, { kind: template.kind, params: combo, from: first, to: inSampleEnd, legsFor: legs }, cacheFor(securities, template, combo)));
  const inSampleSharpes = inSample.map(run => sharpeOr(run.returns));
  let bestIndex = 0;
  inSampleSharpes.forEach((sharpe, g) => { if (sharpe > inSampleSharpes[bestIndex]) bestIndex = g; });
  const chosen = combos[bestIndex];
  const bestInSample = inSampleSharpes[bestIndex];

  const full = streamsFor(securities, template, combos, first, lastDate, legs);
  const chosenRun = full.runs[bestIndex];
  const returns = full.streams[bestIndex];
  const combinationDailySharpes = full.streams.map(stream => dailySharpe(stream));
  const gates: Gate[] = [];

  const lookAhead = lookAheadFailures(securities, template, chosen);
  gates.push({ id: 'no-look-ahead', name: 'No look-ahead', value: lookAhead.length, rule: 'fill at the next open; signals unchanged when later bars are removed', pass: lookAhead.length === 0,
    detail: lookAhead.length > 0 ? `signals changed at ${lookAhead.slice(0, 5).join(', ')}` : undefined });

  gates.push({ id: 'sample-size', name: 'Sample size', value: chosenRun.trades.length, rule: `at least ${GATE_RULES.minTrades} round trips`, pass: chosenRun.trades.length >= GATE_RULES.minTrades });

  const stressedGrowth = growth(returns);
  gates.push({ id: 'costs', name: `Costs x${options.stress}`, value: Math.expm1(stressedGrowth), rule: `still profitable with spread, conversion and commission x${options.stress}`, pass: stressedGrowth > 0 });

  const holdout = slice(chosenRun, allDates[holdoutStart], lastDate);
  const holdoutSharpe = annualSharpe(holdout);
  gates.push({ id: 'unseen-data', name: 'Unseen data', value: holdoutSharpe, rule: `Sharpe at least ${GATE_RULES.minHoldoutSharpe} on the last ${GATE_RULES.holdoutShare * 100}% held out`, pass: holdoutSharpe !== null && holdoutSharpe >= GATE_RULES.minHoldoutSharpe });

  const outOfSample = walkForward(full.dates, full.streams, options.trainBars, options.stepBars);
  const windowSize = Math.floor(outOfSample.length / GATE_RULES.walkForwardWindows);
  const profitable = windowSize > 0
    ? Array.from({ length: GATE_RULES.walkForwardWindows }, (_, k) => outOfSample.slice(k * windowSize, k === GATE_RULES.walkForwardWindows - 1 ? outOfSample.length : (k + 1) * windowSize)).filter(window => growth(window) > 0).length
    : 0;
  gates.push({ id: 'walk-forward', name: 'Walk-forward', value: profitable, rule: `profitable in ${GATE_RULES.minProfitableWindows} of ${GATE_RULES.walkForwardWindows} windows`, pass: windowSize > 0 && profitable >= GATE_RULES.minProfitableWindows,
    detail: windowSize > 0 ? undefined : `only ${outOfSample.length} out-of-sample sessions after a ${options.trainBars}-session training window` });

  const t = tStatistic(returns);
  gates.push({ id: 'significance', name: 'Significance', value: t, rule: `t-statistic above ${GATE_RULES.minT}`, pass: t !== null && t > GATE_RULES.minT });

  const trials = prior.count + combos.length;
  const variance = sampleVariance([...prior.dailySharpes, ...combinationDailySharpes.filter((value): value is number => value !== null)]);
  const dsr = deflatedSharpe(returns, trials, Number.isFinite(variance) ? variance : 0);
  gates.push({ id: 'selection-bias', name: 'Selection bias', value: dsr.value, rule: `deflated Sharpe at least ${GATE_RULES.minDeflatedSharpe} over ${trials} trials`, pass: dsr.value !== null && dsr.value >= GATE_RULES.minDeflatedSharpe });

  const near = neighbours(template, chosen).map(combo => inSampleSharpes[combos.findIndex(c => Object.keys(c).every(key => c[key] === combo[key]))]);
  const plateauFloor = GATE_RULES.plateauShare * bestInSample;
  gates.push({ id: 'plateau', name: 'Parameter plateau', value: near.length > 0 && Number.isFinite(Math.min(...near)) ? Math.min(...near) : null, rule: `every grid neighbour's in-sample Sharpe above 0 and at least ${GATE_RULES.plateauShare * 100}% of the best`,
    pass: bestInSample > 0 && near.length > 0 && near.every(sharpe => sharpe > 0 && sharpe >= plateauFloor), detail: near.length === 0 ? 'the grid gives the chosen settings no neighbours' : undefined });

  // In-sample permutation test: the whole search rerun on permuted in-sample bars.
  let beaten = 0;
  for (let k = 0; k < options.inSamplePermutations; k++) {
    const permuted = securities.filter(security => security.firstDate <= inSampleEnd).map(security => {
      const end = lastIndexThrough(security, inSampleEnd);
      return { ...security, bars: permuteBars(security.bars, 0, end, generator(`${options.seed}:is:${k}:${security.symbol}`)) };
    });
    const best = Math.max(...combos.map(combo => sharpeOr(backtest(permuted, { kind: template.kind, params: combo, from: first, to: inSampleEnd, legsFor: legs }).returns)));
    if (best >= bestInSample) beaten++;
  }
  const inSampleP = (beaten + 1) / (options.inSamplePermutations + 1);
  gates.push({ id: 'in-sample-permutation', name: 'In-sample permutation', value: inSampleP, rule: `p under ${GATE_RULES.inSampleP} over at least ${GATE_RULES.minInSamplePermutations} permutations`,
    pass: options.inSamplePermutations >= GATE_RULES.minInSamplePermutations && inSampleP < GATE_RULES.inSampleP, detail: `${options.inSamplePermutations} permutations` });

  // Walk-forward permutation test: bars after the first training window permuted, walk-forward rerun.
  const realWalkForward = sharpeOr(outOfSample);
  const trainEnd = full.dates[Math.min(options.trainBars, full.dates.length) - 1];
  let wfBeaten = 0;
  for (let k = 0; k < options.walkForwardPermutations; k++) {
    const permuted = securities.map(security => ({ ...security,
      bars: permuteBars(security.bars, lastIndexThrough(security, trainEnd), security.bars.length - 1, generator(`${options.seed}:wf:${k}:${security.symbol}`)) }));
    const runs = streamsFor(permuted, template, combos, first, lastDate, legs);
    if (sharpeOr(walkForward(runs.dates, runs.streams, options.trainBars, options.stepBars)) >= realWalkForward) wfBeaten++;
  }
  const outOfSampleYears = outOfSample.length / TRADING_DAYS;
  const wfP = (wfBeaten + 1) / (options.walkForwardPermutations + 1);
  const wfBar = GATE_RULES.walkForwardP(outOfSampleYears);
  gates.push({ id: 'walk-forward-permutation', name: 'Walk-forward permutation', value: wfP, rule: `p under ${wfBar} over at least ${GATE_RULES.minWalkForwardPermutations} permutations (${outOfSampleYears.toFixed(1)} years out of sample)`,
    pass: outOfSample.length > 0 && options.walkForwardPermutations >= GATE_RULES.minWalkForwardPermutations && wfP < wfBar, detail: `${options.walkForwardPermutations} permutations` });

  const unstressed = streamsFor(securities, template, [chosen], first, lastDate, legsBuilder(costs, options, 1));
  const sharpe = annualSharpe(returns);
  const failed = gates.filter(gate => !gate.pass).map(gate => gate.id);
  return {
    chosen, combinations: combos.length, gates, pass: failed.length === 0, failed, dates: full.dates, returns, trades: chosenRun.trades.length,
    combinationDailySharpes, inSampleEnd,
    info: { sharpeUnstressed: annualSharpe(unstressed.streams[0]), sharpe, minBacktestYears: sharpe !== null ? minBacktestYears(trials, sharpe) : null, walkForwardSharpe: annualSharpe(outOfSample) },
  };
}

// The index of a stock's last bar on or before `date`, -1 when it has none.
function lastIndexThrough(security: Security, date: string): number {
  let index = -1;
  for (let i = 0; i < security.bars.length && security.bars[i].date <= date; i++) index = i;
  return index;
}
