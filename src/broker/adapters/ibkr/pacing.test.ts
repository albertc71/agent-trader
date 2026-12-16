// On a Linux computer a real 1 ms setTimeout returned before Date.now moved in about 3 of every 1000
// sleeps, which refused a paced request during an engine tick. The pacer waits again after such a wait,
// and refuses a request once the clock stays put across three waits in a row or steps backward.

import test from 'node:test';
import assert from 'node:assert/strict';
import { NotSentError } from '../../errors.ts';
import { createIbkrPacing, IBKR_MAX_HISTORICAL_PER_2S, IBKR_MAX_REQUESTS_PER_SECOND, IBKR_PACING_MAX_STILL_WAITS } from './pacing.ts';

const T0 = Date.parse('2026-12-16T14:30:00.000Z');

function scriptedClock(moves: Array<(ms: number) => number> = []) {
  let nowMs = T0;
  const sleeps: Array<{ asked: number; moved: number }> = [];
  return {
    sleeps,
    now: () => nowMs,
    advance: (ms: number) => { nowMs += ms; },
    sleep: async (ms: number) => {
      const moved = (moves[sleeps.length] ?? (asked => asked))(ms);
      sleeps.push({ asked: ms, moved });
      nowMs += moved;
    },
  };
}

const still = () => 0;
const early = (ms: number) => ms - 1;
const exact = (ms: number) => ms;
const late = (ms: number) => ms + 5;

// The readings are the ones a real timer gave: a 1000 ms wait that ended 1 ms early on Date.now, then a
// 1 ms wait that ended with Date.now where it was.
test('a wait that returns before the clock moves is waited again, and the request goes out once the oldest start leaves the window', async () => {
  const clock = scriptedClock([early, still, exact]);
  const pacing = createIbkrPacing(clock);
  const starts: number[] = [];
  for (let i = 0; i < 11; i += 1) await pacing.run(async () => { starts.push(clock.now()); });
  assert.deepEqual(clock.sleeps, [{ asked: 1000, moved: 999 }, { asked: 1, moved: 0 }, { asked: 1, moved: 1 }]);
  assert.equal(starts.length, 11);
  assert.equal(starts[10], T0 + 1000);
});

test('a clock that stays put across three waits in a row refuses the request and sends nothing; two still waits followed by a move do not', async () => {
  const frozen = scriptedClock([still, still, still]);
  const frozenPacing = createIbkrPacing(frozen);
  for (let i = 0; i < 10; i += 1) await frozenPacing.run(async () => {});
  let sent = false;
  await assert.rejects(frozenPacing.run(async () => { sent = true; }), error => error instanceof NotSentError && /advance clock/.test(error.message));
  assert.equal(sent, false);
  assert.equal(frozen.sleeps.length, 3);
  frozen.advance(1000);
  await frozenPacing.run(async () => { sent = true; });
  assert.equal(sent, true, 'the next request goes once the clock has moved');

  const recovering = scriptedClock([still, still, exact]);
  const recoveringPacing = createIbkrPacing(recovering);
  for (let i = 0; i < 10; i += 1) await recoveringPacing.run(async () => {});
  let recovered = false;
  await recoveringPacing.run(async () => { recovered = true; });
  assert.equal(recovered, true);
  assert.equal(recovering.sleeps.length, 3);
});

// Retrying after a backward step could alternate for ever between a 1 ms step back and a 1 ms recovery
// short of the deadline, so neither the request nor any queued behind it would go out.
test('a clock that steps backward during a wait refuses the request at once, before it is sent, and the request queued behind it goes out', async () => {
  const clock = scriptedClock([() => -1, exact]);
  const pacing = createIbkrPacing(clock);
  for (let i = 0; i < 10; i += 1) await pacing.run(async () => {});
  clock.advance(999);
  let firstSent = false, queuedSent = false;
  const first = pacing.run(async () => { firstSent = true; });
  const queued = pacing.run(async () => { queuedSent = true; });
  await assert.rejects(first, error => error instanceof NotSentError && /stepped backward/.test(error.message));
  await queued;
  assert.equal(firstSent, false);
  assert.equal(queuedSent, true);
  assert.deepEqual(clock.sleeps, [{ asked: 1, moved: -1 }, { asked: 2, moved: 2 }]);
});

