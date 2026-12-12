import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrokerAdapter } from '../broker/adapter.ts';
import { ETORO_VENUE, etoroKey } from '../broker/adapters/etoro/venue.ts';
import { openJevStore } from '../jev/store.ts';
import { createTradingService } from '../loop/service.ts';
import { openLoopStore } from '../loop/store.ts';
import { openJournal } from '../orders/journal.ts';
import { loadPlannerConfig } from '../planner/config.ts';
import { openPlannerStore } from '../planner/store.ts';
import { loadRiskConfig } from '../risk/config.ts';
import { openRiskStore } from '../risk/store.ts';
import { tradingHours } from './calendar.ts';
import { makeDeploymentBindingRecord, verifyDeploymentBinding } from './deployment-binding.ts';
import { feedPlanningDue, feedPlanningState } from './feed-plan-schedule.ts';
import { openMarketStore } from './store.ts';
import { openTiingoStore } from './tiingo-store.ts';

// Intent (README: before London and New York open, AI analysts write the day's plan): licensed-feed planning
// starts in the same window, 09:00 to 09:30 New York, also in the weeks when New York is on daylight time and
// London is not, such as 15 March 2027, when New York opens at 13:30 London.
test('approved licensed-feed plan: scheduled US planning keeps its configured pre-open window', () => {
  const config = loadPlannerConfig();
  for (const at of ['2026-12-07T14:00:00Z', '2026-12-07T14:29:59Z', '2027-03-15T13:00:00Z', '2027-03-15T13:29:59Z']) assert.equal(feedPlanningDue(config, new Date(at)), true, at);
  for (const at of ['2026-12-07T13:59:59Z', '2026-12-25T14:00:00Z', '2027-03-15T12:59:59Z']) assert.equal(feedPlanningDue(config, new Date(at)), false, at);
});

// Intent (the missed-plan fix): a licensed-feed plan missed in its window is due from the window's start until
// 30 minutes before New York closes, which in December is 20:30 London (15:30 New York), or 17:30 London on
// the 24 Dec early close; with no decision left it is not.
test('approved licensed-feed plan: a missed scheduled US plan is due until 30 minutes before the close', () => {
  const config = loadPlannerConfig();
  for (const at of ['2026-12-07T14:30:00Z', '2026-12-09T14:42:00Z', '2026-12-09T20:29:00Z', '2026-12-24T17:29:00Z']) assert.equal(feedPlanningDue(config, new Date(at)), true, at);
  for (const at of ['2026-12-09T20:30:00Z', '2026-12-24T17:30:00Z', '2026-12-12T15:00:00Z']) assert.equal(feedPlanningDue(config, new Date(at)), false, at);
  assert.equal(feedPlanningDue(config, new Date('2026-12-09T14:42:00Z'), () => false), false);
  // Inside its own window the plan is not held back by the decisions.
  assert.equal(feedPlanningDue(config, new Date('2026-12-09T14:10:00Z'), () => false), true);
  // New York opens at 13:30 London on 15 March 2027: the window ends then and the plan is caught up.
  for (const at of ['2027-03-15T13:30:00Z', '2027-03-15T14:00:00Z']) assert.equal(feedPlanningDue(config, new Date(at)), true, at);
});

