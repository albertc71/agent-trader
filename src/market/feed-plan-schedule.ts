import { tradingHours } from './calendar.ts';
import { localTime } from './indicators.ts';
import type { PlannerStore } from '../planner/store.ts';
import { londonDate } from '../risk/store.ts';
import { catchUpStart, londonClock } from '../planner/scheduler.ts';
import { zoneFor } from '../schedule/config.ts';
import type { PlannerConfig } from '../planner/config.ts';

// 'window' inside the planning window, 'catch-up' past it while the session has more than 30 minutes left
// and the window's start was on today's London date, null otherwise. A catch-up is held back when the
// caller says no decision is left to use the plan.
export function feedPlanningState(config: PlannerConfig, now: Date, decisionAhead?: () => boolean): 'window' | 'catch-up' | null {
  const local = localTime(now, 'America/New_York');
  const session = tradingHours('US', local.date);
  const clock = londonClock(now, zoneFor(config.schedule, 'US'));
  const [hour, minute] = config.schedule.usTime.split(':').map(Number);
  const scheduled = hour * 60 + minute;
  const inWindow = clock.minutesSinceMidnight >= scheduled && clock.minutesSinceMidnight < scheduled + config.schedule.windowMinutes;
  // Inside the window the original rule alone decides, so a window the New York calendar holds closed
  // is never read as a missed one.
  if (inWindow) return session ? 'window' : null;
  if (catchUpStart('US', zoneFor(config.schedule, 'US'), scheduled, now) !== null && (!decisionAhead || decisionAhead())) return 'catch-up';
  return null;
}

export function feedPlanningDue(config: PlannerConfig, now: Date, decisionAhead?: () => boolean): boolean {
  return feedPlanningState(config, now, decisionAhead) !== null;
}

export function scheduledFeedState(
  config: PlannerConfig, now: Date, store: PlannerStore, generation: string | null | undefined,
  symbols: readonly string[], decisionAhead?: () => boolean,
) {
  if (generation && store.latestFeedPlanEntry(londonDate(now), generation, symbols, now.toISOString(), 'scheduled')) return null;
  return feedPlanningState(config, now, decisionAhead);
}
