// When an engine decides buys, read from its own config/schedule.json. every-check decides on every
// 30-second check while a market is open, as the trading loop always has; cron decides only at the
// times a cron schedule names. Whatever the schedule, the risk engine's brakes still hold every stock
// to one order an hour and a 4-hour wait after a close. Under a cron schedule the decision gate also
// never decides a stock twice within an hour; under every-check the brakes alone hold it. A cron
// schedule is checked before it is saved: one that cannot be read, never fires, or fires twice within
// an hour is refused.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REGULAR_SESSION, tradingHours } from '../market/calendar.ts';
import type { Market } from '../watchlist.ts';
import { CronError, describeCron, fireTimes, isTimeZone, localizer, parseCron } from './cron.ts';
import type { Cron, LocalMinute } from './cron.ts';

export const DEFAULT_SCHEDULE_CONFIG_PATH = fileURLToPath(new URL('../../config/schedule.json', import.meta.url));
export const DEFAULT_REAL_SCHEDULE_CONFIG_PATH = fileURLToPath(new URL('../../config/schedule-real.json', import.meta.url));
export const DEFAULT_SAXO_LIVE_SCHEDULE_CONFIG_PATH = fileURLToPath(new URL('../../config/schedule-saxo-live.json', import.meta.url));

// 'market' reads the cron in each stock's own exchange time: London time for London stocks, New York
// time for US stocks. Any other value is an IANA time zone that applies to every stock.
export const MARKET_TIME = 'market';

export type DecisionSchedule =
  | { mode: 'every-check' }
  | { mode: 'cron'; cron: string; timeZone: string };

// Twice a day: 11:00 and 15:00 on weekdays in each market's own time, so London and New York stocks
// are each decided twice, an hour or more after their open and before their close.
export const DEFAULT_SCHEDULE: DecisionSchedule = Object.freeze({ mode: 'cron', cron: '0 11,15 * * 1-5', timeZone: MARKET_TIME });

export interface Preset { id: string; label: string; schedule: DecisionSchedule }

export const PRESETS: readonly Preset[] = Object.freeze([
  { id: 'twice-daily', label: 'Twice a day (default)', schedule: DEFAULT_SCHEDULE },
  { id: 'once-daily', label: 'Once a day', schedule: { mode: 'cron', cron: '0 15 * * 1-5', timeZone: MARKET_TIME } },
  { id: 'three-daily', label: 'Three times a day', schedule: { mode: 'cron', cron: '0 11,13,15 * * 1-5', timeZone: MARKET_TIME } },
  { id: 'hourly', label: 'Every hour in market hours', schedule: { mode: 'cron', cron: '0 10-15 * * 1-5', timeZone: MARKET_TIME } },
  { id: 'every-check', label: 'Every 30-second check', schedule: { mode: 'every-check' } },
]);

// Under a cron schedule a stock is decided at most once in this span, whatever the cron says; under
// every-check the decision gate is not used and only the churn brakes hold orders.
export const DECISION_MIN_GAP_MS = 60 * 60_000;
// A fire's decision waits up to this long for the 5-minute candle that ends at the fire to be read
// finished; after it, the fire is missed.
export const DECISION_WINDOW_MS = 15 * 60_000;
// More decisions than this in one trading day on one market raise a warning: eToro's UK terms ban
// scalping (clause 23.1(e)) without saying how often is too often.
export const BUSY_DECISIONS_PER_DAY = 4;
const BAR_MINUTES = 5;
const HORIZON_MS = 366 * 86_400_000;
// The most fires a year's scan reads in one time zone. Fires an hour or more apart number at most one
// per hour of the 366-day horizon, so a schedule with one more than that has a gap under an hour among
// them and is refused on it: a cron firing every minute is read to its first refusal, not for a year.
const MOST_FIRES = 366 * 24 + 1;

// The fires the check reads in one zone over the year from `start`.
export const scanFires = (cron: Cron, zone: string, start: number) => fireTimes(cron, zone, start, start + HORIZON_MS, MOST_FIRES);
const MARKETS: readonly Market[] = ['UK', 'US'];

export function parseScheduleConfig(value: unknown): DecisionSchedule {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('The schedule config must be an object');
  const input = value as Record<string, unknown>;
  if (input.mode === 'every-check') {
    for (const key of Object.keys(input)) if (key !== 'mode') throw new TypeError(`Unknown schedule setting ${key}`);
    return { mode: 'every-check' };
  }
  if (input.mode !== 'cron') throw new TypeError('Schedule mode must be every-check or cron');
  for (const key of Object.keys(input)) if (!['mode', 'cron', 'timeZone'].includes(key)) throw new TypeError(`Unknown schedule setting ${key}`);
  if (typeof input.cron !== 'string') throw new TypeError('A cron schedule needs its cron text');
  if (input.timeZone !== MARKET_TIME && !isTimeZone(input.timeZone)) throw new TypeError(`Schedule time zone must be "${MARKET_TIME}" or a time zone such as Europe/London`);
  const schedule = { mode: 'cron' as const, cron: parseCron(input.cron).source, timeZone: input.timeZone as string };
  return schedule;
}

