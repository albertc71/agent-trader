import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPlannerConfig } from '../planner/config.ts';
import { feedPlanningDue } from './feed-plan-schedule.ts';

// Intent (README: before London and New York open, AI analysts write the day's plan): licensed-feed planning
// starts in the same window, 09:00 to 09:30 New York, also in the weeks when New York is on daylight time and
// London is not, such as 15 March 2027, when New York opens at 13:30 London.
test('approved licensed-feed plan: scheduled US planning keeps its configured pre-open window', () => {
  const config = loadPlannerConfig();
  for (const at of ['2026-12-07T14:00:00Z', '2026-12-07T14:29:59Z', '2027-03-15T13:00:00Z', '2027-03-15T13:29:59Z']) assert.equal(feedPlanningDue(config, new Date(at)), true, at);
  for (const at of ['2026-12-07T13:59:59Z', '2026-12-07T14:30:00Z', '2026-12-07T14:35:00Z', '2026-12-25T14:00:00Z', '2027-03-15T12:59:59Z', '2027-03-15T13:30:00Z', '2027-03-15T14:00:00Z']) assert.equal(feedPlanningDue(config, new Date(at)), false, at);
});
