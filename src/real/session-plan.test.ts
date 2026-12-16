import assert from 'node:assert/strict';
import test from 'node:test';
import { etoroKey } from '../broker/adapters/etoro/venue.ts';
import { openJournal } from '../orders/journal.ts';
import { emptyUsage, parseSessionPlan } from '../planner/schema.ts';
import { openPlannerStore } from '../planner/store.ts';
import { loadRealRiskConfig, DEFAULT_REAL_CONFIG_PATH } from './config.ts';
import { createRealGuard } from './guard.ts';
import { livePlanGate } from './session-plan.ts';
import { openRealStore } from './store.ts';

const day = '2026-12-04';
const draftAt = `${day}T13:50:00.000Z`;
const preOpen = `${day}T14:29:59.999Z`;
const open = `${day}T14:30:00.000Z`;
const trading = `${day}T15:00:00.000Z`;
const close = `${day}T21:00:00.000Z`;
const nextSession = '2026-12-07T15:00:00.000Z';

function draft(replacement = false) {
  return { ...parseSessionPlan({ marketView: 'US regular session', noTradeReasons: [], stocks: { AAPL: {
    rating: 'Buy', conviction: 0.6, thesis: 'Consider an entry only above the prior session high.',
    entryCondition: 'breakout_above_prior_high', invalidation: 'Do not buy below the prior session high.', positionSharePct: replacement ? 1 : 2,
  } } }, { date: day, market: 'us', generatedAt: draftAt, trigger: 'scheduled', mode: 'providers', symbols: ['AAPL'], usage: emptyUsage() }),
  liveCodexDraft: replacement ? 'defc8e98-7cf3-46c0-9c7c-c5d53fcd558a' : '0ae9e771-b18b-4a61-aa40-f65daefe5d32' };
}

// AGT-257 Part 6: a plan-based buy needs the ID of the exact plan approved before its session.
test('The live guard admits only the cited approved draft during its own session', async t => {
  for (const approved of [false, true]) for (const replaced of [false, true]) {
    for (const time of [preOpen, open, trading, close, nextSession]) for (const matches of [false, true]) {
      const plans = openPlannerStore(':memory:');
      const store = openRealStore(':memory:');
      const journal = openJournal(':memory:');
      try {
        plans.savePlan(draft());
        let at = new Date(preOpen);
        const gate = livePlanGate(plans, store, () => at);
        const first = gate.review('us')!;
        assert.equal(first.review.status, 'pending');
        if (approved) assert.equal(gate.approve('us', first.review.id), true);
        if (replaced) plans.savePlan(draft(true));
        const id = matches ? gate.review('us')!.review.id : 'f'.repeat(64);
        at = new Date(time);
        const limits = { ...loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH).real, approvalsRequired: 0 };
        let costReads = 0;
        const guard = createRealGuard({ limits, buyTaxBps: { uk: 0, us: 0 }, store, journal, now: () => at, ordersArmed: true,
          broker: { quoteCosts: async () => { costReads++; return { charges: [{ kind: 'marketSpread', amount: 0.08, currency: 'USD' }] }; } } });
        const verdict = await guard.beforeSessionPlanSend({ symbol: 'AAPL', instrument: etoroKey(1001), units: 0.17,
          limitRate: 235.1, stopLossRate: 230, takeProfitRate: 249 }, 4000, undefined, () => gate.permits('us', id, 'AAPL'));
        const allowed = approved && !replaced && matches && (time === open || time === trading);
        const given = `${JSON.stringify({ approved, replaced, time, matches })}`;
        if (allowed) assert.equal(verdict, null, given);
        else assert.match(String(verdict), /no matching approved live session plan/, given);
        assert.equal(costReads, allowed ? 1 : 0, given);
        if (time !== preOpen) assert.equal(gate.approve('us', id), false, given);
      } finally {
        plans.close(); store.close(); journal.close();
      }
    }
  }
  t.diagnostic('40 combinations of approval, replacement, order time and cited ID checked at the Real buy guard');
});

// AGT-257 Part 6: a draft that changes while the venue answers costs cannot trade on its old review.
test('Real buy guard rereads the live plan after the venue answers costs', async t => {
  const plans = openPlannerStore(':memory:');
  const store = openRealStore(':memory:');
  const journal = openJournal(':memory:');
  t.after(() => { journal.close(); store.close(); plans.close(); });
  let at = new Date(preOpen);
  const gate = livePlanGate(plans, store, () => at);
  plans.savePlan(draft());
  const id = gate.review('us')!.review.id;
  assert.equal(gate.approve('us', id), true);
  at = new Date(trading);
  const limits = { ...loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH).real, approvalsRequired: 0 };
  const guard = createRealGuard({ limits, buyTaxBps: { uk: 0, us: 0 }, store, journal, now: () => at, ordersArmed: true,
    broker: { quoteCosts: async () => { plans.savePlan(draft(true)); return { charges: [{ kind: 'marketSpread', amount: 0.08, currency: 'USD' }] }; } } });
  const verdict = await guard.beforeSessionPlanSend({ symbol: 'AAPL', instrument: etoroKey(1001), units: 0.17,
    limitRate: 235.1, stopLossRate: 230, takeProfitRate: 249 }, 4000, undefined, () => gate.permits('us', id, 'AAPL'));
  assert.match(String(verdict), /no matching approved live session plan/);
  assert.equal(gate.review('us')?.review.status, 'closed');
});
