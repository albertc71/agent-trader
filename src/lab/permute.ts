// Bar permutation (Masters, Permutation and Randomization Tests for Trading System Development,
// 2020): a stock's bars rebuilt in a random order of their own moves. Each bar is split into its gap
// from the prior close and its high, low and close relative to its open, in logs; the gaps and the
// bar shapes are shuffled separately and the bars rebuilt from the first. The path starts and ends at
// the same prices with the same distribution of moves, and any pattern in their order is gone.

import { createHash } from 'node:crypto';
import type { DailyBar } from './data.ts';

// A seeded generator (mulberry32), so a permutation test gives the same answer every run.
export function generator(seed: string): () => number {
  let state = createHash('sha256').update(seed).digest().readUInt32LE(0);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled(length: number, random: () => number): number[] {
  const order = Array.from({ length }, (_, i) => i);
  for (let i = length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

// The bars up to index `end`, with every bar after index `keep` permuted; bars up to `keep` stay as
// they were. Dates and volumes stay in place.
export function permuteBars(bars: readonly DailyBar[], keep: number, end: number, random: () => number): DailyBar[] {
  const out = bars.slice(0, end + 1).map(bar => ({ ...bar }));
  const from = Math.max(keep, 0) + 1;
  const count = end - from + 1;
  if (count < 2) return out;
  const gaps: number[] = [], highs: number[] = [], lows: number[] = [], closes: number[] = [];
  for (let i = from; i <= end; i++) {
    const bar = bars[i];
    gaps.push(Math.log(bar.open / bars[i - 1].close));
    highs.push(Math.log(bar.high / bar.open));
    lows.push(Math.log(bar.low / bar.open));
    closes.push(Math.log(bar.close / bar.open));
  }
  const shapeOrder = shuffled(count, random);
  const gapOrder = shuffled(count, random);
  let prior = out[from - 1].close;
  for (let k = 0; k < count; k++) {
    const shape = shapeOrder[k];
    const open = prior * Math.exp(gaps[gapOrder[k]]);
    const bar = out[from + k];
    bar.open = open;
    bar.high = open * Math.exp(highs[shape]);
    bar.low = open * Math.exp(lows[shape]);
    bar.close = open * Math.exp(closes[shape]);
    prior = bar.close;
  }
  return out;
}
