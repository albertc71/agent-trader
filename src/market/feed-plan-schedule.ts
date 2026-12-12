import { tradingHours } from './calendar.ts';
import { localTime } from './indicators.ts';
import { londonClock } from '../planner/scheduler.ts';
import { zoneFor } from '../schedule/config.ts';
import type { PlannerConfig } from '../planner/config.ts';

export function feedPlanningDue(config: PlannerConfig, now: Date): boolean {
  const local = localTime(now, 'America/New_York');
  const session = tradingHours('US', local.date);
  const clock = londonClock(now, zoneFor(config.schedule, 'US'));
  const [hour, minute] = config.schedule.usTime.split(':').map(Number);
  const scheduled = hour * 60 + minute;
  const inWindow = clock.minutesSinceMidnight >= scheduled && clock.minutesSinceMidnight < scheduled + config.schedule.windowMinutes;
  return !!session && inWindow;
}
