// The live IBKR engine, as AGT-257's approved plan asks for it (part ibkr-live-engine): built like the eToro
// Real engine, held until armed, with the Real caps, its own positions only, costs judged from IBKR's what-if,
// and an ISA mode that is cash only. Every check runs the real engine over a stand-in Gateway.

import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { storeOwner } from '../../../environment.ts';
import { createIbkrLiveLoop, IBKR_LIVE_DEFAULTS } from './live-loop.ts';
import { ACCOUNT, approveAll, CLIENT, FORD, FORD_KEY, fillLastBracket, live, ownLot, permitBuy, setup, VOD } from './live-test-engine.ts';
import { createOrderFlowMonitor } from './order-flow.ts';
import type { Setup } from './live-test-engine.ts';
import { ibkrKey } from './venue.ts';

test('held until armed: an unarmed live engine places and cancels nothing, whichever way a write is asked for', async t => {
  const stand = await setup(t);
  const armed = await stand.start();
  const lot = await ownLot(stand, armed);
  await armed.close();
  const sent = stand.standIn.placed.length;

  const engine = await stand.start({ armRealOrders: false });
  const order = { symbol: 'F', instrument: FORD_KEY, units: 4, limitRate: 12, stopLossRate: 11.76, takeProfitRate: 12.48 };
  await assert.rejects(() => engine.broker.open(order, 'held-open'), /not armed/);
  await assert.rejects(() => engine.broker.close(lot.positionId, FORD_KEY, 'held-close'), /not armed/);
  await assert.rejects(() => engine.broker.cancel(lot.stop.orderId, 'held-cancel'), /not armed/);
  await assert.rejects(() => engine.broker.editStops(lot.positionId, { stopLossRate: 11.8 }, 'held-edit'), /not armed/);
  engine.service.setFlatten(true, 'test');
  await engine.service.tick();
  assert.equal(stand.standIn.placed.length, sent);
  assert.deepEqual(stand.standIn.cancelled, []);
  assert.equal(engine.service.getState().real!.ordersArmed, false);
});

test('approvals and caps: an armed live engine asks before its first buy, sends it once within US$50, and not on an approval older than 10 minutes', async t => {
  const stand = await setup(t);
  const engine = await stand.start();
  await permitBuy(stand, engine);
  await engine.service.tick();
  const asked = engine.service.getState().real!;
  assert.deepEqual([asked.venueName, asked.approvalsLeft, asked.approvals.map(item => [item.symbol, item.state])], ['IBKR', 10, [['F', 'waiting']]]);
  assert.equal(stand.standIn.placed.length, 0);
  const late = asked.approvals[0];
  assert.deepEqual(engine.service.decideApproval(late.id, late.token!, true, 'dashboard'), { ok: true });
  stand.clock.nowMs += 10 * 60_000 + 1;
  await permitBuy(stand, engine);
  await engine.service.tick();
  assert.equal(stand.standIn.placed.length, 0, 'an expired approval sends nothing');

  const [fresh] = engine.service.getState().real!.approvals;
  assert.notEqual(fresh.id, late.id);
  assert.deepEqual(engine.service.decideApproval(fresh.id, fresh.token!, true, 'dashboard'), { ok: true });
  await engine.service.tick();
  await engine.service.tick();
  assert.equal(stand.standIn.placed.length, 1);
  const [parent, stop, target] = stand.standIn.placed[0].orders;
  assert.deepEqual([parent.orderType, parent.tif, parent.totalQuantity, parent.lmtPrice, stop.orderType, target.orderType], ['LMT', 'IOC', 4, 12, 'STP', 'LMT']);
  const state = engine.service.getState().real!;
  assert.equal(state.costQuotes[0].verdict, 'within limits');
  // An order only placed is not yet one of the ten; IBKR's answer makes it one.
  assert.equal(state.approvalsLeft, 10);
  fillLastBracket(stand, 12);
  stand.clock.nowMs += 60_000;
  await engine.service.reconcile();
  assert.equal(engine.service.getState().real!.approvalsLeft, 9);
  await engine.close();
  for (const file of ['orders.sqlite', 'risk.sqlite', 'lots.sqlite', 'real.sqlite']) assert.equal(storeOwner(join(stand.dataDir, file)), IBKR_LIVE_DEFAULTS.owner);
});

