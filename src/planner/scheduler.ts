import { tradingHours } from '../market/calendar.ts';
import { londonDate } from '../risk/store.ts';
import { zoneFor, zoneWord } from '../schedule/config.ts';
import type { Market } from '../watchlist.ts';
import type { PlannerConfig, ScheduleConfig } from './config.ts';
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

// A market's planning time with the clock it is read on, such as 09:00 New York.
export function planningTime(schedule: ScheduleConfig, market: Market): string {
  return `${market === 'UK' ? schedule.ukTime : schedule.usTime} ${zoneWord(zoneFor(schedule, market))}`;
}

// Whether `at` falls in a market's planning window: from its time for windowMinutes, Monday to Friday on
// the clock the window is read on. Under 'market' each time is read on its exchange's own clock, so a time
// set before the open stays before it all year, including the weeks when New York and London change their
// clocks on different dates.
export function inPlanningWindow(schedule: ScheduleConfig, market: Market, at: Date): boolean {
  const clock = londonClock(at, zoneFor(schedule, market));
  const start = parseMinutes(market === 'UK' ? schedule.ukTime : schedule.usTime);
  return WEEKDAYS.has(clock.weekday) && clock.minutesSinceMidnight >= start && clock.minutesSinceMidnight < start + schedule.windowMinutes;
}

// A scheduled plan needs a trading session on the London date it will be saved under.
// Check for a session, not whether the exchange is open now: a planning window can start before the open.
export function dueScheduledMarkets(store: PlannerStore, config: PlannerConfig, at: Date): ('uk' | 'us')[] {
  const due: ('uk' | 'us')[] = [];
  // Plans are saved and read under the London date, whatever zone the window is set in, so the plan
  // already saved is looked up under that date too. Looked up under the window's own date, a window whose
  // date differs from London's would not find the plan it just saved and would start another.
  const sessionDay = londonDate(at);

  if (inPlanningWindow(config.schedule, 'UK', at)) {
    if (tradingHours('UK', sessionDay) !== null && !store.hasScheduledPlan(sessionDay, 'uk')) due.push('uk');
  }

  if (inPlanningWindow(config.schedule, 'US', at)) {
    // NYSE's calendar is read for the same London date. It serves New York's session on that date, since
    // 09:30 to 16:00 New York falls between 13:30 and 21:00 London.
    if (tradingHours('US', sessionDay) !== null && !store.hasScheduledPlan(sessionDay, 'us')) due.push('us');
  }

  return due;
}

export function admitEscalation(store: PlannerStore, maxEscalationsPerDay: number, at: Date, reason: string): EscalationAdmission {
  return store.admitJevEscalation(at, reason, maxEscalationsPerDay);
}