// Intent (README: before London and New York open, AI analysts write the day's plan; the missed-plan fix: a
// plan missed in its window is caught up until 30 minutes before the close): on 15 March 2027, when New York
// opens at 13:30 London, a check at 13:29:50 London whose broker read returns at 13:30:05, or whose feed
// snapshots take until 13:30:01, still starts the day's plan as a catch-up, since the span runs on past the
// window; one whose snapshots finish at 13:29:59 starts it in the window. In each, the planner's first read of
// the clock gives the moment it started even once the clock has passed the open, while its later reads stay
// live. The feed data is generated and the planner is a stand-in, so no feed or model account is reached.
test('approved licensed-feed plan: a scheduled US plan whose broker read or feed snapshots reach the 13:30 London open on 15 Mar 2027 is caught up, and one ready before it starts in the window', async t => {
  const daily: { fromDate: string; open: number; high: number; low: number; close: number; volume: number }[] = [];
  for (let day = Date.parse('2027-03-12T00:00:00Z'); daily.length < 300; day -= 86_400_000) {
    const date = new Date(day).toISOString().slice(0, 10);
    if (tradingHours('US', date)) daily.push({ fromDate: `${date}T00:00:00.000Z`, open: 99, high: 102, low: 98, close: 100, volume: 5000 });
  }
  // Twenty sessions before New York's clocks change on 14 March 2027, so each is five hours behind UTC.
  const bars = [];
  let sessions = 0;
  for (let day = Date.parse('2027-03-12T00:00:00Z'); sessions < 20; day -= 86_400_000) {
    const hours = tradingHours('US', new Date(day).toISOString().slice(0, 10));
    if (!hours) continue;
    sessions++;
    for (let minute = hours.open; minute < hours.close; minute += 5) bars.push({ fromDate: new Date(day + (minute + 300) * 60_000).toISOString(), open: 100, high: 102, low: 99, close: 101, volume: 500 });
  }
  const instrument = etoroKey(987654321);
  const binding = verifyDeploymentBinding(makeDeploymentBindingRecord('anthropic-api', 'personal', 'generated-key', 'Generated account proof'), 'generated-key');

  const PAST_OPEN = '2027-03-15T13:30:01.000Z';
  // The last case is admitted before the 19:30 London catch-up cutoff (15:30 New York) and its snapshots end
  // after it, so no plan starts; the one before it has the AI pause switched on as its snapshots finish.
  const cases = [
    { startAt: '2027-03-15T13:29:50.000Z', readReturnsAt: null, builtAt: '2027-03-15T13:30:01.000Z', runs: 1, pause: false },
    { startAt: '2027-03-15T13:29:50.000Z', readReturnsAt: null, builtAt: '2027-03-15T13:29:59.000Z', runs: 1, pause: false },
    { startAt: '2027-03-15T13:29:50.000Z', readReturnsAt: '2027-03-15T13:30:05.000Z', builtAt: null, runs: 1, pause: false },
    { startAt: '2027-03-15T13:29:50.000Z', readReturnsAt: null, builtAt: '2027-03-15T13:29:59.000Z', runs: 0, pause: true },
    { startAt: '2027-03-15T19:29:50.000Z', readReturnsAt: null, builtAt: '2027-03-15T19:30:01.000Z', runs: 0, pause: false },
  ] as const;
  for (const { startAt, readReturnsAt, builtAt, runs, pause } of cases) {
    const dir = mkdtempSync(join(tmpdir(), 'feed-plan-entry-'));
    let nowMs = Date.parse(startAt);
    const readAt = new Date(nowMs - 5_000).toISOString();
    const feed = openTiingoStore(':memory:');
    feed.putBars({ symbol: 'ACME', interval: 'daily', source: 'tiingo', askedAt: readAt, bars: daily }, readAt);
    feed.putBars({ symbol: 'ACME', interval: '5min', source: 'tiingo', askedAt: readAt, bars }, readAt);
    feed.putPrice({ symbol: 'ACME', source: 'tiingo', at: readAt, price: 101 }, readAt);
    feed.putNews('ACME', [], readAt);
    const plannerStore = openPlannerStore(join(dir, 'planner.sqlite'));
    const loopStore = openLoopStore(join(dir, 'loop.sqlite'));
    const stores = [feed, loopStore, plannerStore, openRiskStore(join(dir, 'risk.sqlite')), openMarketStore(join(dir, 'market.sqlite')), openJournal(join(dir, 'orders.sqlite'), () => new Date(nowMs)), openJevStore(join(dir, 'jev.sqlite'))] as const;
    const [, , , riskStore, marketStore, journal, jevStore] = stores;
    // The lookup for a saved scheduled plan comes just before the plan is dispatched; the next feed read is
    // the plan's own snapshot, which here finishes at builtAt.
    let armed = false;
    const latestFeedPlanEntry = plannerStore.latestFeedPlanEntry;
    plannerStore.latestFeedPlanEntry = (...args) => { if (args[4] === 'scheduled') armed = true; return latestFeedPlanEntry(...args); };
    const snapshotBars = feed.snapshotBars;
    feed.snapshotBars = (...args) => { if (armed && builtAt) { nowMs = Date.parse(builtAt); armed = false; if (pause) service.setKillSwitch(true, 'while snapshots build'); } return snapshotBars(...args); };
    let plannerRuns = 0;
    let plannerReads: string[] = [];
    const broker: BrokerAdapter = {
      ...ETORO_VENUE,
      async portfolio() { if (readReturnsAt) nowMs = Date.parse(readReturnsAt); return { cashCents: 1_000_000, heldOrders: [], positions: [] }; },
      async eligibility(symbols) { return symbols.map(symbol => ({ symbol, instrument, canOpen: true, canClose: true, allowOpenPosition: true, allowEntryOrders: true, fractionalUnits: true, maxUnits: 10000, minimumCents: 1000, allowedOrderQuantityType: 'All', unitsQuantityType: 'Fractional' })); },
      async open() { throw new Error('unexpected order'); },
      async lookupOpen() { return { state: 'unknown' }; },
      async close() { throw new Error('unexpected close'); },
      async lookupClose() { return { state: 'unknown' }; },
      async closedPositions() { return []; },
      async cancel() { return { accepted: true }; },
      async editStops() { return { accepted: true }; },
      async search() { return [{ instrumentId: 987654321, symbol: 'ACME', displayName: 'Generated', exchangeId: 1, isCurrentlyTradable: false, currentRate: 101 }]; },
      async instruments() { return [{ instrumentId: 987654321, symbol: 'ACME' }]; },
      async rates() { return [{ instrumentId: 987654321, ask: 101.2, bid: 101, lastExecution: 101.1, date: new Date(nowMs - 5_000).toISOString() }]; },
      async candles() { return { bars: [], rejected: 0 }; },
    };
    const service: ReturnType<typeof createTradingService> = createTradingService({ broker, riskStore, marketStore, journal, jevStore, plannerStore, loopStore,
      riskConfig: loadRiskConfig(), plannerConfig: { ...loadPlannerConfig(), mode: 'jev-only' },
      finnhub: null, edgar: null, jevScreener: null, stocks: [{ symbol: 'ACME', market: 'US', cik: 123456 }],
      haltFile: join(dir, 'HALT'), clock: { now: () => nowMs, sleep: async () => {} }, readGbpUsdRate: async () => 1.25,
      feedPolicy: { source: 'tiingo', generation: 'generation-a' },
      feedPlanning: { store: feed, plans: plannerStore, binding },
      // The stand-in planner reaches the clock after the open, as a slow start would, and reads it twice.
      runPlanner: async options => {
        plannerRuns++;
        nowMs = Date.parse(PAST_OPEN);
        plannerReads = [options.now!().toISOString(), options.now!().toISOString()];
        throw new Error('The stand-in planner writes no plan');
      },
    });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    try {
      await service.tick();
      await service.flush();
      const label = `${startAt}: ${readReturnsAt ? `read returns ${readReturnsAt}` : `snapshots built ${builtAt}`}${pause ? ', paused' : ''}`;
      assert.equal(plannerRuns, runs, label);
      assert.deepEqual(plannerReads, runs ? [builtAt ?? readReturnsAt, PAST_OPEN] : [], label);
      const summaries = loopStore.events(50).map(event => event.summary);
      const count = (match: (summary: string) => boolean) => summaries.filter(match).length;
      assert.equal(count(summary => summary === 'US plan not started: past its catch-up cutoff or last decision'), runs || pause ? 0 : 1, label);
      assert.equal(count(summary => summary.startsWith('US plan not started: planner paused')), pause ? 1 : 0, label);
      // A catch-up is named only when the plan starts after its window: every case but the in-window one.
      assert.equal(count(summary => summary.startsWith('Catching up the US plan')), runs && builtAt !== '2027-03-15T13:29:59.000Z' ? 1 : 0, label);
    } finally {
      await service.stop();
      for (const store of stores) store.close();
    }
  }
});

// Intent: an open window is judged by the window rule alone. At 00:10 London on Monday 7 Dec with a 00:00
// window, London is on Monday but New York is still on Sunday, which has no session: the window is open
// with no plan due, not a missed one.
test('approved licensed-feed plan: a window still open while New York is on a closed day is not read as a missed plan', () => {
  const config = loadPlannerConfig();
  const midnight = { ...config, schedule: { ...config.schedule, usTime: '00:00', timeZone: 'Europe/London' } };
  assert.equal(feedPlanningState(midnight, new Date('2026-12-07T00:10:00Z')), null);
  assert.equal(feedPlanningState(midnight, new Date('2026-12-07T00:40:00Z')), 'catch-up');
});
