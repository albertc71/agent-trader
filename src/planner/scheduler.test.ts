// Intent: the scheduler writes no scheduled US plan on a day the New York Stock Exchange is closed, so no
// AI allowance is spent planning a session that cannot trade. Only the US plan follows NYSE's calendar.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_PLANNER_CONFIG_PATH, loadPlannerConfig } from './config.ts';
import { openPlannerStore } from './store.ts';
import { dueScheduledMarkets } from './scheduler.ts';
import { NYSE_EARLY_CLOSES, NYSE_HOLIDAYS } from '../market/test-nyse-days.ts';

function withStore(fn: (store: ReturnType<typeof openPlannerStore>) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-scheduler-test-'));
  const store = openPlannerStore(path.join(dir, 'planner.sqlite'));
  try {
    fn(store);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test('Spec schedule: on Thanksgiving, a New York holiday, London still gets its scheduled plan', () => {
  withStore(store => {
    const config = loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH);
    // 07:35 London: London is on GMT in November.
    assert.deepEqual(dueScheduledMarkets(store, config, new Date('2026-11-26T07:35:00.000Z')), ['uk']);
  });
});

// London's clock changes, as dates: British Summer Time from the last Sunday of March to the last Sunday
// of October, each change at 01:00 UTC, before any window this check reads.
const LONDON_SUMMER = [['2026-03-29', '2026-10-25'], ['2027-03-28', '2027-10-31'], ['2028-03-26', '2028-10-29']];

// Rule: on every London day, the scheduled US plan is due in its window when NYSE opens that day, early
// closes included, and is never due on a day NYSE does not open: a weekend or an NYSE holiday.
test('Formal schedule: across every London day of 2026 to 2028 the US plan is due exactly on NYSE\'s published trading days', () => {
  withStore(store => {
    const config = loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH);
    assert.equal(config.schedule.timeZone, 'Europe/London');
    const [hour, minute] = config.schedule.usTime.split(':').map(Number);
    const start = hour * 60 + minute;
    const end = start + config.schedule.windowMinutes;
    // The window's first and last minutes, and the minute either side of it.
    const minutes = [start - 1, start, end - 1, end];
    const holidays = new Set(NYSE_HOLIDAYS);
    const earlyCloses = new Set(NYSE_EARLY_CLOSES);
    const wrong: string[] = [];
    let due = 0;
    let earlyClosesDue = 0;
    for (let day = Date.parse('2026-01-01T00:00:00Z'); day < Date.parse('2029-01-01T00:00:00Z'); day += 86_400_000) {
      const date = new Date(day).toISOString().slice(0, 10);
      const weekday = new Date(day).getUTCDay();
      const nyseOpens = weekday >= 1 && weekday <= 5 && !holidays.has(date);
      const summer = LONDON_SUMMER.some(([from, to]) => date >= from && date < to);
      for (const londonMinute of minutes) {
        const at = new Date(day + (londonMinute - (summer ? 60 : 0)) * 60_000);
        const expected = nyseOpens && londonMinute >= start && londonMinute < end;
        const actual = dueScheduledMarkets(store, config, at).includes('us');
        if (actual !== expected) wrong.push(`${at.toISOString()} (${date}) expected ${expected ? 'due' : 'not due'}`);
        if (actual) {
          due++;
          if (earlyCloses.has(date)) earlyClosesDue++;
        }
      }
    }
    assert.deepEqual(wrong.slice(0, 20), []);
    // 782 weekdays less 29 holidays leave 753 trading days, 5 of them early closes; two of the four
    // minutes read each day are inside the window.
    assert.deepEqual([due, earlyClosesDue], [753 * 2, 5 * 2]);
  });
});
