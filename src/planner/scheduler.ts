import { REGULAR_SESSION, tradingHours } from '../market/calendar.ts';
import { localTime } from '../market/indicators.ts';
import { lastFireAtOrBefore, parseCron } from '../schedule/cron.ts';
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

// A missed plan is caught up only while more than this much of its session is left.
export const CATCH_UP_MARGIN_MINUTES = 30;

// A day has at most 25 hours on the schedule's clock; a window start of the London date being read lies
// within that long before `at`.
const START_LOOKBACK_MS = 26 * 3_600_000;

// The start, in ms, of the latest weekday planning window at or before `at` on the schedule's own clock,
// or null. Read minute by minute, so a clock change in between is counted.
function lastWindowStart(at: Date, timeZone: string, startMinute: number): number | null {
  const cron = parseCron(`${startMinute % 60} ${Math.floor(startMinute / 60)} * * 1-5`);
  return lastFireAtOrBefore(cron, timeZone, at.getTime(), START_LOOKBACK_MS);
}

// The window start a missed plan is caught up from: the latest weekday window start at or before `at`, when
// its London date is `at`'s and the market's session on that date has more than the margin left (the
// session's close is read in the exchange's own zone). Null when no catch-up span covers `at`.
export function catchUpStart(market: 'UK' | 'US', timeZone: string, startMinute: number, at: Date): number | null {
  const started = lastWindowStart(at, timeZone, startMinute);
  if (started === null) return null;
  const sessionDay = londonDate(at);
  if (londonDate(new Date(started)) !== sessionDay) return null;
  const hours = tradingHours(market, sessionDay);
  if (hours === null) return null;
  const local = localTime(at, REGULAR_SESSION[market].zone);
  // Before the exchange's date reaches the session day the session has not begun: a window set far ahead
  // of the open.
  if (local.date !== sessionDay) return local.date < sessionDay ? started : null;
  return local.minute < hours.close - CATCH_UP_MARGIN_MINUTES ? started : null;
}

export interface DueScheduledPlan {
  market: 'uk' | 'us';
  // When the planning window this plan belongs to started, and whether `at` is already past the window.
  windowStart: Date;
  catchUp: boolean;
}

// A scheduled plan needs a trading session on the London date it will be saved under.
// Check for a session, not whether the exchange is open now: a planning window can start before the open.
// A plan missed in its window, because the engine was stopped or paused through it, is still due from the
// window's start until the session has only the margin left. `decisionAhead` lets a cron decision
// schedule hold a catch-up back once no decision is left to use the plan.
export function scheduledPlansDue(
  store: PlannerStore,
  config: PlannerConfig,
  at: Date,
  decisionAhead?: (market: 'uk' | 'us', sessionDay: string, at: Date) => boolean,
): DueScheduledPlan[] {
  const due: DueScheduledPlan[] = [];
  // Plans are saved and read under the London date, whatever zone the window is set in, so the plan
  // already saved is looked up under that date too. Looked up under the window's own date, a window whose
  // date differs from London's would not find the plan it just saved and would start another.
  const sessionDay = londonDate(at);

  for (const [market, key] of [['UK', 'uk'], ['US', 'us']] as const) {
    // NYSE's calendar is read for the same London date. It serves New York's session on that date, since
    // 09:30 to 16:00 New York falls between 13:30 and 21:00 London.
    if (tradingHours(market, sessionDay) === null || store.hasScheduledPlan(sessionDay, key)) continue;
    const zone = zoneFor(config.schedule, market);
    const start = parseMinutes(market === 'UK' ? config.schedule.ukTime : config.schedule.usTime);
    if (inPlanningWindow(config.schedule, market, at)) {
      const clock = londonClock(at, zone);
      due.push({ market: key, windowStart: new Date(at.getTime() - (clock.minutesSinceMidnight - start) * 60_000), catchUp: false });
      continue;
    }
    const started = catchUpStart(market, zone, start, at);
    if (started !== null && (!decisionAhead || decisionAhead(key, sessionDay, at))) {
      due.push({ market: key, windowStart: new Date(started), catchUp: true });
    }
  }
  return due;
}

// Where a plan admitted for `sessionDay` stands at `at`, the moment the planner starts: inside its window,
// in the catch-up span of that London date (with the window start it missed), or neither. Read after the
// snapshots took time, so a plan admitted in the window's last seconds is classified by the clock it
// actually starts on, and one started across London midnight keeps its admitted date.
export type PlanEntry = { catchUp: false } | { catchUp: true; windowStart: Date };
export function planEntry(
  config: PlannerConfig,
  market: 'uk' | 'us',
  sessionDay: string,
  at: Date,
  decisionAhead?: (market: 'uk' | 'us', sessionDay: string, at: Date) => boolean,
): PlanEntry | null {
  const upper = market === 'uk' ? 'UK' : 'US';
  if (inPlanningWindow(config.schedule, upper, at)) return { catchUp: false };
  if (londonDate(at) !== sessionDay) return null;
  const started = catchUpStart(upper, zoneFor(config.schedule, upper), parseMinutes(market === 'uk' ? config.schedule.ukTime : config.schedule.usTime), at);
  return started !== null && (!decisionAhead || decisionAhead(market, sessionDay, at)) ? { catchUp: true, windowStart: new Date(started) } : null;
}

export function dueScheduledMarkets(store: PlannerStore, config: PlannerConfig, at: Date, decisionAhead?: (market: 'uk' | 'us', sessionDay: string, at: Date) => boolean): ('uk' | 'us')[] {
  return scheduledPlansDue(store, config, at, decisionAhead).map(plan => plan.market);
}

export function admitEscalation(store: PlannerStore, maxEscalationsPerDay: number, at: Date, reason: string): EscalationAdmission {
  return store.admitJevEscalation(at, reason, maxEscalationsPerDay);
}
