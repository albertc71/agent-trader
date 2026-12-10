import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { recordRestart, watchdogDecision, type WatchdogState } from './policy.ts';

const day = '2026-12-08';
const initial = (): WatchdogState => ({ startedDay: day, stopped: false, halted: false, lastHeartbeat: 0, restarts: [] });

test('approved watchdog plan: a missing heartbeat is due at two minutes in session', () => {
  assert.equal(watchdogDecision(initial(), 119_999, day, true), 'wait');
  assert.equal(watchdogDecision(initial(), 120_000, day, true), 'restart');
  assert.equal(watchdogDecision(initial(), 120_000, day, false), 'wait');
});

test('approved watchdog plan: three restarts in an hour halt further restarts', () => {
  let state = initial();
  for (const at of [120_000, 240_000, 360_000]) {
    assert.equal(watchdogDecision(state, at, day, true), 'restart');
    state = recordRestart(state, at);
  }
  assert.equal(state.halted, true);
  assert.equal(watchdogDecision(state, 480_000, day, true), 'wait');
});

test('approved watchdog plan: stopped, unstarted and previously started engines never restart', () => {
  for (const stopped of [false, true]) for (const startedDay of [null, '2026-12-07', day]) {
    const state = { ...initial(), stopped, startedDay };
    assert.equal(watchdogDecision(state, 120_000, day, true), !stopped && startedDay === day ? 'restart' : 'wait');
  }
});
