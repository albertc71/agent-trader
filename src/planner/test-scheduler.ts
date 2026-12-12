import type { PlannerConfig } from './config.ts';
import { LSE_HALF_DAYS } from '../market/test-lse-days.ts';
import { NYSE_EARLY_CLOSES } from '../market/test-nyse-days.ts';

export function withUsWindow(config: PlannerConfig, timeZone: string, usTime: string): PlannerConfig {
  return { ...config, schedule: { ...config.schedule, timeZone, usTime } };
}

// The window is pinned to 30 minutes, which the London dates the UK check expects assume: a Tokyo window
// from 07:30 that ran past 08:00 there would reach the next London date in summer.
export function withUkWindow(config: PlannerConfig, timeZone: string, ukTime: string): PlannerConfig {
  return { ...config, schedule: { ...config.schedule, timeZone, ukTime, windowMinutes: 30 } };
}

// London's clock changes, as dates: British Summer Time from the last Sunday of March to the last Sunday
// of October, each change at 01:00 UTC, before any London window this check reads.
export const LONDON_SUMMER = [['2026-03-29', '2026-10-25'], ['2027-03-28', '2027-10-31'], ['2028-03-26', '2028-10-29']];
// New York's clock changes, as dates: daylight time from the second Sunday of March to the first Sunday of
// November, each change at 02:00 New York, before any New York window this check reads.
export const NEW_YORK_SUMMER = [['2026-03-08', '2026-11-01'], ['2027-03-14', '2027-11-07'], ['2028-03-12', '2028-11-05']];
export const inSummer = (changes: string[][], date: string) => changes.some(([from, to]) => date >= from && date < to);
export const DAY_MS = 86_400_000;
export const weekdayOf = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();
export const shift = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
// The moment a minute of a date falls on London's or New York's clock, or on the clock of a zone that keeps
// one offset all year, such as Tokyo (+09:00) or Honolulu (-10:00).
export const atLondon = (date: string, minute: number) => new Date(Date.parse(`${date}T00:00:00Z`) + (minute - (inSummer(LONDON_SUMMER, date) ? 60 : 0)) * 60_000);
export const atNewYork = (date: string, minute: number) => new Date(Date.parse(`${date}T00:00:00Z`) + (minute + (inSummer(NEW_YORK_SUMMER, date) ? 240 : 300)) * 60_000);
export const atOffset = (offset: string) => (date: string, minute: number) => new Date(Date.parse(`${date}T00:00:00${offset}`) + minute * 60_000);

// The first moment a missed plan is no longer caught up: 30 minutes before the session ends, read in the
// exchange's own zone. The LSE closes 16:30 London, 12:30 on a half day; NYSE 16:00 New York, 13:00 on an
// early close.
const MARGIN = 30;
export const ukCatchUpEnd = (sessionDay: string) => atLondon(sessionDay, (LSE_HALF_DAYS.includes(sessionDay) ? 12 * 60 + 30 : 16 * 60 + 30) - MARGIN);
export const usCatchUpEnd = (sessionDay: string) => atNewYork(sessionDay, (NYSE_EARLY_CLOSES.includes(sessionDay) ? 13 * 60 : 16 * 60) - MARGIN);
