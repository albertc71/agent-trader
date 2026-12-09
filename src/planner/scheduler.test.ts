// Intent: the scheduler writes no scheduled US plan on a day the New York Stock Exchange is closed, so no
// AI allowance is spent planning a session that cannot trade. Only the US plan follows NYSE's calendar, and
// it is checked, counted and written for the London date it serves, whatever zone the window is set in.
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
const DAY_MS = 86_400_000;

// Rule: whatever zone the window is set in, the scheduled US plan is due exactly when all of these hold: the
// time falls in its window on a Monday to Friday of the window's own clock, NYSE opens on the London date the
// plan is saved under, early closes included, and no scheduled US plan is saved yet for that date. It is
// never due when NYSE does not open that date: a weekend or an NYSE holiday. Every case here starts with no
// plan saved; the tests above show a saved plan stops a second one.
test('Formal schedule: across every day of 2026 to 2028 the US plan is due exactly on NYSE\'s published trading days, for a London, Tokyo or Honolulu window', async () => {
  await withStore(store => {
    const shipped = loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH);
    assert.equal(shipped.schedule.timeZone, 'Europe/London');
    const holidays = new Set(NYSE_HOLIDAYS);
    const earlyCloses = new Set(NYSE_EARLY_CLOSES);
    const weekdayOf = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();
    const nyseOpens = (date: string) => weekdayOf(date) >= 1 && weekdayOf(date) <= 5 && !holidays.has(date);
    const shift = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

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

    // Two of the four minutes read each day are inside the window.
    // London, the shipped 14:00 window: 782 weekdays less 29 holidays leave 753 trading days, 5 of them
    // early closes.
    const london = check(shipped, (date, minute) => {
      const summer = LONDON_SUMMER.some(([from, to]) => date >= from && date < to);
      return new Date(Date.parse(`${date}T00:00:00Z`) + (minute - (summer ? 60 : 0)) * 60_000);
    }, date => date);
    assert.deepEqual(london, { wrong: [], due: 753 * 2, earlyClosesDue: 5 * 2 });

    // Tokyo keeps +09:00 all year, so 01:59 to 02:30 there is 16:59 to 17:30 UTC on the day before, the
    // London date. 782 Tokyo weekdays less 156 Mondays, whose London date is a Sunday, and the 20 holidays
    // falling Monday to Thursday leave 606, 2 of them early closes (24 Dec 2026, 3 Jul 2028).
    const tokyo = check(withUsWindow(shipped, 'Asia/Tokyo', '02:00'),
      (date, minute) => new Date(Date.parse(`${date}T00:00:00+09:00`) + minute * 60_000), date => shift(date, -1));
    assert.deepEqual(tokyo, { wrong: [], due: 606 * 2, earlyClosesDue: 2 * 2 });

    // Honolulu keeps -10:00 all year, so 14:29 to 15:00 there is 00:29 to 01:00 UTC on the day after, the
    // London date, while New York's date is still Honolulu's. 782 Honolulu weekdays less 157 Fridays, whose
    // London date is a Saturday, and the 13 holidays falling Tuesday to Friday leave 612, 4 of them early
    // closes.
    const honolulu = check(withUsWindow(shipped, 'Pacific/Honolulu', '14:30'),
      (date, minute) => new Date(Date.parse(`${date}T00:00:00-10:00`) + minute * 60_000), date => shift(date, 1));
    assert.deepEqual(honolulu, { wrong: [], due: 612 * 2, earlyClosesDue: 4 * 2 });
  });
});
