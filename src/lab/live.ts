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
import { describeEntry, signals } from './templates.ts';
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
// A strategy above the lowest stage keeps trading Demo.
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

export function readLiveStrategies(paths: { registry: string; ladder: string }, publicKeyPem: () => string, environment: 'demo' | 'real', at?: Date): LiveStrategies {
  // A normal installation has neither file and no lab key: nothing is approved, and nothing is reported.
  if (!existsSync(paths.registry) && !existsSync(paths.ladder)) return { strategies: [], problem: null };
  try {
    const key = publicKeyPem();
    const registry = loadRegistry(paths.registry, key);
    const { events, stages } = loadLadder(paths.ladder, key);
    // A dated approval or promotion cannot become active before it actually happens.
    if (at && (registry.some(entry => !(Date.parse(entry.approvedAt) <= at.getTime())) || events.some(event => !(Date.parse(event.at) <= at.getTime())))) {
      throw new Error('The registry or ladder has a future or invalid timestamp');
    }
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

// The comparisons the strategy's entry rule made at the close of the stock's last finished session when
// it holds there, else null. That session is the bar
// the backtest decides on before buying at the next open. `bars` are the stock's daily bars oldest
// first. A bar counts only when it is dated before today and the request that read it was sent after it
// ended (a forming version of a past day is not a close), and the signal is worked out on the newest
// unbroken run of exchange sessions ending at the session just before today, so a missing day is never
// bridged. That run must be at least twice the longest period the strategy takes, a warm-up floor that
// does not make its averages equal the backtest's, whose values depend on where its history starts. A shorter
// run, or a last bar that is not the prior session, gives no signal.
export function finishedStrategyBars(market: Market, bars: readonly FinishedBar[], today: string): FinishedBar[] {
  const finished = bars.filter(bar => bar.date < today && tradingHours(market, bar.date) !== null
    && Date.parse(bar.askedAt) >= Date.parse(bar.fromDate) + DAY_MS);
  const prior = priorSession(market, today);
  if (prior === null || finished.length === 0 || finished[finished.length - 1].date !== prior) return [];
  let start = finished.length - 1;
  while (start > 0 && priorSession(market, finished[start].date) === finished[start - 1].date) start--;
  return finished.slice(start);
}

export function strategySignal(entry: ApprovedEntry, market: Market, bars: readonly FinishedBar[], today: string) {
  const run = finishedStrategyBars(market, bars, today);
  const kind = (entry.template as { kind: TemplateKind }).kind;
  const periods = Object.entries(entry.chosen).filter(([name]) => /(Period|lookback)$/.test(name)).map(([, value]) => value);
  if (run.length < 2 * Math.max(1, ...periods)) return null;
  const sig = signals(kind, entry.chosen, run);
  const last = run.length - 1;
  return { entry: sig.entry[last] ? sig.compare(last) : null, exit: sig.exit[last] === true, atr: sig.atr[last] ?? null, bars: run };
}

export function entrySignalNow(entry: ApprovedEntry, market: Market, bars: readonly FinishedBar[], today: string): string[] | null {
  const signal = strategySignal(entry, market, bars, today);
  return signal?.atr != null ? signal.entry : null;
}

export function strategyExitDue(entry: ApprovedEntry, market: Market, bars: readonly FinishedBar[], opened: string, day: string) {
  if (opened >= day) return null;
  const signal = strategySignal(entry, market, bars, day);
  if (signal?.exit && signal.bars.at(-1)!.date >= opened) return 'signal';
  const max = entry.chosen.maxHoldBars;
  // The entry session counts; today's incomplete session does not.
  const first = tradingHours(market, opened) === null ? 0 : 1;
  const yesterday = new Date(Date.parse(`${day}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);
  return Number.isSafeInteger(max) && max > 0 && first + sessionsAfter(market, opened, yesterday, max) >= max ? 'time' : null;
}

// The signed rule as the Jev screen reads it.
export function signedEntryText(entry: ApprovedEntry): string {
  return describeEntry((entry.template as { kind: TemplateKind }).kind, entry.chosen);
}

// One buy order this strategy's signal placed for one stock, as the order journal has it.
export interface StrategyBuy {
  orderedAt: string;
  // False only when the journal shows no order can have filled.
  mayHaveFilled: boolean;
  // Null while the journal has no position for the order.
  positionId: number | null;
  // The latest recorded close of the position and the net result of all its closes; null while none
  // is recorded or a result is unknown.
  closedAt: string | null;
  pnlCents: number | null;
  updatedAt: string;
}

// Sessions on the exchange after `from` up to and including `to`, counted no further than `enough`.
function sessionsAfter(market: Market, from: string, to: string, enough: number): number {
  let count = 0;
  for (let time = Date.parse(`${from}T00:00:00Z`) + DAY_MS; time <= Date.parse(`${to}T00:00:00Z`) && count < enough; time += DAY_MS) {
    if (tradingHours(market, new Date(time).toISOString().slice(0, 10)) !== null) count++;
  }
  return count;
}

// Why the strategy takes no entry in a stock today although its rule holds, or null when it may. The
// signal is the last finished session's, so it is today's: one order that may have filled today uses
// it up. The loss cooldown is the backtest's (src/lab/backtest.ts): after cooldownLosses losing
// trades in a row, no entry until more than cooldownBars sessions have passed since the close. A buy
// whose result the journal does not have yet counts as a loss, since it may be one; the loop asks no
// buy of a stock it holds, so such a position is not one still running.
export function entryHold(entry: ApprovedEntry, market: Market, buys: readonly StrategyBuy[], today: string): 'bought' | 'cooldown' | null {
  if (buys.some(buy => buy.mayHaveFilled && buy.orderedAt.slice(0, 10) === today)) return 'bought';
  const { cooldownLosses, cooldownBars } = entry.chosen;
  if (!(cooldownLosses > 0)) return null;
  const closed = buys.filter(buy => buy.mayHaveFilled && buy.positionId !== null)
    .map(buy => ({ on: (buy.closedAt ?? buy.updatedAt).slice(0, 10), lost: buy.pnlCents === null || buy.pnlCents < 0 }))
    .sort((a, b) => a.on.localeCompare(b.on));
  let losses = 0;
  let blockedSince: string | null = null;
  for (const trade of closed) {
    losses = trade.lost ? losses + 1 : 0;
    if (losses >= cooldownLosses) {
      blockedSince = trade.on;
      losses = 0;
    }
  }
  if (blockedSince === null) return null;
  return sessionsAfter(market, blockedSince, today, cooldownBars + 1) > cooldownBars ? null : 'cooldown';
}
