// Intent: the captain's ask that brakes hold whatever the decision schedule says - one order per stock
// an hour, no re-entry for 4 hours after a close, three stop-loss exits in a day end buys, and no own
// close within 60 minutes of the open - so the engine cannot trade often enough for eToro's ban on
// scalping (UK terms, clause 23.1(e)) to catch it. A seeded property test drives the real risk engine
// through generated weeks of buys, the app's own closes and eToro's stop and target closes, and checks
// each verdict against the rules worked out here from the timeline itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { CloseRecord } from './brakes.ts';
import type { HeldPosition } from './engine.ts';
import { londonDate } from './store.ts';
import { engineFor, nthStock, random } from './test-inputs.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const STOCKS = 3;
const STEPS = 80;
const SEEDS = 60;
// Weekdays of 7 to 18 December 2026; New York's regular hours are 14:30 to 21:00 UTC then.
const DAYS = ['07', '08', '09', '10', '11', '14', '15', '16', '17', '18'].map(day => Date.parse(`2026-12-${day}T14:35:00Z`));
const SESSION_END = 6 * HOUR + 20 * MINUTE;
const iso = (ms: number) => new Date(ms).toISOString();

interface Holding { position: HeldPosition; openedAt: number }

interface Close { at: number; exit: CloseRecord['exit']; knownAt: number }

// What the rules say of an order of the stock at `at`, from the timeline's own records. eToro's own
// closes count once its history gives their time: until then the stock's buys are held as untimed,
// and a stop-loss exit counts toward the day's three once it is known to be one.
function brakeOracle(at: number, kind: 'buy' | 'close', orders: number[], closes: Close[], allCloses: Close[], openedAt: number | null, historyReadable = true) {
  const reasons: string[] = [];
  if (orders.some(order => order <= at && at - order < HOUR)) reasons.push('order within an hour');
  if (kind === 'buy') {
    if (!historyReadable) reasons.push('history unreadable');
    if (closes.some(close => close.at <= at && at - close.at < 4 * HOUR)) reasons.push('close within 4 hours');
    if (closes.some(close => close.exit !== 'app' && close.at <= at && close.knownAt > at)) reasons.push('close not yet timed');
    const day = londonDate(new Date(at));
    if (allCloses.filter(close => close.exit === 'stop-loss' && close.knownAt <= at && londonDate(new Date(close.at)) === day).length >= 3) reasons.push('three stop-loss exits today');
  } else if (openedAt !== null && at - openedAt < HOUR) reasons.push('opened within an hour');
  return reasons;
}

