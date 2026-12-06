import type { JevScreener, NewsScreenInput, NewsScreenResult } from './client.ts';

// Confusion counts and threshold-sweep calibration over recorded real watchlist items.

export const DEFAULT_SWEEP_THRESHOLDS = [0.5, 0.6, 0.7, 0.8, 0.9] as const;

export interface ConfusionCounts {
  tp: number;
  fp: number;
  tn: number;
  fn: number;
  total: number;
  precision: number | null;
  recall: number | null;
  accuracy: number;
}

export interface CalibrationItem {
  id: string;
  item: NewsScreenInput['item'];
  expected: {
    ticker: string;
    material: boolean;
    contradicts: boolean;
    promo: boolean;
    escalate: boolean;
  };
}

export interface CalibrationThresholds {
  material: number;
  contradicts: number;
  promo: number;
  escalate: number;
}

export interface ThresholdSweepEntry {
  threshold: number;
  confusion: ConfusionCounts;
}

export interface CalibrationItemResult {
  id: string;
  expected: CalibrationItem['expected'];
  screen: NewsScreenResult;
}

export interface CalibrationReport {
  model: string;
  itemsEvaluated: number;
  totalInputTokens: number;
  totalCostMicros: number;
  thresholds: CalibrationThresholds;
  ticker: {
    agreedCount: number;
    exactMatchCount: number;
    total: number;
    accuracy: number;
  };
  confusion: {
    material: ConfusionCounts;
    contradicts: ConfusionCounts;
    promo: ConfusionCounts;
    escalate: ConfusionCounts;
  };
  sweep: {
    material: ThresholdSweepEntry[];
    contradicts: ThresholdSweepEntry[];
    promo: ThresholdSweepEntry[];
    escalate: ThresholdSweepEntry[];
  };
  results: CalibrationItemResult[];
}

export function computeConfusion(predicted: readonly boolean[], expected: readonly boolean[]): ConfusionCounts {
  if (predicted.length !== expected.length) {
    throw new RangeError('Predicted and expected arrays must have equal length');
  }
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  for (let i = 0; i < predicted.length; i++) {
    const p = predicted[i];
    const e = expected[i];
    if (p && e) tp++;
    else if (p && !e) fp++;
    else if (!p && !e) tn++;
    else fn++;
  }
  const total = predicted.length;
  return {
    tp,
    fp,
    tn,
    fn,
    total,
    precision: tp + fp > 0 ? tp / (tp + fp) : null,
    recall: tp + fn > 0 ? tp / (tp + fn) : null,
    accuracy: total > 0 ? (tp + tn) / total : 0,
  };
}

function sweepQuestion(
  items: readonly CalibrationItemResult[],
  scoreOf: (screen: NewsScreenResult) => number,
  expectedOf: (expected: CalibrationItem['expected']) => boolean,
  candidates: readonly number[],
): ThresholdSweepEntry[] {
  const expected = items.map(entry => expectedOf(entry.expected));
  return candidates.map(threshold => ({
    threshold,
    confusion: computeConfusion(
      items.map(entry => scoreOf(entry.screen) >= threshold),
      expected,
    ),
  }));
}

export function summarizeCalibration(
  items: readonly CalibrationItemResult[],
  thresholds: CalibrationThresholds,
  candidates: readonly number[] = DEFAULT_SWEEP_THRESHOLDS,
): CalibrationReport {
  let totalInputTokens = 0;
  let totalCostMicros = 0;
  let agreedCount = 0;
  let exactMatchCount = 0;
  let model = 'jev-latest';

  for (const entry of items) {
    model = entry.screen.model;
    totalInputTokens += entry.screen.inputTokens ?? 0;
    totalCostMicros += entry.screen.costMicros;
    if (entry.screen.tickerAgreed) agreedCount++;
    if (entry.screen.ticker === entry.expected.ticker) exactMatchCount++;
  }

  return {
    model,
    itemsEvaluated: items.length,
    totalInputTokens,
    totalCostMicros,
    thresholds,
    ticker: {
      agreedCount,
      exactMatchCount,
      total: items.length,
      accuracy: items.length > 0 ? exactMatchCount / items.length : 0,
    },
    confusion: {
      material: computeConfusion(
        items.map(i => i.screen.material >= thresholds.material),
        items.map(i => i.expected.material),
      ),
      contradicts: computeConfusion(
        items.map(i => i.screen.contradicts >= thresholds.contradicts),
        items.map(i => i.expected.contradicts),
      ),
      promo: computeConfusion(
        items.map(i => i.screen.promo >= thresholds.promo),
        items.map(i => i.expected.promo),
      ),
      escalate: computeConfusion(
        items.map(i => i.screen.escalate >= thresholds.escalate),
        items.map(i => i.expected.escalate),
      ),
    },
    sweep: {
      material: sweepQuestion(items, s => s.material, e => e.material, candidates),
      contradicts: sweepQuestion(items, s => s.contradicts, e => e.contradicts, candidates),
      promo: sweepQuestion(items, s => s.promo, e => e.promo, candidates),
      escalate: sweepQuestion(items, s => s.escalate, e => e.escalate, candidates),
    },
    results: [...items],
  };
}

export async function runCalibration(params: {
  screener: Pick<JevScreener, 'screenNewsItem'>;
  items: readonly CalibrationItem[];
  watchlist: readonly string[];
  theses: Record<string, string>;
  thresholds: CalibrationThresholds;
  candidates?: readonly number[];
}): Promise<CalibrationReport> {
  const results: CalibrationItemResult[] = [];
  for (const entry of params.items) {
    const screen = await params.screener.screenNewsItem({
      item: entry.item,
      watchlist: params.watchlist,
      theses: params.theses,
    });
    results.push({ id: entry.id, expected: entry.expected, screen });
  }
  return summarizeCalibration(results, params.thresholds, params.candidates);
}
