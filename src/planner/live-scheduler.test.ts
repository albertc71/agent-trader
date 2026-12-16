import assert from 'node:assert/strict';
import test from 'node:test';
import { beforeLiveSession } from '../real/session-plan.ts';
import { loadPlannerConfig } from './config.ts';
import { nextScheduledPlan } from './scheduler.ts';

// AGT-257 Part 6: a configured window with no pre-open time offers no live session plan.
test('The next-plan search ends when both live planning windows are after the opening bell', () => {
  const config = loadPlannerConfig();
  const ready = (market: 'uk' | 'us', _catchUp: boolean, at: Date) => beforeLiveSession(market, at);
  const now = new Date('2026-12-04T13:00:00Z');
  const store = { hasScheduledPlan: () => false };
  const tooLate = { ...config, schedule: { ...config.schedule, ukTime: '11:00', usTime: '11:00' } };
  assert.equal(nextScheduledPlan(store, tooLate, now, { ready }), null);
  assert.deepEqual(nextScheduledPlan(store, config, now, { ready }), { market: 'us', at: '2026-12-04T14:00:00.000Z' });
});
