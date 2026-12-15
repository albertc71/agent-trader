// What the trading loop reads from the signed registry and the promotion ladder: which approved
// strategies may trade the account this engine was started with, and whether one of them signals an
// entry for a stock now. Reading fails closed: a registry or ladder that cannot be read, or whose
// signature or chain does not hold, lets no strategy trade, and the loop's own plan path is unaffected.

import { existsSync } from 'node:fs';
import { tradingHours } from '../market/calendar.ts';
import type { Market } from '../watchlist.ts';
import { loadLadder, STAGES } from './ladder.ts';
import type { Stage, StageAt } from './ladder.ts';
import { loadRegistry } from './registry.ts';
import type { ApprovedEntry } from './registry.ts';
import { signals } from './templates.ts';
import type { SignalBar, TemplateKind } from './templates.ts';

export interface LiveStrategy {
  entry: ApprovedEntry;
  stage: Stage;
}

export interface LiveStrategies {
  strategies: LiveStrategy[];
  // Why the registry or ladder could not be read; strategies is empty then.
  problem: string | null;
}

// The lowest stage that trades each account: paper is Demo, pilot is Real at the Real route's own caps.
// A strategy above the lowest stage keeps trading Demo, so its Demo fills go on feeding the ladder.
export const TRADES_FROM: Readonly<Record<'demo' | 'real', Stage>> = Object.freeze({ demo: 'paper', real: 'pilot' });

// A strategy trades when its stage reaches the account's lowest trading stage and every promotion that
// raised it was signed for this entry's trial digest: an id alone is only template name and journal
// sequence, so a promotion naming no trial, or another one, gives this entry no permission.
export function strategiesFor(environment: 'demo' | 'real', registry: readonly ApprovedEntry[], stages: ReadonlyMap<string, Pick<StageAt, 'stage' | 'trial'>>): LiveStrategy[] {
  const lowest = STAGES.indexOf(TRADES_FROM[environment]);
  return registry.flatMap(entry => {
    const at = stages.get(entry.strategyId);
    const stage = at?.stage ?? 'none';
    const bound = at !== undefined && at.trial === entry.journal.sha256;
    return bound && STAGES.indexOf(stage) >= lowest ? [{ entry, stage }] : [];
  });
}

export function readLiveStrategies(paths: { registry: string; ladder: string }, publicKeyPem: () => string, environment: 'demo' | 'real'): LiveStrategies {
  // A normal installation has neither file and no lab key: nothing is approved, and nothing is reported.
  if (!existsSync(paths.registry) && !existsSync(paths.ladder)) return { strategies: [], problem: null };
  try {
    const key = publicKeyPem();
    const registry = loadRegistry(paths.registry, key);
    const { stages } = loadLadder(paths.ladder, key);
    for (const id of stages.keys()) {
      if (!registry.some(entry => entry.strategyId === id)) throw new Error(`${id} is on the ladder but not in the signed registry`);
    }
    return { strategies: strategiesFor(environment, registry, stages), problem: null };
  } catch (error) {
    return { strategies: [], problem: error instanceof Error ? error.message : 'the registry or ladder could not be read' };
  }
}

export interface FinishedBar extends SignalBar {
  date: string;
  // The bar's actual start, which the broker may give at any time of day, not only midnight: the
  // bar ends a day after it, as the market store counts it.
  fromDate: string;
  // When the request that read this bar was sent; the bar is finished only if that was after it ended.
  askedAt: string;
}

const DAY_MS = 86_400_000;

// The session before `today` on the stock's exchange, or null when none opened in the week before.
function priorSession(market: Market, today: string): string | null {
  const day = new Date(`${today}T00:00:00Z`);
  for (let back = 1; back <= 7; back++) {
    const date = new Date(day.getTime() - back * 86_400_000).toISOString().slice(0, 10);
    if (tradingHours(market, date) !== null) return date;
  }
  return null;
}

// True when the strategy's entry rule holds at the close of the stock's last finished session, the bar
// the backtest decides on before buying at the next open. `bars` are the stock's daily bars oldest
// first. A bar counts only when it is dated before today and the request that read it was sent after it
// ended (a forming version of a past day is not a close), and the signal is worked out on the newest
// unbroken run of exchange sessions ending at the session just before today, so a missing day is never
// bridged. That run must be at least twice the longest period the strategy takes, a warm-up floor that
// does not make its averages equal the backtest's, whose values depend on where its history starts. A shorter
// run, or a last bar that is not the prior session, gives no signal.
export function entrySignalNow(entry: ApprovedEntry, market: Market, bars: readonly FinishedBar[], today: string): boolean {
  const finished = bars.filter(bar => bar.date < today && tradingHours(market, bar.date) !== null
    && Date.parse(bar.askedAt) >= Date.parse(bar.fromDate) + DAY_MS);
  const prior = priorSession(market, today);
  if (prior === null || finished.length === 0 || finished[finished.length - 1].date !== prior) return false;
  let start = finished.length - 1;
  while (start > 0 && priorSession(market, finished[start].date) === finished[start - 1].date) start--;
  const run = finished.slice(start);
  const kind = (entry.template as { kind: TemplateKind }).kind;
  const periods = Object.entries(entry.chosen).filter(([name]) => /(Period|lookback)$/.test(name)).map(([, value]) => value);
  if (run.length < 2 * Math.max(1, ...periods)) return false;
  const sig = signals(kind, entry.chosen, run);
  return sig.entry[run.length - 1] === true && sig.atr[run.length - 1] !== null;
}
