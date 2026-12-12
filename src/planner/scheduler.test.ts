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
import { dueScheduledMarkets, nextScheduledPlan, scheduledPlansDue } from './scheduler.ts';
import { seedScheduledPlan } from './test-plans.ts';
import { TIINGO_PRODUCTS } from '../market/clearance.ts';
import { scheduledFeedState } from '../market/feed-plan-schedule.ts';
import { londonDate } from '../risk/store.ts';
import { decisionAhead } from '../schedule/config.ts';
import { parseCron } from '../schedule/cron.ts';
import { LSE_HALF_DAYS, LSE_HOLIDAYS } from '../market/test-lse-days.ts';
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

// The first moment a missed plan is no longer caught up: 30 minutes before the session ends, read in the
// exchange's own zone. The LSE closes 16:30 London, 12:30 on a half day; NYSE 16:00 New York, 13:00 on an
// early close.
const MARGIN = 30;
const ukCatchUpEnd = (sessionDay: string) => atLondon(sessionDay, (LSE_HALF_DAYS.includes(sessionDay) ? 12 * 60 + 30 : 16 * 60 + 30) - MARGIN);
const usCatchUpEnd = (sessionDay: string) => atNewYork(sessionDay, (NYSE_EARLY_CLOSES.includes(sessionDay) ? 13 * 60 : 16 * 60) - MARGIN);

