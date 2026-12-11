// Intent (README Planner schedule): skip scheduled plans on all-day exchange closures to avoid AI spend.
// The exchange calendar is read for the London date the plan serves, whatever zone the window is set in.
// Intent: a schedule set in another zone starts no second UK plan for a London session whose plan is already
// saved, so the UK plan too is looked up and written under the London date it serves.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runSessionPlan } from './agents.ts';
import { DEFAULT_PLANNER_CONFIG_PATH, loadPlannerConfig } from './config.ts';
import type { PlannerConfig } from './config.ts';
import { openPlannerStore } from './store.ts';
import { dueScheduledMarkets } from './scheduler.ts';
import { LSE_HOLIDAYS } from '../market/test-lse-days.ts';
import { NYSE_EARLY_CLOSES, NYSE_HOLIDAYS } from '../market/test-nyse-days.ts';

async function withStore(fn: (store: ReturnType<typeof openPlannerStore>) => void | Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-scheduler-test-'));
  const store = openPlannerStore(path.join(dir, 'planner.sqlite'));
  try {
    await fn(store);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function withUsWindow(config: PlannerConfig, timeZone: string, usTime: string): PlannerConfig {
  return { ...config, schedule: { ...config.schedule, timeZone, usTime } };
}

// The window is pinned to 30 minutes, which the London dates the UK check expects assume: a Tokyo window
// from 07:30 that ran past 08:00 there would reach the next London date in summer.
function withUkWindow(config: PlannerConfig, timeZone: string, ukTime: string): PlannerConfig {
  return { ...config, schedule: { ...config.schedule, timeZone, ukTime, windowMinutes: 30 } };
}

test('Spec schedule: on Thanksgiving, a New York holiday, London still gets its scheduled plan', async () => {
  await withStore(store => {
    const config = loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH);
    // 07:35 London: London is on GMT in November.
    assert.deepEqual(dueScheduledMarkets(store, config, new Date('2026-11-26T07:35:00.000Z')), ['uk']);
  });
});

test('Spec schedule: a 02:00 Tokyo US window starts no plan on Thanksgiving evening in London, and starts a trading day\'s plan once', async () => {
  await withStore(async store => {
    const tokyo = withUsWindow(loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH), 'Asia/Tokyo', '02:00');
    // 17:05 London on Thanksgiving is 02:05 on Friday 27 November in Tokyo, a day NYSE opens until 13:00.
    assert.deepEqual(dueScheduledMarkets(store, tokyo, new Date('2026-11-26T17:05:00.000Z')), []);
    // 17:05 London on Tuesday 8 December is 02:05 on Wednesday in Tokyo.
    const at = new Date('2026-12-08T17:05:00.000Z');
    assert.deepEqual(dueScheduledMarkets(store, tokyo, at), ['us']);
    await runSessionPlan({ config: { ...tokyo, mode: 'jev-only' }, store, market: 'us', trigger: 'scheduled', snapshots: [], now: () => at });
    assert.equal(store.latestPlan('2026-12-08', 'us')?.trigger, 'scheduled');
    assert.deepEqual(dueScheduledMarkets(store, tokyo, new Date('2026-12-08T17:10:00.000Z')), []);
  });
});

