import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { ibkrKey } from './venue.ts';
import { attributedStrategy } from '../../../lab/registry.ts';
import { climb, drop, pair, writeRegistry } from '../../../lab/test-registry.ts';
import { approveAll, ATT, fillLastBracket, FORD, GM, ownLot, permitBuy, readMarket, seedModelBuy, setup } from './live-test-engine.ts';

const wrongKey = pair();

test('AGT-257: an autonomous live buy needs the operator’s signed trial at pilot, a code signal, and the Real gates', async t => {
  for (const state of ['missing', 'wrong-key', 'tampered', 'paper', 'demoted', 'no-signal', 'halt', 'unarmed', 'pilot'] as const) {
    await t.test(state, async t => {
      const stand = await setup(t, { armed: state !== 'unarmed' });
      const engine = await stand.start();
      if (state === 'demoted') stand.clock.nowMs = Date.parse('2027-01-07T16:00:00Z');
      if (state === 'paper') climb(stand, [stand.entry], stand.entry.strategyId, 'paper');
      await permitBuy(stand, engine);
      if (state === 'demoted') drop(stand, stand.entry);
      if (state === 'missing') rmSync(stand.registry);
      if (state === 'wrong-key') writeRegistry(stand.registry, [stand.entry], wrongKey.priv);
      if (state === 'tampered') {
        const registry = JSON.parse(readFileSync(stand.registry, 'utf8'));
        registry.entries[0].chosen.stopAtr = 9;
        writeFileSync(stand.registry, JSON.stringify(registry));
      }
      if (state === 'no-signal') {
        stand.signalled.clear();
        stand.clock.nowMs += 60_000;
        await readMarket(stand, engine);
      }
      if (state === 'halt') engine.service.setKillSwitch(true);
      if (state !== 'pilot') seedModelBuy(stand, engine);
      await engine.service.tick();
      const approvals = engine.service.getState().real!.approvals;
      assert.deepEqual(approvals.map(({ symbol, state }) => [symbol, state]), state === 'pilot' ? [['F', 'waiting']] : []);
      assert.equal(stand.standIn.placed.length, 0);
      approveAll(engine);
      await engine.service.tick();
      assert.equal(stand.standIn.placed.length, state === 'pilot' ? 1 : 0);
      if (state === 'pilot') {
        const [bracket] = stand.standIn.placed;
        const [buy, stop, target] = bracket.orders;
        assert.deepEqual([buy.action, buy.lmtPrice, buy.totalQuantity, stop.action, target.action], ['BUY', 12, 4, 'SELL', 'SELL']);
        assert.equal(stop.auxPrice, 11.78, 'signed one-ATR stop, not the 2% practice stop');
        assert.equal(target.lmtPrice, 12.44, 'signed two-ATR target, not the 4% practice target');
        const [intent] = engine.journal.openExposure();
        assert.equal(engine.journal.attributionOf(intent.id)?.strategyId, attributedStrategy(stand.entry));
        assert.equal(engine.journal.attributionOf(intent.id)?.planSeq, null);
        t.diagnostic(`Recorded signed buy ${buy.totalQuantity} F @ ${buy.lmtPrice}; stop ${stop.auxPrice}; target ${target.lmtPrice}; plan sequence absent.`);
      }
    });
  }
});

test('AGT-257: changing the signed registry during Gateway preparation refuses the approved order at dispatch', async t => {
  const stand = await setup(t);
  const nextId = stand.standIn.gateway.nextOrderId.bind(stand.standIn.gateway);
  let revoke = false;
  stand.standIn.gateway.nextOrderId = async () => {
    if (revoke) rmSync(stand.registry, { force: true });
    return nextId();
  };
  const engine = await stand.start();
  await permitBuy(stand, engine);
  await engine.service.tick();
  approveAll(engine);
  revoke = true;
  await engine.service.tick();
  assert.equal(stand.standIn.placed.length, 0);
  assert.equal(engine.journal.openExposure().length, 0);
  assert.match(engine.journal.recent(1)[0].detail ?? '', /signed strategy or its eligibility changed/);
  t.diagnostic('Registry removed after approval during order-number lookup: Gateway received no buy.');
});

