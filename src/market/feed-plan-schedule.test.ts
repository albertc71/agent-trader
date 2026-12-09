import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPlannerConfig } from '../planner/config.ts';
import { feedPlanningDue } from './feed-plan-schedule.ts';

test('approved licensed-feed plan: the scheduled US plan can wait for the first closed five-minute bar', () => {
  const config = loadPlannerConfig();
  for (const at of ['2026-12-07T14:00:00Z', '2026-12-07T14:35:00Z', '2026-12-07T14:44:59Z']) assert.equal(feedPlanningDue(config, new Date(at)), true, at);
  for (const at of ['2026-12-07T13:59:59Z', '2026-12-07T14:45:00Z', '2026-12-25T14:35:00Z']) assert.equal(feedPlanningDue(config, new Date(at)), false, at);
});
