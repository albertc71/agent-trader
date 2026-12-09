import type { Market } from '../watchlist.ts';

export const REGULAR_SESSION: Readonly<Record<Market, { zone: string; open: number; close: number }>> = Object.freeze({
  // Each exchange's ordinary weekday hours in minutes after local midnight: Nasdaq and NYSE 09:30-16:00
  // New York, LSE 08:00-16:30 London. A given day's hours come from tradingHours below.
  US: { zone: 'America/New_York', open: 9 * 60 + 30, close: 16 * 60 },
  UK: { zone: 'Europe/London', open: 8 * 60, close: 16 * 60 + 30 },
});

// The New York Stock Exchange's holidays and early closes, worked out from the rules NYSE has applied
// since Juneteenth became an exchange holiday in 2022: the holidays and their observed days are NYSE
// Rule 7.2's, and NYSE closes at 1:00 p.m. on the day before Independence Day, the day after Thanksgiving
// and Christmas Eve. calendar.test.ts checks them against NYSE's published list for 2026 to 2028.
// Closures NYSE announces at short notice, such as a national day of mourning, are not known here.
// London keeps its weekday hours: on 7 Dec 2026 eToro's search called London stocks untradable from
// London's close, while it still called US stocks tradable after New York's close, so only this calendar
// closes a US stock on a New York holiday or after an early close.

// Minutes after midnight New York time.
export const NYSE_EARLY_CLOSE = 13 * 60;

const DAY_MS = 86_400_000;
const dayOf = (year: number, month: number, day: number) => Date.UTC(year, month - 1, day);
const weekdayOf = (day: number) => new Date(day).getUTCDay();
const dateOf = (day: number) => new Date(day).toISOString().slice(0, 10);
const SATURDAY = 6;
const SUNDAY = 0;
const MONDAY = 1;
const THURSDAY = 4;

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

// A fixed-date holiday on a Saturday closes the Friday before, and on a Sunday the Monday after.
function observed(day: number): number {
  const weekday = weekdayOf(day);
  return weekday === SATURDAY ? day - DAY_MS : weekday === SUNDAY ? day + DAY_MS : day;
}

const years = new Map<number, { holidays: Set<string>; earlyCloses: Set<string> }>();

function nyseYear(year: number) {
  let known = years.get(year);
  if (known) return known;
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
  known = { holidays: new Set(holidays.map(dateOf)), earlyCloses: new Set(earlyCloses.map(dateOf)) };
  years.set(year, known);
  return known;
}

// A market's hours on a local date (YYYY-MM-DD in the exchange's own time zone), in minutes after local
// midnight, opening minute included and closing minute excluded; null when the exchange does not open.
export function tradingHours(market: Market, date: string): { open: number; close: number } | null {
  const weekday = weekdayOf(Date.parse(`${date}T00:00:00Z`));
  if (weekday === SATURDAY || weekday === SUNDAY) return null;
  const { open, close } = REGULAR_SESSION[market];
  if (market === 'UK') return { open, close };
  const year = nyseYear(Number(date.slice(0, 4)));
  if (year.holidays.has(date)) return null;
  return { open, close: year.earlyCloses.has(date) ? NYSE_EARLY_CLOSE : close };
}
