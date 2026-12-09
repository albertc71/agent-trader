import { tradingHours } from '../market/calendar.ts';
import { londonDate } from '../risk/store.ts';
import type { PlannerConfig } from './config.ts';
import type { EscalationAdmission, PlannerStore } from './store.ts';

export interface LondonClock {
  day: string;
  weekday: string;
  minutesSinceMidnight: number;
}

export function londonClock(at: Date, timeZone = 'Europe/London'): LondonClock {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(at);
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '';
  const hour = Number(get('hour')) % 24;
  const minute = Number(get('minute'));
  return {
    day: `${get('year')}-${get('month')}-${get('day')}`,
    weekday: get('weekday'),
    minutesSinceMidnight: hour * 60 + minute,
  };
}

function parseMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

const WEEKDAYS = new Set(['Mon', 'Tue', 'Wed', 'Thu', 'Fri']);

// Returns which markets ('uk' at 07:30 London, 'us' at 14:00 London) are inside their scheduled
// window on a weekday and do not yet have a scheduled plan for today's London date. The US plan is not
// due on a day the New York Stock Exchange does not open: its session reads closed all day, so the plan
// could buy nothing and would only spend the planner's AI allowance. A caller that starts a due plan
// saves it under londonDate(at), the session date this check admitted.
export function dueScheduledMarkets(store: PlannerStore, config: PlannerConfig, at: Date): ('uk' | 'us')[] {
  const clock = londonClock(at, config.schedule.timeZone);
  if (!WEEKDAYS.has(clock.weekday)) return [];
  const window = config.schedule.windowMinutes;
  const due: ('uk' | 'us')[] = [];
  // Plans are saved and read under the London date, whatever zone the window is set in, so the plan
  // already saved is looked up under that date too. Looked up under the window's own date, a window whose
  // date differs from London's would not find the plan it just saved and would start another.
  const sessionDay = londonDate(at);

  const ukStart = parseMinutes(config.schedule.ukTime);
  if (clock.minutesSinceMidnight >= ukStart && clock.minutesSinceMidnight < ukStart + window) {
    if (!store.hasScheduledPlan(sessionDay, 'uk')) due.push('uk');
  }

  const usStart = parseMinutes(config.schedule.usTime);
  if (clock.minutesSinceMidnight >= usStart && clock.minutesSinceMidnight < usStart + window) {
    // NYSE's calendar is read for the same London date. It serves New York's session on that date, since
    // 09:30 to 16:00 New York falls between 13:30 and 21:00 London.
    if (tradingHours('US', sessionDay) !== null && !store.hasScheduledPlan(sessionDay, 'us')) due.push('us');
  }

  return due;
}

export function admitEscalation(store: PlannerStore, maxEscalationsPerDay: number, at: Date, reason: string): EscalationAdmission {
  return store.admitJevEscalation(at, reason, maxEscalationsPerDay);
}
