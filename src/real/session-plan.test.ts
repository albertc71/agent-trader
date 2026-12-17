import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { etoroKey } from '../broker/adapters/etoro/venue.ts';
import { openJournal } from '../orders/journal.ts';
import { emptyUsage, parseSessionPlan } from '../planner/schema.ts';
import { openPlannerStore } from '../planner/store.ts';
import { createRiskEngine } from '../risk/engine.ts';
import { openRiskStore } from '../risk/store.ts';
import { AAPL_BUY, inputs } from '../risk/test-inputs.ts';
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

// VISION.md: a plan-based buy needs the ID of the exact plan approved before its session.
test('The live guard admits only the cited approved draft during its own session', async t => {
  for (const approved of [false, true]) for (const replaced of [false, true]) {
    for (const time of [preOpen, open, trading, close, nextSession]) for (const citation of ['unknown', 'original', 'current'] as const) {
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
        const id = citation === 'unknown' ? 'f'.repeat(64) : citation === 'original' ? first.review.id : gate.review('us')!.review.id;
        at = new Date(time);
        const limits = { ...loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH).real, approvalsRequired: 0 };
        let costReads = 0;
        const guard = createRealGuard({ limits, buyTaxBps: { uk: 0, us: 0 }, store, journal, now: () => at, ordersArmed: true,
          broker: { quoteCosts: async () => { costReads++; return { charges: [{ kind: 'marketSpread', amount: 0.08, currency: 'USD' }] }; } } });
        const verdict = await guard.beforeSend({ symbol: 'AAPL', instrument: etoroKey(1001), units: 0.17,
          limitRate: 235.1, stopLossRate: 230, takeProfitRate: 249 }, 4000, undefined, () => gate.permits('us', id, 'AAPL') ? null : 'No matching approved live session plan');
        const allowed = approved && !replaced && citation !== 'unknown' && (time === open || time === trading);
        const given = `${JSON.stringify({ approved, replaced, time, citation })}`;
        if (allowed) assert.equal(verdict, null, given);
        else assert.match(String(verdict), /no matching approved live session plan/i, given);
        assert.equal(costReads, allowed ? 1 : 0, given);
        if (time !== preOpen) assert.equal(gate.approve('us', id), false, given);
      } finally {
        plans.close(); store.close(); journal.close();
      }
    }
  }
  t.diagnostic('60 combinations of approval, replacement, order time and cited ID checked at the Real buy guard');
});

// VISION.md: a draft that changes while the venue answers costs cannot trade on its old review.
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
  const verdict = await guard.beforeSend({ symbol: 'AAPL', instrument: etoroKey(1001), units: 0.17,
    limitRate: 235.1, stopLossRate: 230, takeProfitRate: 249 }, 4000, undefined, () => gate.permits('us', id, 'AAPL') ? null : 'No matching approved live session plan');
  assert.match(String(verdict), /no matching approved live session plan/i);
  assert.equal(gate.review('us')?.review.status, 'closed');
});