// London's clock changes, as dates: British Summer Time from the last Sunday of March to the last Sunday
// of October, each change at 01:00 UTC, before any London window this check reads.
const LONDON_SUMMER = [['2026-03-29', '2026-10-25'], ['2027-03-28', '2027-10-31'], ['2028-03-26', '2028-10-29']];
// New York's clock changes, as dates: daylight time from the second Sunday of March to the first Sunday of
// November, each change at 02:00 New York, before any New York window this check reads.
const NEW_YORK_SUMMER = [['2026-03-08', '2026-11-01'], ['2027-03-14', '2027-11-07'], ['2028-03-12', '2028-11-05']];
const inSummer = (changes: string[][], date: string) => changes.some(([from, to]) => date >= from && date < to);
const DAY_MS = 86_400_000;
const weekdayOf = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();
const shift = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
// The moment a minute of a date falls on London's or New York's clock, or on the clock of a zone that keeps
// one offset all year, such as Tokyo (+09:00) or Honolulu (-10:00).
const atLondon = (date: string, minute: number) => new Date(Date.parse(`${date}T00:00:00Z`) + (minute - (inSummer(LONDON_SUMMER, date) ? 60 : 0)) * 60_000);
const atNewYork = (date: string, minute: number) => new Date(Date.parse(`${date}T00:00:00Z`) + (minute + (inSummer(NEW_YORK_SUMMER, date) ? 240 : 300)) * 60_000);
const atOffset = (offset: string) => (date: string, minute: number) => new Date(Date.parse(`${date}T00:00:00${offset}`) + minute * 60_000);

