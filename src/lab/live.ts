// What the trading loop reads from the signed registry and the promotion ladder: which approved
// strategies may trade the account this engine was started with, and whether one of them signals an
// entry for a stock now. Reading fails closed: a registry or ladder that cannot be read, or whose
// signature or chain does not hold, lets no strategy trade, and the loop's own plan path is unaffected.

import { tradingHours } from '../market/calendar.ts';
import type { Market } from '../watchlist.ts';
import { loadLadder, STAGES } from './ladder.ts';
import type { Stage } from './ladder.ts';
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

export function strategiesFor(environment: 'demo' | 'real', registry: readonly ApprovedEntry[], stages: ReadonlyMap<string, { stage: Stage }>): LiveStrategy[] {
  const lowest = STAGES.indexOf(TRADES_FROM[environment]);
  return registry.flatMap(entry => {
    const stage = stages.get(entry.strategyId)?.stage ?? 'none';
    return STAGES.indexOf(stage) >= lowest ? [{ entry, stage }] : [];
  });
}

export function readLiveStrategies(paths: { registry: string; ladder: string }, publicKeyPem: () => string, environment: 'demo' | 'real'): LiveStrategies {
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
}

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
// first; a bar dated today is the session in progress and is left out. A last finished bar that is not
// the exchange's session just before today means a bar is missing, and gives no signal.
export function entrySignalNow(entry: ApprovedEntry, market: Market, bars: readonly FinishedBar[], today: string): boolean {
  const finished = bars.filter(bar => bar.date < today && tradingHours(market, bar.date) !== null);
  if (finished.length === 0 || finished[finished.length - 1].date !== priorSession(market, today)) return false;
  const kind = (entry.template as { kind: TemplateKind }).kind;
  const sig = signals(kind, entry.chosen, finished);
  return sig.entry[finished.length - 1] === true && sig.atr[finished.length - 1] !== null;
}
