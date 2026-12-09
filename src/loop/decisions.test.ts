// Intent: the captain's ask that buys are decided only when the user's cron schedule says, on closed
// eToro candles in regular hours, and never on one stock more than once an hour, whatever the cron
// says (a guard against eToro's ban on scalping, UK terms clause 23.1(e)). A seeded property test
// runs the decision gate on every 30-second check of generated weeks under generated crons, with
// restarts and candles read late or never, and checks each decision against those rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMarketStore } from '../market/store.ts';
import { random } from '../risk/test-inputs.ts';
import { zoneFor } from '../schedule/config.ts';
import { fireTimes, parseCron } from '../schedule/cron.ts';
import type { Market } from '../watchlist.ts';
import { closedBarRead, decisionGate } from './decisions.ts';
import type { LastDecision } from './decisions.ts';

const MINUTE = 60_000;
const CHECK_MS = 30_000;
const CASES = 30;
// Monday 7 to Sunday 13 December 2026, when London is on GMT and New York on EST (UTC-5).
const START = Date.parse('2026-12-07T07:00:00Z');
const END = Date.parse('2026-12-13T23:00:00Z');
// Regular hours in UTC that week: London 08:00-16:30, New York 14:30-21:00. A decision needs the
// session's first 5-minute candle closed, so none before 08:05 or 14:35.
const HOURS: Record<Market, { first: number; close: number }> = { UK: { first: 8 * 60 + 5, close: 16 * 60 + 30 }, US: { first: 14 * 60 + 35, close: 21 * 60 } };

function generatedCron(rand: () => number): string {
  const pick = <T>(items: readonly T[]) => items[Math.floor(rand() * items.length)];
  const minutes = pick([
    () => String(Math.floor(rand() * 60)),
    () => [...new Set([0, 1, 2].map(() => Math.floor(rand() * 12) * 5))].sort((a, b) => a - b).join(','),
    () => `*/${pick([10, 15, 20, 30])}`,
    () => '*',
  ])();
  const from = 6 + Math.floor(rand() * 12);
  const hours = pick([() => `${from}-${Math.min(23, from + 1 + Math.floor(rand() * 8))}`, () => `${from},${Math.min(23, from + 1 + Math.floor(rand() * 6))}`, () => '*']);
  return `${minutes} ${hours()} * * ${pick(['1-5', '*', '2,4'])}`;
}

test(`Formal verification (property test, ${CASES} generated crons over one week of 30-second checks, mulberry32 seeds 1001 to ${1000 + CASES}): a stock is decided at most once an hour, once per fire, on a closed candle of regular hours`, () => {
  let decided = 0;
  let waitedOnCandles = 0;
  for (let index = 1; index <= CASES; index++) {
    const rand = random(1000 + index);
    const cron = generatedCron(rand);
    const market: Market = rand() < 0.5 ? 'UK' : 'US';
    const timeZone = rand() < 0.7 ? 'market' : 'Europe/London';
    const schedule = { mode: 'cron' as const, cron, timeZone };
    const parsed = parseCron(cron);
    // Checks with no fire due cannot decide, so the run skips from each such check to the next fire.
    const fires = fireTimes(parsed, zoneFor(schedule, market), START, END);
    const nextCheckFrom = (ms: number) => {
      const fire = fires.find(at => at > ms);
      return fire === undefined ? END + CHECK_MS : START + Math.ceil((fire - START) / CHECK_MS) * CHECK_MS - CHECK_MS;
    };
    // When the finished version of each 5-minute candle is first read: soon after it ends, late, or never.
    const readAt = new Map<number, number>();
    const finishedRead = (barEnd: number) => {
      if (!readAt.has(barEnd)) {
        const roll = rand();
        readAt.set(barEnd, roll < 0.1 ? Infinity : barEnd + Math.floor(roll * roll * 20 * MINUTE));
      }
      return readAt.get(barEnd)!;
    };
    let last: LastDecision | null = null;
    const decisions: { at: number; fire: number }[] = [];
    for (let now = START; now <= END; now += CHECK_MS) {
      // Now and then the engine is stopped for up to two hours, as across a restart.
      if (rand() < 0.0005) now += Math.floor(rand() * 240) * CHECK_MS;
      const gate = decisionGate({ schedule, cron: parsed, market, now: new Date(now), last, barFinished: barEnd => finishedRead(barEnd.getTime()) <= now });
      if (!gate.decide) {
        if (gate.waiting?.startsWith('the 5-minute bar')) waitedOnCandles += 1;
        if (gate.fireAt === null) now = nextCheckFrom(now);
        continue;
      }
      const fire = Date.parse(gate.fireAt);
      const label = `${cron} (${timeZone}, ${market}) at ${new Date(now).toISOString()}`;
      const previous = decisions[decisions.length - 1];
      if (previous) {
        assert.ok(now - previous.at >= 60 * MINUTE, `${label}: decided again ${(now - previous.at) / MINUTE} minutes after the last`);
        assert.ok(fire > previous.fire, `${label}: fire ${gate.fireAt} decided twice`);
      }
      assert.ok(fire <= now && now - fire <= 15 * MINUTE, `${label}: fire ${gate.fireAt} is not due`);
      const day = new Date(fire).getUTCDay();
      const minute = new Date(fire).getUTCHours() * 60 + new Date(fire).getUTCMinutes();
      assert.ok(day >= 1 && day <= 5 && minute >= HOURS[market].first && minute < HOURS[market].close, `${label}: fire ${gate.fireAt} is outside ${market} regular hours`);
      // The candle decided on is the 5-minute one ending at or just before the fire, read finished.
      assert.equal(gate.barEnd.getTime(), fire - (fire % (5 * MINUTE)), label);
      assert.ok(finishedRead(gate.barEnd.getTime()) <= now, `${label}: candle ending ${gate.barEnd.toISOString()} not read finished`);
      decisions.push({ at: now, fire });
      last = { fireAt: gate.fireAt, decidedAt: new Date(now).toISOString() };
      decided += 1;
    }
  }
  // The generated weeks reach decisions and waits on unfinished candles.
  assert.ok(decided > 300 && waitedOnCandles > 300, JSON.stringify({ decided, waitedOnCandles }));
});

// The property test above stands in for the store's read; this one reads the real market store. eToro
// lists the bar still forming, so a 15:55 bar read at 15:58:30 is not the bar that closed at 16:00.
test('Spec closed bar: the bar ending at a fire counts as closed only once a read sent after its end is stored', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-decisions-'));
  const store = openMarketStore(join(dir, 'market.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const fire = new Date('2026-12-07T16:00:00.000Z');
  const forming = { fromDate: '2026-12-07T15:55:00Z', open: 205.1, high: 205.6, low: 204.9, close: 205.3, volume: 120_000 };
  store.putCandles(1001, 'FiveMinutes', [forming], '2026-12-07T15:58:30.400Z', '2026-12-07T15:58:30.000Z');
  assert.equal(closedBarRead(store, 1001, fire, new Date('2026-12-07T16:00:20.000Z')), false);
  store.putCandles(1001, 'FiveMinutes', [{ ...forming, high: 205.8, close: 205.7, volume: 210_000 }], '2026-12-07T16:00:15.300Z', '2026-12-07T16:00:15.000Z');
  assert.equal(closedBarRead(store, 1001, fire, new Date('2026-12-07T16:00:10.000Z')), false, 'not yet stored at 16:00:10');
  assert.equal(closedBarRead(store, 1001, fire, new Date('2026-12-07T16:00:20.000Z')), true);
});