// Intent (README: before London and New York open, AI analysts write the day's plan): the shipped US plan
// starts before New York opens on every NYSE trading day, including the weeks when New York and London
// change their clocks on different dates.
// Rule: the scheduled US plan is due exactly when all of these hold: the time is at or after its window's
// start on a Monday to Friday of the window's own clock (New York's under the shipped "market" setting, else
// the zone set) and either inside the window or before the catch-up span ends, 30 minutes before NYSE
// closes, NYSE opens on the London date the plan is saved under, early closes included, and no scheduled US
// plan is saved yet for that date. It is never due when NYSE does not open that date: a weekend or an NYSE
// holiday. Every case here starts with no plan saved; the tests above show a saved plan stops a second one.
test('Formal schedule: across every day of 2026 to 2028 the US plan is due exactly in its window or catch-up span on NYSE\'s published trading days, for the shipped New York window and for a London, Tokyo or Honolulu window', async () => {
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
          const expected = weekdayOf(date) >= 1 && weekdayOf(date) <= 5 && nyseOpens(sessionDay) && localMinute >= start && (localMinute < end || at < usCatchUpEnd(sessionDay));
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

    // Three of the four minutes read each day are in the window or the catch-up span that follows it.
    // 782 weekdays less 29 holidays leave 753 trading days, 5 of them early closes.
    // The shipped window, 09:00 to 09:30 New York, on New York's date, which is London's at that hour.
    const newYork = check(shipped, atNewYork, date => date);
    assert.deepEqual(newYork, { wrong: [], due: 753 * 3, earlyClosesDue: 5 * 3 });

    // On the trading days when New York is on daylight time and London is not, New York opens at 13:30
    // London. The plan is due from 13:00 London, and the window ending at the open leaves it due as a
    // catch-up at 13:30 until the span ends. The two tables above give 20 weekdays in 2026, 15 in 2027 and 15
    // in 2028; Good Friday, 26 March 2027, is an NYSE holiday, leaving 49.
    const gapWeeks = { wrong: [] as string[], days: 0 };
    for (let day = Date.parse('2026-01-01T00:00:00Z'); day < Date.parse('2029-01-01T00:00:00Z'); day += DAY_MS) {
      const date = new Date(day).toISOString().slice(0, 10);
      if (!nyseOpens(date) || !inSummer(NEW_YORK_SUMMER, date) || inSummer(LONDON_SUMMER, date)) continue;
      gapWeeks.days++;
      if (dueScheduledMarkets(store, shipped, atLondon(date, 13 * 60 - 1)).includes('us')) gapWeeks.wrong.push(`${date}: due before its 13:00 London window`);
      if (!dueScheduledMarkets(store, shipped, atLondon(date, 13 * 60)).includes('us')) gapWeeks.wrong.push(`${date}: not due at 13:00 London`);
      if (!dueScheduledMarkets(store, shipped, atLondon(date, 13 * 60 + 30)).includes('us')) gapWeeks.wrong.push(`${date}: not caught up at the 13:30 London open`);
    }
    assert.deepEqual(gapWeeks, { wrong: [], days: 49 });

    // A window set in London time reads London's clock all year.
    const london = check(withUsWindow(shipped, 'Europe/London', '14:00'), atLondon, date => date);
    assert.deepEqual(london, { wrong: [], due: 753 * 3, earlyClosesDue: 5 * 3 });

    // Tokyo keeps +09:00 all year, so 01:59 to 02:30 there is 16:59 to 17:30 UTC on the day before, the
    // London date. 782 Tokyo weekdays less 156 Mondays, whose London date is a Sunday, and the 20 holidays
    // falling Monday to Thursday leave 606, 2 of them early closes (24 Dec 2026, 3 Jul 2028). On those two the
    // first minute after the window, 17:30 UTC, is not before the catch-up span's end (17:30 UTC on
    // 24 Dec 2026, 16:30 UTC on 3 Jul 2028, when London is on BST and reads 18:30 against a 17:30 cutoff),
    // so it is outside both and the day loses that probe.
    const tokyo = check(withUsWindow(shipped, 'Asia/Tokyo', '02:00'), atOffset('+09:00'), date => shift(date, -1));
    assert.deepEqual(tokyo, { wrong: [], due: 606 * 3 - 2, earlyClosesDue: 2 * 3 - 2 });

    // Honolulu keeps -10:00 all year, so 14:29 to 15:00 there is 00:29 to 01:00 UTC on the day after, the
    // London date, while New York's date is still Honolulu's. 782 Honolulu weekdays less 157 Fridays, whose
    // London date is a Saturday, and the 13 holidays falling Tuesday to Friday leave 612, 4 of them early
    // closes.
    const honolulu = check(withUsWindow(shipped, 'Pacific/Honolulu', '14:30'), atOffset('-10:00'), date => shift(date, 1));
    assert.deepEqual(honolulu, { wrong: [], due: 612 * 3, earlyClosesDue: 4 * 3 });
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

// Intent (the missed-plan fix): a plan whose window passed while the engine was stopped is built on the first
// check after it, once; one the session no longer has time to use is not.
test('Spec catch-up: the 9 Dec 2026 restart at 14:42 London finds the US plan due, and a saved one stops it', async () => {
  await withStore(async store => {
    const config = loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH);
    const restart = new Date('2026-12-09T14:42:00.000Z');
    assert.deepEqual(scheduledPlansDue(store, config, restart).map(plan => [plan.market, plan.catchUp, plan.windowStart.toISOString()]),
      [['uk', true, '2026-12-09T07:30:00.000Z'], ['us', true, '2026-12-09T14:00:00.000Z']]);
    assert.deepEqual(dueScheduledMarkets(store, config, new Date('2026-12-09T20:29:00.000Z')), ['us']);
    assert.deepEqual(dueScheduledMarkets(store, config, new Date('2026-12-09T20:30:00.000Z')), []);
    seedScheduledPlan(store, 'us', '2026-12-09');
    assert.deepEqual(dueScheduledMarkets(store, config, restart), ['uk']);
  });
});

// Intent (the missed-plan fix): under a cron decision schedule a catch-up starts only while a decision is
// still ahead in the session; the plan in its own window is not held back.
test('Spec catch-up: under a cron decision schedule a catch-up waits for a decision still ahead', async () => {
  await withStore(store => {
    const config = loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH);
    // New York decides at 11:00 and 15:00 New York time: 16:00 and 20:00 London in December.
    const ahead = (market: 'uk' | 'us', sessionDay: string, at: Date) => decisionAhead({ mode: 'cron', cron: '0 11,15 * * 1-5', timeZone: 'market' }, parseCron('0 11,15 * * 1-5'), market === 'uk' ? 'UK' : 'US', sessionDay, at);
    assert.deepEqual(dueScheduledMarkets(store, config, new Date('2026-12-09T19:59:00.000Z'), ahead), ['us']);
    assert.deepEqual(dueScheduledMarkets(store, config, new Date('2026-12-09T20:01:00.000Z'), ahead), []);
    assert.deepEqual(dueScheduledMarkets(store, config, new Date('2026-12-09T14:10:00.000Z'), ahead), ['uk', 'us']);
    // The LSE's decisions are 11:00 and 15:00 London: at 15:30 none is left, though 30 minutes of its
    // catch-up span remain, while New York's 16:00 London decision is still ahead.
    assert.deepEqual(dueScheduledMarkets(store, config, new Date('2026-12-09T15:30:00.000Z'), ahead), ['us']);
    // A decision at the very moment is not ahead: at 20:00 London New York's last fire is now, not next.
    assert.deepEqual(dueScheduledMarkets(store, config, new Date('2026-12-09T20:00:00.000Z'), ahead), []);
    assert.deepEqual(nextScheduledPlan(store, config, new Date('2026-12-09T19:59:00Z'), { decisionAhead: ahead }), { market: 'us', at: null });
    assert.deepEqual(nextScheduledPlan(store, config, new Date('2026-12-09T20:00:00Z'), { decisionAhead: ahead }), { market: 'uk', at: '2026-12-10T07:30:00.000Z' });
    // In its own window a plan is due whatever the decisions.
    assert.deepEqual(dueScheduledMarkets(store, config, new Date('2026-12-09T07:35:00.000Z'), () => false), ['uk']);
  });
});

