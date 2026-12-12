import type { Market } from '../watchlist.ts';

export const REGULAR_SESSION: Readonly<Record<Market, { zone: string; open: number; close: number }>> = Object.freeze({
  // Each exchange's ordinary weekday hours in minutes after local midnight: Nasdaq and NYSE 09:30-16:00
  // New York, LSE 08:00-16:30 London. A given day's hours come from tradingHours below.
  US: { zone: 'America/New_York', open: 9 * 60 + 30, close: 16 * 60 },
  UK: { zone: 'Europe/London', open: 8 * 60, close: 16 * 60 + 30 },
});

// Each exchange's holidays and early closes, worked out from its own rules, since eToro's tradable flag
// cannot be relied on to close a stock on those days: on 7 Dec 2026 its search still called US stocks
// tradable after New York's close, and what it answers on a London holiday or half day has not been seen.
// calendar.test.ts checks both exchanges against their published lists for 2026 to 2028, and
// src/lab/market-export.test.ts checks the days each exchange opened from 2022. Closures announced at short
// notice, such as a national day of mourning or an extra bank holiday, are known only once listed below.
//
// New York: the holidays and their observed days are NYSE Rule 7.2's, as NYSE has applied it since
// Juneteenth became an exchange holiday in 2022, and NYSE closes at 1:00 p.m. on the day before
// Independence Day, the day after Thanksgiving and Christmas Eve.
//
// London: the London Stock Exchange closes on England and Wales' bank holidays, and on its half days,
// the last weekday up to 24 December and the last up to 31 December, its closing process starts at 12:30.

// Minutes after midnight New York time.
export const NYSE_EARLY_CLOSE = 13 * 60;
// Minutes after midnight London time.
export const LSE_EARLY_CLOSE = 12 * 60 + 30;

const DAY_MS = 86_400_000;
const dayOf = (year: number, month: number, day: number) => Date.UTC(year, month - 1, day);
const weekdayOf = (day: number) => new Date(day).getUTCDay();
const dateOf = (day: number) => new Date(day).toISOString().slice(0, 10);
const SATURDAY = 6;
const SUNDAY = 0;
const MONDAY = 1;
const THURSDAY = 4;
const atWeekend = (day: number) => weekdayOf(day) === SATURDAY || weekdayOf(day) === SUNDAY;

// The nth weekday (0 for Sunday) of a month, counted from 1, or the month's last one for n = -1.
function nthWeekday(year: number, month: number, weekday: number, n: number): number {
  if (n === -1) {
    const last = dayOf(year, month + 1, 0);
    return last - ((weekdayOf(last) - weekday + 7) % 7) * DAY_MS;
  }
  const first = dayOf(year, month, 1);
  return first + (((weekday - weekdayOf(first) + 7) % 7) + (n - 1) * 7) * DAY_MS;
}

// Easter Sunday in the Gregorian calendar (the anonymous algorithm in Meeus, Astronomical Algorithms).
function easterSunday(year: number): number {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const g = Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3);
  const h = (19 * a + b - Math.floor(b / 4) - g + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  return dayOf(year, Math.floor(n / 31), (n % 31) + 1);
}

// NYSE: a fixed-date holiday on a Saturday closes the Friday before, and on a Sunday the Monday after.
function observed(day: number): number {
  const weekday = weekdayOf(day);
  return weekday === SATURDAY ? day - DAY_MS : weekday === SUNDAY ? day + DAY_MS : day;
}

// England and Wales: a bank holiday at a weekend moves to the next weekday that is not already a bank
// holiday, in the order given, so Christmas on a Saturday closes Monday 27 and Boxing Day Tuesday 28.
function substituted(days: number[]): number[] {
  const taken: number[] = [];
  for (let day of days) {
    while (atWeekend(day) || taken.includes(day)) day += DAY_MS;
    taken.push(day);
  }
  return taken;
}

function lastWeekdayUpTo(day: number): number {
  while (atWeekend(day)) day -= DAY_MS;
  return day;
}