// Reads and checks the file; a schedule the check refuses stops the engine from starting.
export function loadScheduleConfig(path = DEFAULT_SCHEDULE_CONFIG_PATH, now = new Date()): DecisionSchedule {
  const schedule = parseScheduleConfig(JSON.parse(readFileSync(path, 'utf8')));
  const review = checkSchedule(schedule, now);
  if (review.errors.length > 0) throw new RangeError(`${basename(path)} is refused: ${review.errors.join(' ')}`);
  return schedule;
}

// The clock a market's times are read on, for a decision schedule or the planner's schedule.
export const zoneFor = (schedule: { timeZone: string }, market: Market) =>
  schedule.timeZone === MARKET_TIME ? REGULAR_SESSION[market].zone : schedule.timeZone;

const ZONE_WORDS: Record<string, string> = { 'Europe/London': 'London', 'America/New_York': 'New York' };
export const zoneWord = (zone: string) => ZONE_WORDS[zone] ?? zone;

const localizers = new Map<string, (ms: number) => LocalMinute>();
function localIn(zone: string, ms: number): LocalMinute {
  let read = localizers.get(zone);
  if (!read) { read = localizer(zone); localizers.set(zone, read); }
  return read(ms);
}
const dateOf = (local: LocalMinute) => `${local.year}-${String(local.month).padStart(2, '0')}-${String(local.day).padStart(2, '0')}`;

// Whether a moment can carry a decision for a market: inside its regular hours on a trading day, and
// at least one 5-minute candle after the open, so a closed candle of the session exists.
export function decidesAt(market: Market, ms: number): boolean {
  const local = localIn(REGULAR_SESSION[market].zone, ms);
  const hours = tradingHours(market, dateOf(local));
  const minute = local.hour * 60 + local.minute;
  return hours !== null && minute >= hours.open + BAR_MINUTES && minute < hours.close;
}

// Whether a cron schedule still has a fire strictly after `at` that decides `market` on the exchange's local
// date `sessionDay`. A missed plan is worth building only while such a decision can still use it.
export function decisionAhead(schedule: Extract<DecisionSchedule, { mode: 'cron' }>, cron: Cron, market: Market, sessionDay: string, at: Date): boolean {
  const zone = REGULAR_SESSION[market].zone;
  return fireTimes(cron, zoneFor(schedule, market), at.getTime(), at.getTime() + 26 * 3_600_000)
    .some(fire => fire > at.getTime() && decidesAt(market, fire) && dateOf(localIn(zone, fire)) === sessionDay);
}

export interface ScheduleReview {
  errors: string[];
  warnings: string[];
  reading: string;
  // The next fires that decide something, each with the markets it decides, in time order.
  nextRuns: { at: string; markets: Market[] }[];
  // The most decisions one market gets in one trading day over the next year.
  mostPerDay: number;
}

export const EVERY_CHECK_WARNING = 'It decides each stock on every 30-second check, more than once an hour. Only the risk engine\'s brakes then hold a stock to one order an hour and no buy within 4 hours of a close. eToro\'s UK terms ban scalping (clause 23.1(e)) without defining it.';

const clock = (ms: number, zone: string) => {
  const local = localIn(zone, ms);
  return `${String(local.hour).padStart(2, '0')}:${String(local.minute).padStart(2, '0')}`;
};