test('cost judge: a buy is sent only when IBKR\'s commission and the spread are readable and within the Real limits', async t => {
  // US$48 of F: US$0.35 commission and US$0.04 spread are 0.82% of it.
  const cases: { name: string; setup: Setup; verdict: RegExp; totalBps?: number }[] = [
    { name: 'within', setup: {}, verdict: /within limits/, totalBps: 82 },
    { name: 'fixed US$1 minimum commission', setup: { commission: 1 }, verdict: /IBKR's costs are 2\.17% of the buy, over 1%/ },
    { name: 'wide spread', setup: { quotes: { [FORD.conId]: live(FORD.conId, 11.9, 12) } }, verdict: /IBKR's spread is 0\.84% of the buy, over 0\.5%/ },
    { name: 'no commission', setup: { commission: null }, verdict: /IBKR's costs could not be read: IBKR gave no commission/ },
    { name: 'commission in a currency with no rate', setup: { commissionCurrency: 'EUR' }, verdict: /cannot turn into dollars/ },
  ];
  for (const item of cases) {
    const stand = await setup(t, item.setup);
    const engine = await stand.start();
    await permitBuy(stand, engine);
    await engine.service.tick();
    assert.equal(stand.standIn.placed.length, 0, item.name);
    approveAll(engine);
    await engine.service.tick();
    const real = engine.service.getState().real!;
    assert.match(real.costQuotes[0]?.verdict ?? 'no cost verdict', item.verdict, item.name);
    if (item.totalBps !== undefined) assert.equal(real.costQuotes[0].totalBps, item.totalBps);
    assert.equal(stand.standIn.placed.length, item.name === 'within' ? 1 : 0, item.name);
    await engine.close();
  }
});

test('own positions only: the engine values and sells its own lot beside another holding, and sells nothing when IBKR holds fewer shares than it bought', async t => {
  const stand = await setup(t);
  const engine = await stand.start();
  const lot = await ownLot(stand, engine);
  stand.positions.push({ account: ACCOUNT, conId: VOD.conId, pos: 500, avgCost: 1 });
  await engine.service.tick();
  assert.deepEqual(engine.service.getState().account.positions.map(position => [position.instrument, position.units]), [[FORD_KEY, 4]]);

  // The person sold two of the engine's four shares at IBKR.
  stand.positions[0].pos = 2;
  await assert.rejects(() => engine.broker.close(lot.positionId, FORD_KEY, 'short'), /fewer than the 4/);
  assert.equal(stand.standIn.placed.length, 1);
  assert.deepEqual(stand.standIn.cancelled, []);

  await assert.rejects(() => engine.broker.close(99_999, ibkrKey(VOD.conId), 'foreign'), /owns no such lot|holds/);
  assert.equal(stand.standIn.placed.length, 1);
});

test('ISA: cash is pounds that have settled, turned at the bid, and a buy that with its charges is over it is not sent', async t => {
  const order = { symbol: 'F', instrument: FORD_KEY, units: 4, limitRate: 12, stopLossRate: 11.76, takeProfitRate: 12.48 };
  // The buy is US$48 and its charges US$0.04 spread, US$0.35 commission and US$0.0144 conversion: US$48.41 with the cents rounded up.
  // Settled pounds at 1.25 give US$48.75 for £39 and US$48.00 for £38.40.
  const enough = await setup(t, { isa: true, cash: '1000', settled: '39' });
  const first = await enough.start();
  assert.equal((await first.broker.portfolio()).cashCents, 4875);
  await first.broker.open(order, 'fits');
  assert.equal(enough.standIn.placed.length, 1);
  await first.close();

  const short = await setup(t, { isa: true, cash: '1000', settled: '38.40' });
  const second = await short.start();
  await assert.rejects(() => second.broker.open(order, 'over'), /does not borrow/);
  assert.equal(short.standIn.placed.length, 0);
  // London stocks are not bought: their fills cannot be valued.
  const [ford, vod] = await second.broker.eligibility(['F', 'VOD.L']);
  assert.deepEqual([ford.canOpen, vod.canOpen, vod.canClose], [true, false, true]);
  await assert.rejects(() => second.broker.open({ symbol: 'VOD.L', instrument: ibkrKey(VOD.conId), units: 1, limitRate: 68.2, stopLossRate: 66.8, takeProfitRate: 70.9 }, 'london'), /only dollar stocks/);

  short.summary.find(row => row.tag === 'SettledCash')!.value = '-1';
  await assert.rejects(() => second.broker.portfolio(), /cash is not readable/);
});

test('the live engine takes only a live account over a stand-in, holds its own folder and runs one per computer', async t => {
  const stand = await setup(t);
  await assert.rejects(() => createIbkrLiveLoop({ ...stand.loopOptions, account: 'DU1234567' }), /not a live account id/);
  const real = { ...stand.standIn.gateway } as typeof stand.standIn.gateway;
  delete (real as unknown as Record<symbol, unknown>)[Object.getOwnPropertySymbols(real)[0]];
  await assert.rejects(() => createIbkrLiveLoop({ ...stand.loopOptions, gateway: real }), /only over a stand-in/);
  await stand.start();
  await assert.rejects(() => createIbkrLiveLoop({ ...stand.loopOptions, dataDir: `${stand.dataDir}-second` }), /A live IBKR engine already runs on this computer/);
});

test('rejection halt: five orders IBKR rejects in a row turn the kill switch on, and nothing more is sent', async t => {
  const stand = await setup(t);
  // The pause reads the same clock as the fills, or it would not count them.
  const engine = await stand.start({ orderFlow: createOrderFlowMonitor({ now: () => stand.clock.now() }) });
  // Earlier fills keep the orders-per-fill pause, which would otherwise stop the fifth buy, out of the way.
  for (let index = 0; index < 3; index++) {
    await ownLot(stand, engine, 1);
    stand.clock.nowMs += 60_000;
  }
  for (let index = 0; index < 5; index++) {
    const intent = await engine.journal.submitOpen(engine.broker, { symbol: 'F', instrument: FORD_KEY, units: 1, limitRate: 12, stopLossRate: 11.76, takeProfitRate: 12.48 });
    const { orderId, orders: [parent] } = { orderId: intent.orderId!, orders: stand.standIn.placed.at(-1)!.orders };
    stand.standIn.state.statuses.push({ orderId, permId: 8000 + orderId, clientId: CLIENT, conId: FORD.conId, account: ACCOUNT, action: parent.action, status: 'Inactive', filled: 0, remaining: 1, avgFillPrice: 0, lmtPrice: 12 });
    stand.clock.nowMs += 60_000;
    await engine.service.reconcile();
    assert.equal(engine.journal.get(intent.id)!.state, 'rejected', `${index}: ${engine.journal.get(intent.id)!.detail}`);
    assert.equal(engine.service.riskEngine.killSwitch().on, index === 4, `after ${index + 1} rejections`);
  }
  assert.ok(engine.service.riskEngine.killSwitch().reasons.some(reason => reason.includes('5 orders rejected by IBKR in a row')), engine.service.riskEngine.killSwitch().reasons.join('; '));
  const sent = stand.standIn.placed.length;
  await permitBuy(stand, engine);
  await engine.service.tick();
  assert.equal(stand.standIn.placed.length, sent);
});