test('AGT-257: a signed time exit can close its owned lot without a session plan', async t => {
  const stand = await setup(t);
  stand.entry.chosen.maxHoldBars = 1;
  const engine = await stand.start();
  await permitBuy(stand, engine);
  await engine.service.tick();
  approveAll(engine);
  await engine.service.tick();
  fillLastBracket(stand, 12);
  await engine.service.reconcile();
  stand.clock.nowMs += 86_400_000;
  await engine.service.tick();
  assert.deepEqual(engine.service.getState().real!.approvals.filter(item => item.state === 'waiting').map(item => item.kind), ['close']);
  approveAll(engine);
  await engine.service.tick();
  assert.equal(stand.standIn.placed.at(-1)?.orders[0]?.action, 'SELL');
  const close = engine.journal.recent().find(intent => intent.kind === 'close');
  assert.ok(close);
  const attribution = engine.journal.attributionOf(close.id);
  assert.equal(attribution?.strategyId, attributedStrategy(stand.entry));
  assert.equal(attribution?.exitReason, 'time');
});

// AGT-257 part 5: a saved model decision cannot rescue a missing signed source.
test('AGT-257 bounded: configured source, signature, arming and code signal (16 combinations)', async t => {
  for (const configured of [false, true]) for (const valid of [false, true]) {
    for (const armed of [false, true]) for (const signal of [false, true]) {
      await t.test(JSON.stringify({ configured, valid, armed, signal }), async t => {
        const stand = await setup(t, { armed });
        const engine = await stand.start(configured ? {} : { signedStrategies: undefined });
        await permitBuy(stand, engine);
        if (!signal) {
          stand.signalled.clear();
          stand.clock.nowMs += 60_000;
          await readMarket(stand, engine);
        }
        if (!valid) writeRegistry(stand.registry, [stand.entry], wrongKey.priv);
        seedModelBuy(stand, engine);
        const reads = [
          t.mock.method(engine.plannerStore, 'latestPlan'),
          t.mock.method(engine.plannerStore, 'latestPlanEntry'),
          t.mock.method(engine.plannerStore, 'hasScheduledPlan'),
          t.mock.method(engine.jevStore, 'latestChartScreen'),
          t.mock.method(engine.jevStore, 'recentNewsForRiskEngine'),
        ];
        await engine.service.tick();
        approveAll(engine);
        await engine.service.tick();
        const allowed = configured && valid && armed && signal;
        assert.deepEqual(stand.standIn.placed.map(({ orders }) => orders[0].action), allowed ? ['BUY'] : []);
        assert.deepEqual(reads.map(read => read.mock.callCount()), [0, 0, 0, 0, 0]);
        assert.deepEqual(engine.journal.openExposure().map(intent => engine.journal.attributionOf(intent.id)?.strategyId),
          allowed ? [attributedStrategy(stand.entry)] : []);
      });
    }
  }
  t.diagnostic('Exercised 16 combinations with saved Buy and passing Jev: one attributed Gateway buy, zero planner or Jev reads.');
});


test('AGT-257: a busy or failing signed close cannot prevent another lot’s exit', async t => {
  const stand = await setup(t);
  stand.entry.chosen.maxHoldBars = 1;
  const engine = await stand.start();
  await permitBuy(stand, engine);
  for (const contract of [FORD, ATT, GM]) {
    const { positionId } = await ownLot(stand, engine, 4, contract);
    const opened = engine.journal.recent().find(intent => intent.orderId === positionId);
    assert.ok(opened);
    engine.journal.recordAttribution(opened.id, { strategyId: attributedStrategy(stand.entry) });
    if (contract === FORD) {
      await engine.journal.submitClose({ async close() { throw new Error('Gateway connection lost after dispatch'); } }, positionId, ibkrKey(contract.conId), contract.symbol);
      assert.ok(engine.journal.unresolved().some(intent => intent.subject === `position:${positionId}`));
    }
  }
  const submit = engine.journal.submitClose;
  t.mock.method(engine.journal, 'submitClose', (...args: Parameters<typeof submit>) => {
    if (args[3] === ATT.symbol) throw new Error('Unable to save the close intent');
    return submit(...args);
  });
  stand.clock.nowMs += 86_400_000;
  await engine.service.tick();
  const approvalSymbols = engine.service.getState().real!.approvals.filter(item => item.state === 'waiting').map(item => item.symbol);
  assert.deepEqual([...approvalSymbols].sort(), ['GM', 'T']);
  approveAll(engine);
  await engine.service.tick();
  assert.deepEqual(stand.standIn.placed.filter(item => item.orders[0].action === 'SELL').map(item => item.contract.symbol), ['GM']);
});
