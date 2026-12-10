// When the trading loop decides a stock's buy under a cron schedule. A stock is decided once per
// schedule fire, on the finished 5-minute bar that ends at or just before the fire, and never within
// an hour of its last decision, whatever the cron says. Reconciliation, the kill switch, flatten,
// the loss rules, the news screens and every exit run on each 30-second check regardless.
import { DECISION_MIN_GAP_MS, DECISION_WINDOW_MS, decidesAt, zoneFor } from '../schedule/config.ts';
import type { DecisionSchedule } from '../schedule/config.ts';
import { lastFireAtOrBefore, parseCron } from '../schedule/cron.ts';
import type { Cron } from '../schedule/cron.ts';
import type { MarketStore } from '../market/store.ts';
import type { Market } from '../watchlist.ts';

const BAR_MS = 5 * 60_000;

export type DecisionGate =
  // Decide now, on the snapshot priced at barEnd; record fireAt once decided.
  | { decide: true; fireAt: string; barEnd: Date }
  // Not now. waiting names what a due fire still waits for; null when no fire is due.
  | { decide: false; fireAt: string | null; waiting: string | null };

export interface LastDecision { fireAt: string; decidedAt: string }

// The latest fire within the decision window is the one due. One missed for longer, as across a
// restart, is skipped rather than decided late on an old bar.
export function decisionGate(params: {
  schedule: Extract<DecisionSchedule, { mode: 'cron' }>;
  cron: Cron;
  market: Market;
  now: Date;
  last: LastDecision | null;
  barFinished: (barEnd: Date) => boolean;
}): DecisionGate {
  const { schedule, cron, market, now, last, barFinished } = params;
  const fire = lastFireAtOrBefore(cron, zoneFor(schedule, market), now.getTime(), DECISION_WINDOW_MS);
  if (fire === null) return { decide: false, fireAt: null, waiting: null };
  const fireAt = new Date(fire).toISOString();
  if (last && Date.parse(last.fireAt) >= fire) return { decide: false, fireAt, waiting: null };
  // A last decision whose time cannot be read is taken as just now.
  const lastMs = last ? Date.parse(last.decidedAt) : NaN;
  if (last && !(now.getTime() - lastMs >= DECISION_MIN_GAP_MS)) return { decide: false, fireAt, waiting: `decided at ${last.decidedAt}, under an hour ago` };
  if (!decidesAt(market, fire)) return { decide: false, fireAt, waiting: null };
  const barEnd = decisionBarEnd(fire);
  if (!barFinished(barEnd)) return { decide: false, fireAt, waiting: `the 5-minute bar ending ${barEnd.toISOString()} is not read finished yet` };
  return { decide: true, fireAt, barEnd };
}

// The end of the 5-minute bar a fire's decision is made on: the bar the fire falls on.
export function decisionBarEnd(fire: number): Date {
  return new Date(Math.floor(fire / BAR_MS) * BAR_MS);
}

// Whether the store holds the bar ending at barEnd in its finished version: asked for after it ended.
export function closedBarRead(store: MarketStore, instrumentId: number, barEnd: Date, asOf: Date): boolean {
  const [bar] = store.candles(instrumentId, 'FiveMinutes', asOf.toISOString(), 1, barEnd.toISOString());
  return bar !== undefined && Date.parse(bar.fromDate) === barEnd.getTime() - BAR_MS && Date.parse(bar.askedAt) >= barEnd.getTime();
}

export const scheduleCron = (schedule: DecisionSchedule): Cron | null => schedule.mode === 'cron' ? parseCron(schedule.cron) : null;