// Intent (README: before London and New York open, AI analysts write the day's plan): the shipped US plan
// starts before New York opens on every NYSE trading day, including the weeks when New York and London
// change their clocks on different dates.
// Rule: the scheduled US plan is due exactly when all of these hold: the time falls in its window on a
// Monday to Friday of the window's own clock (New York's under the shipped "market" setting, else the zone
// set), NYSE opens on the London date the plan is saved under, early closes included, and no scheduled US
// plan is saved yet for that date. It is never due when NYSE does not open that date: a weekend or an NYSE
// holiday. Every case here starts with no plan saved; the tests above show a saved plan stops a second one.
test('Formal schedule: across every day of 2026 to 2028 the US plan is due exactly in its window on NYSE\'s published trading days, for the shipped New York window, which ends as New York opens, and for a London, Tokyo or Honolulu window', async () => {
  await withStore(store => {
    const shipped = loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH);
    assert.deepEqual([shipped.schedule.timeZone, shipped.schedule.usTime, shipped.schedule.windowMinutes], ['market', '09:00', 30]);
    const holidays = new Set(NYSE_HOLIDAYS);
    const earlyCloses = new Set(NYSE_EARLY_CLOSES);
    const nyseOpens = (date: string) => weekdayOf(date) >= 1 && weekdayOf(date) <= 5 && !holidays.has(date);

    // `instant` turns a date and minute on the window's clock into a time; `londonDateOf` names the London
    // date of the window on that date, worked out from the zone's offset rather than read from the scheduler.
    const check = (config: PlannerConfig, instant: (date: string, minute: number) => Date, londonDateOf: (date: string) => string) => {
      const [hour, minute] = config.schedule.usTime.split(':').map(Number);
      const start = hour * 60 + minute;
      const end = start + config.schedule.windowMinutes;
      const wrong: string[] = [];
      let due = 0;
      let earlyClosesDue = 0;
      for (let day = Date.parse('2026-01-01T00:00:00Z'); day < Date.parse('2029-01-01T00:00:00Z'); day += DAY_MS) {
        const date = new Date(day).toISOString().slice(0, 10);
        const sessionDay = londonDateOf(date);
        // The window's first and last minutes, and the minute either side of it.
        for (const localMinute of [start - 1, start, end - 1, end]) {
          const at = instant(date, localMinute);
          const expected = weekdayOf(date) >= 1 && weekdayOf(date) <= 5 && nyseOpens(sessionDay) && localMinute >= start && localMinute < end;
          const actual = dueScheduledMarkets(store, config, at).includes('us');
          if (actual !== expected) wrong.push(`${at.toISOString()} (${config.schedule.timeZone} ${date}) expected ${expected ? 'due' : 'not due'}`);
          if (actual) {
            due++;
            if (earlyCloses.has(sessionDay)) earlyClosesDue++;
          }
        }
      }
      return { wrong: wrong.slice(0, 20), due, earlyClosesDue };
    };

    // Two of the four minutes read each day are inside the window. 782 weekdays less 29 holidays leave 753
    // trading days, 5 of them early closes.
    // The shipped window, 09:00 to 09:30 New York, ends at NYSE's 09:30 open, on New York's date, which is
    // London's at that hour.
    const newYork = check(shipped, atNewYork, date => date);
    assert.deepEqual(newYork, { wrong: [], due: 753 * 2, earlyClosesDue: 5 * 2 });

    // On the trading days when New York is on daylight time and London is not, New York opens at 13:30
    // London, so the plan must be due by 13:00 London and is due no longer at 13:30. The two tables above
    // give 20 weekdays in 2026, 15 in 2027 and 15 in 2028; Good Friday, 26 March 2027, is an NYSE holiday,
    // leaving 49.
    const gapWeeks = { wrong: [] as string[], days: 0 };
    for (let day = Date.parse('2026-01-01T00:00:00Z'); day < Date.parse('2029-01-01T00:00:00Z'); day += DAY_MS) {
      const date = new Date(day).toISOString().slice(0, 10);
      if (!nyseOpens(date) || !inSummer(NEW_YORK_SUMMER, date) || inSummer(LONDON_SUMMER, date)) continue;
      gapWeeks.days++;
      if (!dueScheduledMarkets(store, shipped, atLondon(date, 13 * 60)).includes('us')) gapWeeks.wrong.push(`${date}: not due at 13:00 London`);
      if (dueScheduledMarkets(store, shipped, atLondon(date, 13 * 60 + 30)).includes('us')) gapWeeks.wrong.push(`${date}: still due at the 13:30 London open`);
    }
    assert.deepEqual(gapWeeks, { wrong: [], days: 49 });

    // A window set in London time reads London's clock all year.
    const london = check(withUsWindow(shipped, 'Europe/London', '14:00'), atLondon, date => date);
    assert.deepEqual(london, { wrong: [], due: 753 * 2, earlyClosesDue: 5 * 2 });

    // Tokyo keeps +09:00 all year, so 01:59 to 02:30 there is 16:59 to 17:30 UTC on the day before, the
    // London date. 782 Tokyo weekdays less 156 Mondays, whose London date is a Sunday, and the 20 holidays
    // falling Monday to Thursday leave 606, 2 of them early closes (24 Dec 2026, 3 Jul 2028).
    const tokyo = check(withUsWindow(shipped, 'Asia/Tokyo', '02:00'), atOffset('+09:00'), date => shift(date, -1));
    assert.deepEqual(tokyo, { wrong: [], due: 606 * 2, earlyClosesDue: 2 * 2 });

    // Honolulu keeps -10:00 all year, so 14:29 to 15:00 there is 00:29 to 01:00 UTC on the day after, the
    // London date, while New York's date is still Honolulu's. 782 Honolulu weekdays less 157 Fridays, whose
    // London date is a Saturday, and the 13 holidays falling Tuesday to Friday leave 612, 4 of them early
    // closes.
    const honolulu = check(withUsWindow(shipped, 'Pacific/Honolulu', '14:30'), atOffset('-10:00'), date => shift(date, 1));
    assert.deepEqual(honolulu, { wrong: [], due: 612 * 2, earlyClosesDue: 4 * 2 });
  });
});

