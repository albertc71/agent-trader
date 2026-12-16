import { REGULAR_SESSION, tradingHours } from '../market/calendar.ts';
import { localTime } from '../market/indicators.ts';
import { fireTimes, parseCron } from '../schedule/cron.ts';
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

const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function londonClock(at: Date, timeZone = 'Europe/London'): LondonClock {
  const { date, minute } = localTime(at, timeZone);
  return { day: date, weekday: weekdays[new Date(date).getUTCDay()], minutesSinceMidnight: minute };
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

const WEEK_MS = 7 * 86_400_000;
const windows = new Map<string, { week: number; starts: number[] }>();

// Only clock times can be shared by catch-up checks and the dashboard. A plan may be saved between reads.
function windowStarts(timeZone: string, startMinute: number, ms: number, daily = false): number[] {
  const key = `${timeZone} ${startMinute} ${daily}`;
  const week = Math.floor(ms / WEEK_MS) * WEEK_MS;
  const cached = windows.get(key);
  if (cached?.week === week) return cached.starts;
  const cron = parseCron(`${startMinute % 60} ${Math.floor(startMinute / 60)} * * ${daily ? '*' : '1-5'}`);
  const starts = fireTimes(cron, timeZone, week - START_LOOKBACK_MS, week + 2 * WEEK_MS);
  windows.set(key, { week, starts });
  return starts;
}

// When a clock change repeats a window, catch up from its latest start at or before `at`.
function lastWindowStart(at: Date, timeZone: string, startMinute: number): number | null {
  const ms = at.getTime();
  return windowStarts(timeZone, startMinute, ms).findLast(start => start <= ms && start >= ms - START_LOOKBACK_MS) ?? null;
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

const markets = [['UK', 'uk'], ['US', 'us']] as const;

type DecisionAhead = (market: 'uk' | 'us', sessionDay: string, at: Date) => boolean;

export function nextScheduledPlan(
  store: Pick<PlannerStore, 'hasScheduledPlan'>,
  config: PlannerConfig,
  now: Date,
  { decisionAhead, feed, ready, retries = [] }: {
    decisionAhead?: DecisionAhead;
    feed?: (at: Date) => 'window' | 'catch-up' | null;
    ready?: (market: 'uk' | 'us', catchUp: boolean, at: Date) => boolean;
    retries?: number[];
  } = {},
): { market: 'uk' | 'us'; at: string | null } | null {
  function dueAt(at: Date, includeCatchUp: boolean) {
    if (feed) {
      const state = feed(at);
      return state && (includeCatchUp || state === 'window') && (!ready || ready('us', state === 'catch-up', at)) ? 'us' : null;
    }
    return scheduledPlansDue(store, config, at, decisionAhead)
      .find(p => (includeCatchUp || !p.catchUp) && (!ready || ready(p.market, p.catchUp, at)))?.market;
  }
  const due = dueAt(now, true);
  if (due) return { market: due, at: null };

  const { schedule } = config;
  // Readiness can reject every future window, for example a live schedule set after the opening bell.
  for (let week = 0, from = now.getTime(); week < 8; week++, from += WEEK_MS) {
    // A window can straddle a change of saved-plan date or, on the licensed feed, of exchange date.
    const candidates = new Set(windowStarts('Europe/London', 0, from, true));
    for (const retry of retries) candidates.add(retry);
    if (feed) for (const ms of windowStarts('America/New_York', 0, from, true)) candidates.add(ms);
    for (const [market, key] of markets) {
      if (feed && key === 'uk') continue;
      const minute = parseMinutes(key === 'uk' ? schedule.ukTime : schedule.usTime);
      for (const ms of windowStarts(zoneFor(schedule, market), minute, from, !!feed)) candidates.add(ms);
    }
    for (const ms of [...candidates].sort((a, b) => a - b)) {
      if (ms <= from || ms > from + WEEK_MS) continue;
      const at = new Date(ms);
      const market = dueAt(at, retries.includes(ms));
      if (market) return { market, at: at.toISOString() };
    }
  }
  return null;
}

// A scheduled plan needs a trading session on the London date it will be saved under.
// Check for a session, not whether the exchange is open now: a planning window can start before the open.
// A plan missed in its window, because the engine was stopped or paused through it, is still due from the
// window's start until the session has only the margin left. `decisionAhead` lets a cron decision
// schedule hold a catch-up back once no decision is left to use the plan.
export function scheduledPlansDue(
  store: Pick<PlannerStore, 'hasScheduledPlan'>,
  config: PlannerConfig,
  at: Date,
  decisionAhead?: DecisionAhead,
): DueScheduledPlan[] {
  const due: DueScheduledPlan[] = [];
  // Plans are saved and read under the London date, whatever zone the window is set in, so the plan
  // already saved is looked up under that date too. Looked up under the window's own date, a window whose
  // date differs from London's would not find the plan it just saved and would start another.
  const sessionDay = londonDate(at);

  for (const [market, key] of markets) {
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
  decisionAhead?: DecisionAhead,
): PlanEntry | null {
  const upper = market === 'uk' ? 'UK' : 'US';
  if (inPlanningWindow(config.schedule, upper, at)) return { catchUp: false };
  if (londonDate(at) !== sessionDay) return null;
  const started = catchUpStart(upper, zoneFor(config.schedule, upper), parseMinutes(market === 'uk' ? config.schedule.ukTime : config.schedule.usTime), at);
  return started !== null && (!decisionAhead || decisionAhead(market, sessionDay, at)) ? { catchUp: true, windowStart: new Date(started) } : null;
}

export function dueScheduledMarkets(store: PlannerStore, config: PlannerConfig, at: Date, decisionAhead?: DecisionAhead): ('uk' | 'us')[] {
  return scheduledPlansDue(store, config, at, decisionAhead).map(plan => plan.market);
}

export function admitEscalation(store: PlannerStore, maxEscalationsPerDay: number, at: Date, reason: string): EscalationAdmission {
  return store.admitJevEscalation(at, reason, maxEscalationsPerDay);
}