// Intent: the status line must name the time the scheduler will really plan, even when the markets change clocks on different days.
test('the next plan agrees with every half hour of the 2026–2028 schedule', async () => {
  await withStore(store => {
    const shipped = loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH);
    const start = Date.UTC(2026, 0, 1);
    const end = Date.UTC(2029, 0, 1);
    const step = 30 * 60_000;
    for (const config of [shipped, withUsWindow(shipped, 'Europe/London', '14:00')]) {
      let next: { market: string; at: string } | undefined;
      for (let ms = end + 7 * DAY_MS; ms >= start; ms -= step) {
        const at = new Date(ms);
        const due = scheduledPlansDue(store, config, at);
        const window = due.find(plan => !plan.catchUp);
        if (window) next = { market: window.market, at: at.toISOString() };
        if (ms >= end) continue;
        const expected = due.length ? { market: due[0].market, at: null } : next;
        assert.deepEqual(nextScheduledPlan(store, config, at), expected, `${config.schedule.timeZone} ${at.toISOString()}`);
      }
    }
  });
});

test('Overview distinguishes a future window, a plan due now and a saved plan', async () => {
  await withStore(store => {
    const config = loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH);
    const next = (at: string) => nextScheduledPlan(store, config, new Date(at));
    assert.deepEqual(next('2026-12-08T07:29:59.999Z'), { market: 'uk', at: '2026-12-08T07:30:00.000Z' });
    assert.deepEqual(next('2026-12-08T07:30:00Z'), { market: 'uk', at: null });
    assert.deepEqual(next('2026-12-08T07:45:00Z'), { market: 'uk', at: null });
    assert.deepEqual(next('2026-12-08T08:10:00Z'), { market: 'uk', at: null });
    seedScheduledPlan(store, 'uk', '2026-12-08');
    assert.deepEqual(next('2026-12-08T08:10:00Z'), { market: 'us', at: '2026-12-08T14:00:00.000Z' });
    seedScheduledPlan(store, 'us', '2026-12-08');
    assert.deepEqual(next('2026-12-08T14:10:00Z'), { market: 'uk', at: '2026-12-09T07:30:00.000Z' });

    // An 18:50 New York window spans two London dates with separate saved plans.
    const late = withUsWindow(config, 'market', '18:50');
    assert.deepEqual(nextScheduledPlan(store, late, new Date('2026-12-08T23:55:00Z')), { market: 'us', at: '2026-12-09T00:00:00.000Z' });
    assert.deepEqual(nextScheduledPlan(store, late, new Date('2026-12-09T00:05:00Z')), { market: 'us', at: null });
  });
});

test('licensed windows follow New York and only a matching scheduled feed plan settles the London date', async () => {
  await withStore(store => {
    const config = withUsWindow(loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH), 'Europe/London', '00:00');
    const feed = (at: Date) => scheduledFeedState(config, at, store, 'active', ['AAPL']);
    const next = (at: string) => nextScheduledPlan(store, config, new Date(at), { feed });
    // Monday in London is still Sunday in New York. Saturday in London is still Friday there.
    assert.deepEqual(next('2026-12-07T00:10:00Z'), { market: 'us', at: '2026-12-08T00:00:00.000Z' });
    assert.deepEqual(next('2026-12-07T00:40:00Z'), { market: 'us', at: null });
    assert.deepEqual(next('2026-12-11T23:59:00Z'), { market: 'us', at: '2026-12-12T00:00:00.000Z' });
    seedScheduledPlan(store, 'us', '2026-12-08');
    const base = store.latestPlan('2026-12-08', 'us')!;
    const plan = { ...base, generatedAt: '2026-12-08T00:01:00Z',
      marketProvenance: { source: 'tiingo', generation: 'active', datasets: ['daily-bars', 'five-minute-bars', 'latest-price', 'company-news'], products: TIINGO_PRODUCTS } } as const;
    const stocks = { AAPL: { symbol: 'AAPL', rating: 'Hold', conviction: 0.5, thesis: 'Hold', entryCondition: 'none', invalidation: '', positionSharePct: 0 } } as const;
    store.savePlan(plan);
    store.savePlan({ ...plan, stocks, trigger: 'manual' });
    store.savePlan({ ...plan, stocks, marketProvenance: { ...plan.marketProvenance, generation: 'other' } });
    assert.deepEqual(next('2026-12-08T00:10:00Z'), { market: 'us', at: null });
    store.savePlan({ ...plan, stocks });
    assert.deepEqual(next('2026-12-08T00:00:00Z'), { market: 'us', at: null });
    assert.deepEqual(next('2026-12-08T00:10:00Z'), { market: 'us', at: '2026-12-09T00:00:00.000Z' });
  });
});
