// Intent: the approved Phase 3 scope - weekly research runs stay bounded inside the US$3 daily AI
// spend cap; each run has its own budget on top.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runBudget } from './budget.ts';
import type { SpendCap } from '../planner/claude-api.ts';

// The day's ledger stand-in: grants while spent plus open reservations stay within its cap, as
// src/risk/spend.ts does (its own tests own that rule).
function dayLedger(capMicros: number, spentBefore: number) {
  const open = new Map<number, number>();
  let spent = spentBefore;
  let next = 1;
  const calls: number[] = [];
  const day = {
    reservePlanningCall(maxMicros: number) {
      calls.push(maxMicros);
      const held = spent + [...open.values()].reduce((s, v) => s + v, 0);
      if (held + maxMicros > capMicros) return { allowed: false as const, reservationId: null, spentMicros: spent, capMicros, reason: 'day cap' };
      open.set(next, maxMicros);
      return { allowed: true as const, reservationId: next++, spentMicros: spent, capMicros, reason: null };
    },
    settle(id: number, micros: number) { open.delete(id); spent += micros; return { chargedMicros: micros, overReservationMicros: 0, dayMicros: spent, overCap: spent > capMicros }; },
    record: () => 0, spentToday: () => spent, capMicros,
  } as unknown as SpendCap;
  return { day, calls };
}

test('Spec research budget: a call past the run budget is refused without asking the day ledger', () => {
  const { day, calls } = dayLedger(3_000_000, 0);
  const run = runBudget(day, 1_000_000);
  const first = run.reservePlanningCall(700_000, 'research-hypotheses');
  assert.equal(first.allowed, true);
  const second = run.reservePlanningCall(400_000, 'research-template');
  assert.equal(second.allowed, false);
  assert.equal(second.reason, 'US$0.7000 held by this research run plus US$0.4000 would pass its US$1.00 budget');
  assert.deepEqual(calls, [700_000]);
  run.settle(first.reservationId!, 250_000);
  assert.equal(run.reservePlanningCall(400_000, 'research-template').allowed, true);
  assert.equal(run.chargedMicros(), 250_000);
});

// Formal verification (bounded check): "The cost a research run holds - what its calls were charged
// plus what its open calls reserved - never passes its budget, whatever order calls start and
// settle, while no call is charged more than it reserved." Budget US$1 inside a day with US$0.8 of
// the US$3 cap already spent; every sequence of up to five steps, each a reservation of US$0.2, 0.5
// or 0.9, or settling the oldest open call at its full reservation or at nothing - 3,906 sequences -
// and the held cost, summed by the test from the answers, is checked after every step.
test('Formal research budget: held cost never passes the run budget in any order of calls', () => {
  const STEPS = ['r200', 'r500', 'r900', 'full', 'zero'] as const;
  let cases = 0;
  const check = (sequence: readonly (typeof STEPS)[number][]) => {
    const { day } = dayLedger(3_000_000, 800_000);
    const run = runBudget(day, 1_000_000);
    const open: { id: number; max: number }[] = [];
    let charged = 0;
    for (const step of sequence) {
      if (step.startsWith('r')) {
        const max = Number(step.slice(1)) * 1000;
        const answer = run.reservePlanningCall(max, 'case');
        if (answer.allowed) open.push({ id: answer.reservationId!, max });
      } else if (open.length > 0) {
        const call = open.shift()!;
        const micros = step === 'full' ? call.max : 0;
        run.settle(call.id, micros);
        charged += micros;
      }
      const held = charged + open.reduce((s, c) => s + c.max, 0);
      assert.ok(held <= 1_000_000, `${sequence.join(',')}: holds ${held}`);
      assert.equal(run.heldMicros(), held, sequence.join(','));
    }
    cases++;
  };
  const walk = (prefix: (typeof STEPS)[number][]) => {
    check(prefix);
    if (prefix.length < 5) for (const step of STEPS) walk([...prefix, step]);
  };
  walk([]);
  assert.equal(cases, 3906);
});
