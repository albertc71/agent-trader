import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { recordRestart, watchdogDecision, type WatchdogState } from './policy.ts';

const day = '2026-12-08';
type Event = 'start-a' | 'stop-a' | 'start-b' | 'stop-b' | 'check-a' | 'check-b';
const events: Event[] = ['start-a', 'stop-a', 'start-b', 'stop-b', 'check-a', 'check-b'];
const empty = (): WatchdogState => ({ startedDay: null, stopped: true, halted: false, lastHeartbeat: 0, restarts: [] });

test('approved watchdog plan: bounded interleavings never restart stopped or unstarted engines', () => {
  function explore(sequence: Event[]): void {
    const states = { a: empty(), b: empty() };
    let now = 0;
    for (const event of sequence) {
      const engine = event.endsWith('-a') ? 'a' : 'b';
      const other = engine === 'a' ? 'b' : 'a';
      const before = JSON.stringify(states[other]);
      now += 120_000;
      if (event.startsWith('start')) states[engine] = { ...states[engine], startedDay: day, stopped: false, lastHeartbeat: now };
      else if (event.startsWith('stop')) states[engine] = { ...states[engine], stopped: true };
      else {
        const state = states[engine];
        const decision = watchdogDecision(state, now, day, true);
        if (state.stopped || state.startedDay !== day || state.halted) assert.equal(decision, 'wait', sequence.join(','));
        if (decision === 'restart') states[engine] = recordRestart(state, now);
      }
      assert.equal(JSON.stringify(states[other]), before, sequence.join(','));
    }
    if (sequence.length < 5) for (const event of events) explore([...sequence, event]);
  }
  explore([]);
});