// Rule: a scheduled UK plan is never due for an LSE holiday or weekend, regardless of planning time zone.
// On a trading day, half days included, the window must also be on a weekday on its own clock. A saved
// plan for the London date prevents the next tick from starting another; this doesn't model two callers
// checking at once.
test('Formal schedule: on every London date of 2026 to 2028 a UK plan is due only for an LSE session with no plan saved, across three time zones', async () => {
  const shipped = loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH);
  assert.deepEqual([shipped.schedule.timeZone, shipped.schedule.ukTime], ['market', '07:30']);
  const holidays = new Set(LSE_HOLIDAYS);
  const isWeekday = (date: string) => weekdayOf(date) >= 1 && weekdayOf(date) <= 5;

  // Walk London dates so every zone covers the same LSE holidays, even where the window falls on the
  // previous or next date. The selected windows' date offsets are known independently of the scheduler.
  const check = async (config: PlannerConfig, instant: (date: string, minute: number) => Date, windowDateOf: (sessionDay: string) => string) => {
    const wrong: string[] = [];
    let planned = 0;
    // Use the real SQLite store without a disk sync for each session.
    const store = openPlannerStore(':memory:');
    try {
      const [hour, minute] = config.schedule.ukTime.split(':').map(Number);
      const start = hour * 60 + minute;
      const end = start + config.schedule.windowMinutes;
      const zone = config.schedule.timeZone;
      const ukDue = (at: Date) => dueScheduledMarkets(store, config, at).includes('uk');
      for (let day = Date.parse('2026-01-01T00:00:00Z'); day < Date.parse('2029-01-01T00:00:00Z'); day += DAY_MS) {
        const sessionDay = new Date(day).toISOString().slice(0, 10);
        const date = windowDateOf(sessionDay);
        const hasSession = isWeekday(sessionDay) && !holidays.has(sessionDay);
        const expected = isWeekday(date) && hasSession;
        const label = `${zone} ${date} (London ${sessionDay})`;
        if (ukDue(instant(date, start - 1))) wrong.push(`${label}: due the minute before the window`);
        const at = instant(date, start);
        if (ukDue(at) !== expected) {
          wrong.push(`${label}: expected ${expected ? 'due' : 'not due'} at the window's first minute`);
        } else if (expected) {
          await runSessionPlan({ config: { ...config, mode: 'jev-only' }, store, market: 'uk', trigger: 'scheduled', snapshots: [], now: () => at });
          planned++;
          if (store.latestPlan(sessionDay, 'uk')?.generatedAt !== at.toISOString()) wrong.push(`${label}: plan not saved under ${sessionDay}`);
        }
        // The second and last minutes must still skip a closed day and must not repeat a saved plan.
        for (const later of [start + 1, end - 1, end]) {
          if (ukDue(instant(date, later))) wrong.push(`${label}: unexpectedly due at minute ${later} of the day`);
        }
      }
    } finally {
      store.close();
    }
    return { wrong: wrong.slice(0, 20), planned };
  };

  const windows = {
    // The shipped window, 07:30 in each market's own time, which is London's for the UK: each plan is saved
    // under its own date.
    shipped: await check(withUkWindow(shipped, 'market', '07:30'), atLondon, date => date),
    // A 07:30 window set in London time.
    london: await check(withUkWindow(shipped, 'Europe/London', '07:30'), atLondon, date => date),
    // Tokyo keeps +09:00 all year, so 07:29 to 07:59 there is 22:29 to 22:59 UTC on the day before, still
    // that day in London in winter and in summer. The minute after the window, 08:00, is 23:00 UTC, already
    // the next London date in summer, and is read only as outside the window.
    tokyo: await check(withUkWindow(shipped, 'Asia/Tokyo', '07:30'), atOffset('+09:00'), day => shift(day, 1)),
    // Honolulu keeps -10:00 all year, so 21:29 to 22:00 there is 07:29 to 08:00 UTC on the day after: the
    // plan made on a Monday evening in Honolulu is Tuesday's London plan.
    honolulu: await check(withUkWindow(shipped, 'Pacific/Honolulu', '21:30'), atOffset('-10:00'), day => shift(day, -1)),
  };
  // The 782 London weekdays include 24 holidays. The Tokyo window also misses 152 open London Fridays;
  // the Honolulu window misses 140 open London Mondays. Their window clocks are already or still on weekends.
  assert.deepEqual(windows, {
    shipped: { wrong: [], planned: 758 },
    london: { wrong: [], planned: 758 },
    tokyo: { wrong: [], planned: 606 },
    honolulu: { wrong: [], planned: 618 },
  });
});