function nyseYear(year: number) {
  const newYear = dayOf(year, 1, 1);
  const thanksgiving = nthWeekday(year, 11, THURSDAY, 4);
  const holidays = [
    // Rule 7.2 keeps the exchange open on the Friday before a Saturday holiday that ends the year, so
    // New Year's Day on a Saturday closes no day.
    ...(weekdayOf(newYear) === SATURDAY ? [] : [observed(newYear)]),
    nthWeekday(year, 1, MONDAY, 3),
    nthWeekday(year, 2, MONDAY, 3),
    easterSunday(year) - 2 * DAY_MS,
    nthWeekday(year, 5, MONDAY, -1),
    observed(dayOf(year, 6, 19)),
    observed(dayOf(year, 7, 4)),
    nthWeekday(year, 9, MONDAY, 1),
    thanksgiving,
    observed(dayOf(year, 12, 25)),
  ];
  // 3 July and 24 December close early only from Monday to Thursday: on a Friday each is the observed
  // Independence Day or Christmas, and at a weekend the exchange is shut anyway.
  const earlyCloses = [dayOf(year, 7, 3), dayOf(year, 12, 24)].filter(day => weekdayOf(day) >= MONDAY && weekdayOf(day) <= THURSDAY);
  earlyCloses.push(thanksgiving + DAY_MS);
  return { holidays, earlyCloses };
}

function lseYear(year: number) {
  const easter = easterSunday(year);
  const holidays = [
    ...substituted([dayOf(year, 1, 1)]),
    easter - 2 * DAY_MS,
    easter + DAY_MS,
    nthWeekday(year, 5, MONDAY, 1),
    nthWeekday(year, 5, MONDAY, -1),
    nthWeekday(year, 8, MONDAY, -1),
    ...substituted([dayOf(year, 12, 25), dayOf(year, 12, 26)]),
  ];
  return { holidays, earlyCloses: [lastWeekdayUpTo(dayOf(year, 12, 24)), lastWeekdayUpTo(dayOf(year, 12, 31))] };
}

// Closures and openings since CALENDAR_FROM that no recurring rule above gives. The poller's first daily
// read of a stock reaches back to late 2022: eToro returns at most 1,000 daily bars, about four years of
// sessions, and this project first read them in December 2026; a store written another way can hold older
// bars. Earlier years are not covered (Juneteenth, for one, became an NYSE holiday only in 2022), and the
// lab's market export stops, writing nothing, when a watched stock's finished bar it reads is dated in them.
// New York: NYSE shut on Thursday 9 Jan 2025, the national day of mourning for President Carter.
// London: in 2022 the spring bank holiday moved from Monday 30 May to Thursday 2 June, Friday 3 June was the
// Platinum Jubilee bank holiday and Monday 19 Sep the bank holiday for Queen Elizabeth II's state funeral;
// Monday 8 May 2023 was the bank holiday for the coronation of King Charles III.
export const CALENDAR_FROM = '2022-01-01';
const EXCEPTIONS: Readonly<Record<Market, { closed: readonly string[]; opened: readonly string[] }>> = {
  US: { closed: ['2025-01-09'], opened: [] },
  UK: { closed: ['2022-06-02', '2022-06-03', '2022-09-19', '2023-05-08'], opened: ['2022-05-30'] },
};

const EARLY_CLOSE: Readonly<Record<Market, number>> = { US: NYSE_EARLY_CLOSE, UK: LSE_EARLY_CLOSE };
const RULES: Readonly<Record<Market, (year: number) => { holidays: number[]; earlyCloses: number[] }>> = { US: nyseYear, UK: lseYear };
const years = new Map<string, { holidays: Set<string>; earlyCloses: Set<string> }>();

function closures(market: Market, year: number) {
  const key = `${market} ${year}`;
  let known = years.get(key);
  if (known) return known;
  const { holidays, earlyCloses } = RULES[market](year);
  const { closed, opened } = EXCEPTIONS[market];
  known = { holidays: new Set([...holidays.map(dateOf).filter(date => !opened.includes(date)), ...closed]), earlyCloses: new Set(earlyCloses.map(dateOf)) };
  years.set(key, known);
  return known;
}

// The weekday of a local date is shared by both exchanges. Holidays and early closes are not.
let lastDay: { date: string; weekend: boolean } | undefined;
function isWeekend(date: string) {
  if (lastDay && lastDay.date === date) return lastDay.weekend;
  const weekend = atWeekend(Date.parse(`${date}T00:00:00Z`));
  lastDay = { date, weekend };
  return weekend;
}

// A market's hours on a local date (YYYY-MM-DD in the exchange's own time zone), in minutes after local
// midnight, opening minute included and closing minute excluded; null when the exchange does not open.
export function tradingHours(market: Market, date: string): { open: number; close: number } | null {
  if (isWeekend(date)) return null;
  const { open, close } = REGULAR_SESSION[market];
  const year = closures(market, Number(date.slice(0, 4)));
  if (year.holidays.has(date)) return null;
  return { open, close: year.earlyCloses.has(date) ? EARLY_CLOSE[market] : close };
}