test(`Formal verification (property test, ${SEEDS} generated weeks of up to ${STEPS} steps, mulberry32 seeds 1 to ${SEEDS}): no buy or own close the engine approves breaks a brake, and each brake block names one that holds`, t => {
  const counts = { buys: 0, closes: 0, braked: 0, venueCloses: 0, lateFills: 0, untimed: 0, unreadable: 0 };
  for (let seed = 1; seed <= SEEDS; seed++) {
    const rand = random(seed);
    const engineClock = { now: new Date(DAYS[0]) };
    const { engine } = engineFor(t, engineClock);
    const clock = { day: 0, ms: DAYS[0] };
    const orders = new Map<number, number[]>();
    const closes = new Map<number, Close[]>();
    const allCloses: Close[] = [];
    const held = new Map<number, Holding>();
    // Each close with when the journal first knows its time: the app's own closes once their fill is
    // read, up to 3 hours later; eToro's own closes mostly at once, some only once its history lists
    // them, up to 6 hours later, as eToro reports the position closed before its history does.
    const history: { instrument: CloseRecord['instrument']; record: CloseRecord; knownAt: number }[] = [];
    for (let step = 0; step < STEPS; step++) {
      // Steps a minute to 90 minutes apart, bunched so that many fall inside each brake's span.
      clock.ms += Math.ceil(rand() ** 2 * 90) * MINUTE;
      if (clock.ms > DAYS[clock.day] + SESSION_END) {
        clock.day += 1;
        if (clock.day >= DAYS.length) break;
        clock.ms = DAYS[clock.day] + Math.floor(rand() * 60) * MINUTE;
      }
      const now = clock.ms;
      const i = Math.floor(rand() * STOCKS);
      const { proposal, input } = nthStock(i);
      const stockOrders = orders.get(i) ?? [];
      const stockCloses = closes.get(i) ?? [];
      const holding = held.get(i);
      const recordClose = (at: number, exit: CloseRecord['exit']) => {
        const knownAt = exit === 'app' ? at + Math.floor(rand() * 180) * MINUTE : rand() < 0.3 ? at + Math.ceil(rand() * 360) * MINUTE : at;
        stockCloses.push({ at, exit, knownAt });
        allCloses.push({ at, exit, knownAt });
        history.push({ instrument: proposal.instrument, record: { instrument: proposal.instrument, at: iso(at), exit }, knownAt });
        closes.set(i, stockCloses);
        held.delete(i);
      };
      engineClock.now = new Date(now);
      const action = rand();
      if (!holding) {
        if (action < 0.75) {
          input.account = { ...input.account, at: iso(now - 20_000), positions: [...held.values()].map(item => item.position) };
          input.stock = { ...input.stock, quote: { ...input.stock.quote!, at: iso(now - 30_000) }, chartScreenedAt: iso(now - 3 * MINUTE) };
          input.plan = { ...input.plan!, date: londonDate(new Date(now)) };
          // Now and then the journal's history cannot be read.
          const readable = rand() >= 0.05;
          if (!readable) counts.unreadable += 1;
          const untimed = history.filter(item => item.record.exit !== 'app' && item.knownAt > now).map(item => item.instrument);
          if (untimed.includes(proposal.instrument)) counts.untimed += 1;
          input.history = readable
            ? { closes: history.filter(item => item.knownAt <= now).map(item => item.record), closedUntimed: untimed }
            : { closes: null as unknown as CloseRecord[], closedUntimed: [] };
          const expected = brakeOracle(now, 'buy', stockOrders, stockCloses, allCloses, null, readable);
          const verdict = engine.check(proposal, input);
          if (verdict.approved) {
            assert.deepEqual(expected, [], `seed ${seed}: buy of T${i} approved at ${iso(now)}`);
            counts.buys += 1;
            stockOrders.push(now);
            orders.set(i, stockOrders);
            // Some approved buys never fill, as when eToro rejects the order, so no position opens; some
            // wait for the market and fill up to two and a half hours after their approval.
            const fill = rand();
            const late = fill >= 0.55;
            if (late) counts.lateFills += 1;
            if (fill < 0.8) held.set(i, { position: { positionId: seed * 1000 + step, instrument: proposal.instrument, symbol: proposal.symbol, valueCents: proposal.notionalCents },
              openedAt: late ? now + Math.ceil(rand() * 150) * MINUTE : now + 2_000 });
          } else if (verdict.gate === 9) {
            assert.notDeepEqual(expected, [], `seed ${seed}: buy of T${i} braked at ${iso(now)}: ${verdict.reason}`);
            counts.braked += 1;
          }
        }
      } else if (now < holding.openedAt) {
        // The buy has not filled yet, so there is no position to close.
      } else if (action < 0.55) {
        const market = { instrument: proposal.instrument, exchangeOpen: true, currentlyTradable: true };
        const expected = brakeOracle(now, 'close', stockOrders, stockCloses, allCloses, holding.openedAt);
        const verdict = engine.checkClose(holding.position, market, iso(holding.openedAt));
        if (verdict.approved) {
          assert.deepEqual(expected, [], `seed ${seed}: own close of T${i} approved at ${iso(now)}`);
          counts.closes += 1;
          stockOrders.push(now);
          orders.set(i, stockOrders);
          recordClose(now + 3_000, 'app');
        } else if (verdict.gate === 9) {
          assert.notDeepEqual(expected, [], `seed ${seed}: own close of T${i} braked at ${iso(now)}: ${verdict.reason}`);
          counts.braked += 1;
        }
      } else {
        // eToro's own stop or target closes the position; no brake applies to it.
        recordClose(now, rand() < 0.6 ? 'stop-loss' : 'take-profit');
        counts.venueCloses += 1;
      }
    }
  }
  t.diagnostic(JSON.stringify(counts));
  // The timelines reach every rule: approvals, brake blocks and eToro's own closes.
  assert.ok(counts.buys > 200 && counts.closes > 50 && counts.braked > 200 && counts.venueCloses > 100 && counts.lateFills > 50 && counts.untimed > 20 && counts.unreadable > 20, JSON.stringify(counts));
});