// Checks a schedule over the year from `now`: whether it can be read, fires at all, never fires twice
// within an hour, and when it decides each market.
export function checkSchedule(schedule: DecisionSchedule, now: Date, nextCount = 6): ScheduleReview {
  if (schedule.mode === 'every-check') {
    return { errors: [], warnings: [EVERY_CHECK_WARNING], reading: 'Every 30-second check while a market is open', nextRuns: [], mostPerDay: 0 };
  }
  let cron;
  try { cron = parseCron(schedule.cron); } catch (error) {
    return { errors: [error instanceof CronError ? error.message : 'The schedule cannot be read'], warnings: [], reading: '', nextRuns: [], mostPerDay: 0 };
  }
  if (schedule.timeZone !== MARKET_TIME && !isTimeZone(schedule.timeZone)) {
    return { errors: [`${schedule.timeZone} is not a time zone`], warnings: [], reading: '', nextRuns: [], mostPerDay: 0 };
  }
  const errors: string[] = [];
  const warnings: string[] = [];
  const start = Math.ceil(now.getTime() / 60_000) * 60_000;
  const reading = `${describeCron(cron)}, ${schedule.timeZone === MARKET_TIME ? 'in each market\'s own time (London for London stocks, New York for US stocks)' : `${zoneWord(schedule.timeZone)} time`}`;
  const decisions: { at: number; market: Market }[] = [];
  const zones = schedule.timeZone === MARKET_TIME ? MARKETS.map(market => ({ zone: REGULAR_SESSION[market].zone, markets: [market] })) : [{ zone: schedule.timeZone, markets: [...MARKETS] }];
  let anyFire = false;
  for (const { zone, markets } of zones) {
    const fires = scanFires(cron, zone, start);
    if (fires.length > 0) anyFire = true;
    for (let i = 1; i < fires.length; i++) {
      const gap = fires[i] - fires[i - 1];
      if (gap < DECISION_MIN_GAP_MS) {
        errors.push(`It fires at ${clock(fires[i - 1], zone)} and ${clock(fires[i], zone)} ${zoneWord(zone)} time, ${gap / 60_000} minute${gap === 60_000 ? '' : 's'} apart. Each stock is decided at most once an hour: eToro's UK terms ban scalping (clause 23.1(e)), so a schedule that fires more often is refused.`);
        break;
      }
    }
    for (const market of markets) {
      const closedAt = new Set<string>();
      for (const fire of fires) {
        if (decidesAt(market, fire)) { decisions.push({ at: fire, market }); continue; }
        // A time of day outside the market's ordinary weekday hours never decides it; holidays and early
        // closes are left out, since they say nothing about the time chosen.
        const { zone: home, open, close } = REGULAR_SESSION[market];
        const local = localIn(home, fire);
        const minute = local.hour * 60 + local.minute;
        if (local.weekday >= 1 && local.weekday <= 5 && (minute < open + BAR_MINUTES || minute >= close)) closedAt.add(clock(fire, home));
      }
      const name = market === 'UK' ? 'London' : 'US';
      if (closedAt.size > 0) {
        const times = [...closedAt].slice(0, 3);
        const listed = closedAt.size > 3 ? `${times.join(', ')} and other times` : times.length > 1 ? `${times.slice(0, -1).join(', ')} and ${times.at(-1)}` : times[0];
        const zoneName = zoneWord(REGULAR_SESSION[market].zone);
        warnings.push(`At ${listed} ${zoneName} time, ${name} stocks are outside regular hours or before the session's first 5-minute candle closes, so those fires decide no ${name} stock.`);
      }
    }
  }
  if (!anyFire) errors.push('It never fires in the coming year.');
  else {
    for (const market of MARKETS) {
      if (!decisions.some(item => item.market === market)) warnings.push(`It never decides a ${market === 'UK' ? 'London' : 'US'} stock in the coming year.`);
    }
  }
  const perDay = new Map<string, number>();
  for (const item of decisions) {
    const key = `${item.market} ${dateOf(localIn(REGULAR_SESSION[item.market].zone, item.at))}`;
    perDay.set(key, (perDay.get(key) ?? 0) + 1);
  }
  const mostPerDay = Math.max(0, ...perDay.values());
  if (mostPerDay > BUSY_DECISIONS_PER_DAY) {
    warnings.push(`It decides a market up to ${mostPerDay} times in one day. eToro's UK terms ban scalping (clause 23.1(e)) without defining it; more decisions can mean more orders. The brakes still allow one order per stock an hour and no buy within 4 hours of a close.`);
  }
  decisions.sort((a, b) => a.at - b.at);
  const nextRuns: ScheduleReview['nextRuns'] = [];
  for (const item of decisions) {
    const last = nextRuns[nextRuns.length - 1];
    const iso = new Date(item.at).toISOString();
    if (last && last.at === iso) { if (!last.markets.includes(item.market)) last.markets.push(item.market); continue; }
    if (nextRuns.length >= nextCount) break;
    nextRuns.push({ at: iso, markets: [item.market] });
  }
  return { errors, warnings, reading, nextRuns, mostPerDay };
}

// The file as saved, for an editor: its schedule, or why it cannot be read.
export function readScheduleFile(path: string): { schedule: DecisionSchedule | null; error: string | null } {
  try { return { schedule: parseScheduleConfig(JSON.parse(readFileSync(path, 'utf8'))), error: null }; } catch (error) {
    return { schedule: null, error: error instanceof Error ? error.message : String(error) };
  }
}

// Keeps the file's own line endings, so a checkout with Windows line endings shows only the changed lines.
function replaceFile(path: string, text: string): void {
  let crlf = false;
  try { crlf = readFileSync(path, 'utf8').includes('\r\n'); } catch { /* a new file */ }
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, crlf ? text.replace(/\n/g, '\r\n') : text);
  renameSync(temporary, path);
}

// Saves a schedule after the same check the engine runs when it starts; a refused one throws its
// reasons and writes nothing. The engine reads it when it next starts.
export function saveScheduleConfig(path: string, input: unknown, now = new Date()): { schedule: DecisionSchedule; review: ScheduleReview } {
  const schedule = parseScheduleConfig(input);
  const review = checkSchedule(schedule, now);
  if (review.errors.length > 0) throw new RangeError(review.errors.join(' '));
  replaceFile(path, `${JSON.stringify(schedule, null, 2)}\n`);
  return { schedule, review };
}