// The caps are the ones docs/ibkr-paper-engine.md documents. Bounded check: every sequence of how the
// first SEQUENCE_LENGTH waits move the clock - not at all, 1 ms short of what was asked, exactly, or 5 ms
// late - with later waits exact, run on the real pacer over one workload of general and historical
// requests sent one after another. The first ten take 1 ms each and the rest none, as in a real burst,
// so most later waits are 1 ms long.
const SEQUENCE_LENGTH = 7;
type Kind = 'general' | 'historical';
const WORKLOAD: readonly Kind[] = [
  ...Array<Kind>(10).fill('general'),
  'historical', 'general', 'historical', 'historical', 'general', 'historical', 'historical', 'historical', 'general', 'historical', 'general', 'general',
];
const MOVES = { still, early, exact, late };

test(`bounded check: every way the first ${SEQUENCE_LENGTH} waits can move the clock keeps the caps, and refuses a request only after the limit of still waits in a row`, async () => {
  const names = Object.keys(MOVES) as Array<keyof typeof MOVES>;
  let cases = 0, refused = 0, sentAfterStillWait = 0;
  for (let index = 0; index < names.length ** SEQUENCE_LENGTH; index += 1) {
    const sequence = Array.from({ length: SEQUENCE_LENGTH }, (_, position) => names[Math.floor(index / names.length ** position) % names.length]);
    const clock = scriptedClock(sequence.map(name => MOVES[name]));
    const pacing = createIbkrPacing(clock);
    const starts: Array<{ at: number; kind: Kind }> = [];
    const label = `case ${sequence.join(',')}`;
    for (const [request, kind] of WORKLOAD.entries()) {
      const firstSleep = clock.sleeps.length;
      let ran = false;
      const call = async () => { ran = true; starts.push({ at: clock.now(), kind }); clock.advance(request < 10 ? 1 : 0); };
      const outcome = await (kind === 'historical' ? pacing.runHistorical(call) : pacing.run(call)).then(() => 'sent' as const, (error: unknown) => {
        assert.ok(error instanceof NotSentError, `${label}, request ${request}: refused only with NotSentError`);
        return 'refused' as const;
      });
      let run = 0, longest = 0;
      for (const sleep of clock.sleeps.slice(firstSleep)) { run = sleep.moved > 0 ? 0 : run + 1; longest = Math.max(longest, run); }
      if (outcome === 'refused') {
        refused += 1;
        assert.equal(ran, false, `${label}, request ${request}: a refused request is not sent`);
        assert.equal(run, IBKR_PACING_MAX_STILL_WAITS, `${label}, request ${request}: refused on the limit of still waits in a row`);
        assert.equal(longest, IBKR_PACING_MAX_STILL_WAITS, `${label}, request ${request}: no longer run of still waits`);
      } else {
        assert.equal(ran, true, `${label}, request ${request}: a request that resolved was sent`);
        assert.ok(longest < IBKR_PACING_MAX_STILL_WAITS, `${label}, request ${request}: sent with fewer still waits in a row than the limit`);
        if (longest > 0) sentAfterStillWait += 1;
      }
    }
    for (const { at } of starts) {
      const second = starts.filter(other => other.at > at - 1000 && other.at <= at).length;
      assert.ok(second <= IBKR_MAX_REQUESTS_PER_SECOND, `${label}: ${second} starts in the second up to ${at - T0} ms`);
      const historical = starts.filter(other => other.kind === 'historical' && other.at > at - 2000 && other.at <= at).length;
      assert.ok(historical <= IBKR_MAX_HISTORICAL_PER_2S, `${label}: ${historical} historical starts in the 2 seconds up to ${at - T0} ms`);
    }
    cases += 1;
  }
  assert.equal(cases, 4 ** SEQUENCE_LENGTH);
  assert.ok(refused > 0 && sentAfterStillWait > 0, 'the cases reach both a refusal and a request sent after a still wait');
});
