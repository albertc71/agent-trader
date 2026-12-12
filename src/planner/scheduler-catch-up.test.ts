import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_PLANNER_CONFIG_PATH, loadPlannerConfig } from './config.ts';
import type { PlannerConfig } from './config.ts';
import { openPlannerStore } from './store.ts';
import { dueScheduledMarkets } from './scheduler.ts';
import { seedScheduledPlan } from './test-plans.ts';
import { londonDate } from '../risk/store.ts';
import { LSE_HOLIDAYS } from '../market/test-lse-days.ts';
import { NYSE_HOLIDAYS } from '../market/test-nyse-days.ts';
import { withUsWindow, withUkWindow, DAY_MS, weekdayOf, shift, atLondon, atOffset, ukCatchUpEnd, usCatchUpEnd } from './test-scheduler.ts';

// Rule: whatever zone the window is set in, a scheduled plan is due at a moment exactly when all of these
// hold: the market has a session on that moment's London date, no scheduled plan is saved for the date, and
// the window's start, on a Monday to Friday of the window's own clock, has come and its London date is that
// date, with the moment before the catch-up span ends 30 minutes before the exchange closes, or the moment is
// inside the window itself. It is never due once a plan is saved. Read at the minutes either side of each
// edge, for the LSE and NYSE, every trading day of 2026 to 2028, with windows set in London, Tokyo and Honolulu.
test('Formal schedule: on every day of 2026 to 2028 a plan is due exactly in its window or catch-up span while none is saved, and never once one is, across three time zones', async () => {
  const shipped = loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH);
  const holidays = { UK: new Set(LSE_HOLIDAYS), US: new Set(NYSE_HOLIDAYS) };
  const isWeekday = (date: string) => weekdayOf(date) >= 1 && weekdayOf(date) <= 5;
  type Setup = { market: 'UK' | 'US'; config: PlannerConfig; instant: (date: string, minute: number) => Date; windowDateOf: (sessionDay: string) => string };
  const check = (setup: Setup) => {
    const { market, config, instant, windowDateOf } = setup;
    const key = market === 'UK' ? 'uk' : 'us';
    const [hour, minute] = (market === 'UK' ? config.schedule.ukTime : config.schedule.usTime).split(':').map(Number);
    const start = hour * 60 + minute;
    const window = config.schedule.windowMinutes;
    const open = openPlannerStore(':memory:');
    const saved = openPlannerStore(':memory:');
    const wrong: string[] = [];
    let probes = 0;
    let dueProbes = 0;
    let beyondWindow = 0;
    try {
      for (let day = Date.parse('2026-01-01T00:00:00Z'); day < Date.parse('2029-01-01T00:00:00Z'); day += DAY_MS) {
        const sessionDay = new Date(day).toISOString().slice(0, 10);
        const date = windowDateOf(sessionDay);
        const hasSession = isWeekday(sessionDay) && !holidays[market].has(sessionDay);
        const first = instant(date, start);
        const spanEnd = (market === 'UK' ? ukCatchUpEnd : usCatchUpEnd)(sessionDay);
        const windowEnd = first.getTime() + window * 60_000;
        seedScheduledPlan(saved, key, sessionDay);
        const moments = [first.getTime() - 60_000, first.getTime(), windowEnd - 60_000, windowEnd, (first.getTime() + spanEnd.getTime()) / 2, spanEnd.getTime() - 60_000, spanEnd.getTime(), spanEnd.getTime() + 60_000];
        for (const ms of moments) {
          const at = new Date(Math.floor(ms / 60_000) * 60_000);
          // A moment on another London date belongs to that date's session, read by its own iteration.
          if (londonDate(at) !== sessionDay) continue;
          const inWindow = ms >= first.getTime() && ms < windowEnd;
          const inSpan = ms >= first.getTime() && at.getTime() < spanEnd.getTime();
          const expected = hasSession && isWeekday(date) && (inWindow || inSpan);
          const label = `${market} ${config.schedule.timeZone} ${at.toISOString()}`;
          probes++;
          const actual = dueScheduledMarkets(open, config, at).includes(key);
          if (actual !== expected) wrong.push(`${label}: expected ${expected ? 'due' : 'not due'}`);
          if (actual) { dueProbes++; if (!inWindow) beyondWindow++; }
          if (dueScheduledMarkets(saved, config, at).includes(key)) wrong.push(`${label}: due with a plan saved`);
        }
      }
    } finally {
      open.close();
      saved.close();
    }
    return { wrong: wrong.slice(0, 20), probes, dueProbes, beyondWindow };
  };
  const withUs = (zone: string, time: string) => withUsWindow(shipped, zone, time);
  const withUk = (zone: string, time: string) => withUkWindow(shipped, zone, time);
  const results = {
    ukLondon: check({ market: 'UK', config: withUk('Europe/London', '07:30'), instant: atLondon, windowDateOf: date => date }),
    ukTokyo: check({ market: 'UK', config: withUk('Asia/Tokyo', '07:30'), instant: atOffset('+09:00'), windowDateOf: date => shift(date, 1) }),
    ukHonolulu: check({ market: 'UK', config: withUk('Pacific/Honolulu', '21:30'), instant: atOffset('-10:00'), windowDateOf: date => shift(date, -1) }),
    usLondon: check({ market: 'US', config: withUs('Europe/London', '14:00'), instant: atLondon, windowDateOf: date => date }),
    usTokyo: check({ market: 'US', config: withUs('Asia/Tokyo', '02:00'), instant: atOffset('+09:00'), windowDateOf: date => shift(date, 1) }),
    usHonolulu: check({ market: 'US', config: withUs('Pacific/Honolulu', '14:30'), instant: atOffset('-10:00'), windowDateOf: date => shift(date, -1) }),
  };
  for (const [name, result] of Object.entries(results)) assert.deepEqual(result.wrong, [], name);
  // A catch-up span past the window exists wherever the window starts before the exchange's last start:
  // London and Honolulu for both markets; for Tokyo only the US window, since 07:30 Tokyo is after the
  // LSE's day ends in London.
  assert.equal(results.ukLondon.beyondWindow > 0 && results.ukHonolulu.beyondWindow > 0 && results.usLondon.beyondWindow > 0
    && results.usTokyo.beyondWindow > 0 && results.usHonolulu.beyondWindow > 0, true);
  assert.equal(results.ukTokyo.beyondWindow, 0);
});
