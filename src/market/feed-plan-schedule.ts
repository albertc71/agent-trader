import { tradingHours } from './calendar.ts';
import { localTime } from './indicators.ts';
import { inRegularHours } from './sessions.ts';
import { londonClock } from '../planner/scheduler.ts';
import type { PlannerConfig } from '../planner/config.ts';

export function feedPlanningDue(config: PlannerConfig, now: Date): boolean {
  const local = localTime(now, 'America/New_York');
  const session = tradingHours('US', local.date);
  const clock = londonClock(now, config.schedule.timeZone);
  const [hour, minute] = config.schedule.usTime.split(':').map(Number);
  const scheduled = hour * 60 + minute;
  const inWindow = clock.minutesSinceMidnight >= scheduled && clock.minutesSinceMidnight < scheduled + config.schedule.windowMinutes;
  const firstBars = session && inRegularHours('US', now.toISOString()) && local.minute < session.open + 15 && clock.minutesSinceMidnight >= scheduled;
  return !!session && !!(inWindow || firstBars);
}
