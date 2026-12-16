import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { attributedStrategy } from '../../../lab/registry.ts';
import { climb, drop, pair, writeRegistry } from '../../../lab/test-registry.ts';
import { approveAll, fillLastBracket, permitBuy, readMarket, seedModelBuy, setup } from './live-test-engine.ts';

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
      assert.deepEqual(stand.standIn.placed, []);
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
});