// VISION.md: no live plan buy reaches the venue without matching journal attribution and current approval.
test('The approved plan variant reaches the stand-in only with its matching saved ID', async t => {
  for (const riskAllowsPlan of [false, true]) for (const phase of ['missing source', 'wrong attribution', 'wrong attribution under HALT', 'wrong attribution under Flatten', 'changed at write', 'unchanged'] as const) {
    const plans = openPlannerStore(':memory:');
    const approvals = openRealStore(':memory:');
    const journal = openJournal(':memory:');
    const store = openRiskStore(':memory:');
    try {
      let at = new Date(preOpen);
      const now = () => at;
      plans.savePlan(draft());
      const gate = livePlanGate(plans, approvals, now);
      const planId = gate.review('us')!.review.id;
      assert.equal(gate.approve('us', planId), true);
      at = new Date(trading);
      const { risk, real } = loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH);
      const engine = createRiskEngine({ config: risk, store, haltFile: 'unused', statHalt: () => { throw Object.assign(new Error('no HALT'), { code: 'ENOENT' }); }, now,
        real: { maxOrderCents: real.maxOrderCents, maxOpenCents: real.maxOpenCents, dayLossPauseCents: real.dayLossPauseCents, buyTaxBps: { uk: 0, us: 0 } },
        allowedLiveBuySources: riskAllowsPlan ? ['approved-plan'] : [], sessionOpen: () => true });
      if (phase === 'wrong attribution under HALT') engine.setKillSwitch(true, 'operator');
      if (phase === 'wrong attribution under Flatten') engine.setFlatten(true, 'operator');
      const source = { kind: 'approved-plan' as const, planId, symbol: 'AAPL', verify: () => gate.permits('us', planId, 'AAPL') };
      const given = inputs();
      given.stock.entryMatch = given.stock.invalidated = given.stock.chartScreenedAt = null;
      const writes: string[] = [];
      const reply = await engine.placeBuy(journal, { open: async (_order, requestId, authorize) => {
        if (phase === 'changed at write') plans.savePlan(draft(true));
        authorize?.();
        assert.equal(journal.attributionOf(requestId)?.planId, planId);
        writes.push(requestId);
        return { orderId: 13_902_598 };
      } }, { ...AAPL_BUY, notionalCents: 4000 }, { account: given.account, stock: given.stock, plan: given.plan,
        liveBuySource: phase === 'missing source' ? undefined : source }, undefined, undefined,
      { attribution: { planId: phase.startsWith('wrong attribution') ? 'f'.repeat(64) : planId } });
      const label = `${riskAllowsPlan} ${phase}`;
      if (phase.startsWith('wrong attribution under')) assert.equal(!reply.verdict.approved && reply.verdict.gate, 1, label);
      assert.equal(writes.length, riskAllowsPlan && phase === 'unchanged' ? 1 : 0, label);
      if (riskAllowsPlan && phase === 'changed at write') assert.equal(reply.intent?.state, 'refused', label);
      if (riskAllowsPlan && phase === 'unchanged') assert.equal(reply.intent?.state, 'accepted', label);
    } finally {
      store.close(); journal.close(); approvals.close(); plans.close();
    }
  }
  t.diagnostic('Twelve composition, HALT, Flatten and attribution paths checked through reservation, journal and stand-in dispatch');
});

// VISION.md: restarting the engine keeps approval of the same saved plan, not approval of the day's next draft.
test('A live plan approval survives reopening both stores and expires with the session', t => {
  const dir = mkdtempSync(join(tmpdir(), 'live-plan-approval-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = (name: string) => join(dir, name);
  let plans = openPlannerStore(path('planner.sqlite'));
  let store = openRealStore(path('real.sqlite'));
  let at = new Date(preOpen);
  const gate = livePlanGate(plans, store, () => at);
  plans.savePlan(draft());
  const id = gate.review('us')!.review.id;
  assert.equal(gate.approve('us', id), true);
  plans.close(); store.close();
  plans = openPlannerStore(path('planner.sqlite'));
  store = openRealStore(path('real.sqlite'));
  try {
    const reopened = livePlanGate(plans, store, () => at);
    at = new Date(trading);
    assert.equal(reopened.permits('us', id, 'AAPL'), true);
    assert.equal(reopened.permits('us', id, 'MSFT'), false);
    at = new Date(nextSession);
    assert.equal(reopened.permits('us', id, 'AAPL'), false);
  } finally { plans.close(); store.close(); }
});

// VISION.md: the exact ID remains readable in a journal upgraded from before plan IDs existed.
test('A journal with earlier attribution rows gains a plan ID without changing previous attribution', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'live-plan-attribution-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'orders.sqlite');
  const order = { symbol: 'AAPL', instrument: etoroKey(1001), units: 0.17, limitRate: 235.1, stopLossRate: 230, takeProfitRate: 249 };
  const journal = openJournal(path);
  let earlier: string;
  try { earlier = (await journal.submitOpen({ open: async () => ({ orderId: 13_902_598 }) }, order, { planSeq: 3 })).id; }
  finally { journal.close(); }
  const legacy = new DatabaseSync(path);
  try { legacy.exec('ALTER TABLE attributions DROP COLUMN plan_id'); } finally { legacy.close(); }
  const upgraded = openJournal(path);
  try {
    assert.equal(upgraded.attributionOf(earlier)?.planSeq, 3);
    assert.equal(upgraded.attributionOf(earlier)?.planId, undefined);
    const id = '30fa098cb17f6254'.repeat(4);
    const later = await upgraded.submitOpen({ open: async (_order, intentId) => {
      assert.equal(upgraded.attributionOf(intentId)?.planId, id);
      return { orderId: 13_902_599 };
    } }, { ...order, symbol: 'MSFT', instrument: etoroKey(1002) }, { planSeq: 4, planId: id });
    assert.equal(later.state, 'accepted');
    assert.equal(upgraded.attributionOf(later.id)?.planId, id);
  } finally { upgraded.close(); }
});
