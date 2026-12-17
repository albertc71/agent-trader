// The live IBKR engine: built like the eToro Real engine, held until armed, with the Real caps, its own
// positions only, costs judged from IBKR's what-if, and an ISA mode that is cash only, as VISION.md and
// docs/ibkr-live-engine.md state them. Every check runs the real engine over a stand-in Gateway.

import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { storeOwner } from '../../../environment.ts';
import { createDashboardServer } from '../../../loop/dashboard.ts';
import { createIbkrLiveLoop, IBKR_LIVE_DEFAULTS } from './live-loop.ts';
import { ACCOUNT, approveAll, ATT, CLIENT, FORD, FORD_KEY, fillLastBracket, fillLastSale, GBPUSD, GM, ibkrDraft, KO, live, money, ownLot, permitBuy, readMarket, seedLiveDraft, setup, US_OPEN, VOD } from './live-test-engine.ts';
import type { IbExecution } from './gateway.ts';
import { createIbkrPaperLoop } from './paper-loop.ts';
import { createOrderFlowMonitor } from './order-flow.ts';
import type { Setup, Stand } from './live-test-engine.ts';
import { ibkrKey } from './venue.ts';

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  await new Promise(done => server.close(done));
  return port;
}

// A buy of F placed by hand at IBKR and still working.
const byHand = (extra: { lmtPrice?: number }) =>
  ({ orderId: 900, permId: 999, clientId: 0, conId: FORD.conId, account: ACCOUNT, action: 'BUY' as const, status: 'Submitted' as const, filled: 0, remaining: 4, avgFillPrice: 0, ...extra });
// Four F at 12, or another stock or size of it, with the stop and target the engine would set.
const order = (extra: { units?: number } = {}, contract = FORD) =>
  ({ symbol: contract.symbol, instrument: ibkrKey(contract.conId), units: 4, limitRate: 12, stopLossRate: 11.76, takeProfitRate: 12.48, ...extra });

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
    { name: 'commission in a currency with no rate', setup: { commissionCurrency: 'EUR' }, verdict: /other than US dollars/ },
    // A fill is valued only with its fee in dollars, so pounds on a dollar stock are refused though they could be turned.
    { name: 'commission in pounds on a dollar stock', setup: { commissionCurrency: 'GBP' }, verdict: /other than US dollars/ },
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
  assert.equal((await second.broker.portfolio()).cashCents, 0);
  await assert.rejects(() => second.broker.open(order, 'negative'), /cash is not readable/);
  assert.equal(short.standIn.placed.length, 0);
});

test('the live engine takes only a live account over a stand-in, holds its own folder and runs one per computer', async t => {
  const stand = await setup(t);
  await assert.rejects(() => createIbkrLiveLoop({ ...stand.loopOptions, account: 'DU1234567' }), /not a live account id/);
  const real = { ...stand.standIn.gateway } as typeof stand.standIn.gateway;
  delete (real as unknown as Record<symbol, unknown>)[Object.getOwnPropertySymbols(real)[0]];
  await assert.rejects(() => createIbkrLiveLoop({ ...stand.loopOptions, gateway: real }), /only over a stand-in/);
  const machineLockPort = await freePort();
  await stand.start({ machineLockPort });
  await assert.rejects(() => createIbkrLiveLoop({ ...stand.loopOptions, machineLockPort, dataDir: `${stand.dataDir}-second` }), /A live IBKR engine already runs on this computer/);
});

test('rejection halt: five orders IBKR rejects in a row turn the kill switch on, and a buy that would otherwise be asked for is not', async t => {
  // Four rejections are the control: the same buy of a stock not held is then asked for and sent.
  for (const rejections of [4, 5]) {
    // A small commission, so lots of one share are within the cost limits.
    const stand = await setup(t, { commission: 0.02 });
    // The pause reads the same clock as the fills, or it would not count them.
    const engine = await stand.start({ orderFlow: createOrderFlowMonitor({ now: () => stand.clock.now() }) });
    // Earlier fills keep the orders-per-fill pause, which would otherwise stop the buy of T, out of the way.
    // Each lot is a position, so two leave room for it.
    for (let index = 0; index < 2; index++) {
      await ownLot(stand, engine, 1);
      stand.clock.nowMs += 60_000;
    }
    for (let index = 0; index < rejections; index++) {
      const intent = await engine.journal.submitOpen(engine.broker, order({ units: 1 }));
      const { orderId, orders: [parent] } = { orderId: intent.orderId!, orders: stand.standIn.placed.at(-1)!.orders };
      stand.standIn.state.statuses.push({ orderId, permId: 8000 + orderId, clientId: CLIENT, conId: FORD.conId, account: ACCOUNT, action: parent.action, status: 'Inactive', filled: 0, remaining: 1, avgFillPrice: 0, lmtPrice: 12 });
      stand.clock.nowMs += 60_000;
      await engine.service.reconcile();
      assert.equal(engine.journal.get(intent.id)!.state, 'rejected', `${index}: ${engine.journal.get(intent.id)!.detail}`);
      assert.equal(engine.service.riskEngine.killSwitch().on, index === 4, `after ${index + 1} rejections`);
    }
    const sent = stand.standIn.placed.length;
    await permitBuy(stand, engine, 'T');
    await engine.service.tick();
    approveAll(engine);
    await engine.service.tick();
    assert.equal(stand.standIn.placed.length, rejections === 5 ? sent : sent + 1, `after ${rejections} rejections`);
    if (rejections === 5) assert.ok(engine.service.riskEngine.killSwitch().reasons.some(reason => reason.includes('5 orders rejected by IBKR in a row')), engine.service.riskEngine.killSwitch().reasons.join('; '));
    await engine.close();
  }
});

test('ten approvals: the tenth order, a close, still asks a person, and the eleventh is sent without one', async t => {
  // A small commission, so lots of one share are within the cost limits.
  const stand = await setup(t, { commission: 0.02 });
  const engine = await stand.start({ orderFlow: createOrderFlowMonitor({ now: () => stand.clock.now() }) });
  const lots = [];
  for (let index = 0; index < 5; index++) {
    lots.push(await ownLot(stand, engine, 1));
    // The first four are sold again, which makes nine orders and leaves one lot.
    if (index < 4) {
      const closed = await engine.journal.submitClose(engine.broker, lots[index].positionId, FORD_KEY);
      assert.equal(closed.state, 'accepted', closed.detail ?? '');
      fillLastSale(stand, 12);
    }
    stand.clock.nowMs += 60_000;
    await engine.journal.reconcile(engine.broker);
  }
  await engine.service.reconcile();
  assert.equal(engine.service.getState().real!.approvalsLeft, 1);

  const sent = stand.standIn.placed.length;
  engine.service.setFlatten(true, 'test');
  await engine.service.tick();
  assert.equal(stand.standIn.placed.length, sent, 'the tenth order is not sent before a person approves it');
  assert.deepEqual(stand.standIn.cancelled.includes(lots[4].stop.orderId), false);
  assert.deepEqual(engine.service.getState().real!.approvals.filter(item => item.state === 'waiting').map(item => item.kind), ['close']);
  approveAll(engine);
  await engine.service.tick();
  assert.equal(stand.standIn.placed.length, sent + 1);
  fillLastSale(stand, 12);
  stand.clock.nowMs += 60_000;
  await engine.service.reconcile();
  assert.equal(engine.service.getState().real!.approvalsLeft, 0);

  engine.service.setFlatten(false, 'test');
  await permitBuy(stand, engine, 'T');
  await engine.service.tick();
  await engine.service.tick();
  assert.equal(stand.standIn.placed.length, sent + 2);
  assert.deepEqual(engine.service.getState().real!.approvals.filter(item => item.state === 'waiting'), []);
});

test('three positions: two held and one buy still unfilled leave no room for a fourth', async t => {
  // Two held are the control: the same buy of KO is then asked for.
  for (const pending of [false, true]) {
    const stand = await setup(t, { commission: 0.02 });
    const engine = await stand.start();
    await ownLot(stand, engine, 1, FORD);
    await ownLot(stand, engine, 1, ATT);
    if (pending) {
      stand.clock.nowMs += 60_000;
      await permitBuy(stand, engine, 'GM');
      await engine.service.tick();
      approveAll(engine);
      await engine.service.tick();
      assert.equal(stand.standIn.placed.length, 3, 'the third buy is sent and left unfilled');
    }
    stand.clock.nowMs += 60_000;
    await permitBuy(stand, engine, 'KO');
    await engine.service.tick();
    assert.equal(engine.service.getState().real!.approvals.some(item => item.symbol === 'KO'), !pending);
    if (pending) assert.ok(engine.service.getState().loopEvents.some(event => event.symbol === 'KO' && /3 positions open, the most is 3/.test(event.summary)));
    await engine.close();
  }
});

test('US$250 open: a buy is cut to the room left under the cap with what is held, and refused when there is none', async t => {
  // Four F bought at US$12, with the price risen since: US$200, US$226 and US$252 held.
  for (const [bid, units] of [[50, [4]], [56.5, [1]], [63, []]] as const) {
    const stand = await setup(t);
    const engine = await stand.start();
    await ownLot(stand, engine);
    stand.quotes[FORD.conId] = { ...live(FORD.conId, bid, bid + 0.01), sourceTimeMs: stand.clock.nowMs };
    await permitBuy(stand, engine, 'T');
    await engine.service.tick();
    // A buy of T is US$12 a share.
    assert.deepEqual(engine.service.getState().real!.approvals.map(item => item.units), units, `price ${bid}`);
    await engine.close();
  }
});

test('day loss: US$25 lost in a day pauses buys, and US$24.80 does not', async t => {
  // Four F bought at US$12: a bid of 5.80 is US$24.80 down, 5.70 is US$25.20 down.
  for (const [bid, paused] of [[5.8, false], [5.7, true]] as const) {
    const stand = await setup(t);
    const engine = await stand.start();
    await ownLot(stand, engine);
    await engine.service.tick();
    stand.clock.nowMs += 60_000;
    stand.quotes[FORD.conId] = { ...live(FORD.conId, bid, bid + 0.01), sourceTimeMs: stand.clock.nowMs };
    await permitBuy(stand, engine, 'T');
    await engine.service.tick();
    assert.equal(engine.service.getState().account.dayPaused, paused, `bid ${bid}`);
    assert.equal(engine.service.getState().real!.approvals.some(item => item.symbol === 'T'), !paused, `bid ${bid}`);
    await engine.close();
  }
});

test('one account and mode a folder: an approval given in it cannot be spent by another account or an ISA', async t => {
  const stand = await setup(t);
  const engine = await stand.start();
  await permitBuy(stand, engine);
  await engine.service.tick();
  approveAll(engine);
  await engine.close();
  await assert.rejects(() => stand.start({ account: 'U7654321' }), /belongs to the engine for account U1234567 margin/);
  stand.summary.splice(0, stand.summary.length, ...money('GBP', '1000'));
  await assert.rejects(() => stand.start({ isa: true }), /belongs to the engine for account U1234567 margin/);
  // Another API client would find none of this one's orders.
  await assert.rejects(() => stand.start({ clientId: CLIENT + 1 }), /belongs to the engine for account U1234567 margin client 4/);
  assert.equal(stand.standIn.placed.length, 0);
});

test('folders apart: the paper engine refuses the live folder, and the live engine a paper one', async t => {
  const stand = await setup(t);
  await (await stand.start()).close();
  const paper = { dataDir: stand.dataDir, gateway: stand.standIn.gateway, account: 'DU1234567', clientId: CLIENT, clock: stand.clock, stocks: stand.loopOptions.stocks, protection: 'verified' as const };
  assert.throws(() => createIbkrPaperLoop(paper), /ibkr-real-recorded/);
  const folder = `${stand.dataDir}-paper`;
  await createIbkrPaperLoop({ ...paper, dataDir: folder }).close();
  await assert.rejects(() => stand.start({ dataDir: folder }), /belongs to a recorded IBKR engine/);
});

test('cash already promised: the charges of a working buy of its own, and a buy placed by hand, come out of the cash', async t => {
  // Each buy is US$48 and US$0.39 of charges, so two need US$96.78. In an ISA each also pays US$0.0144 to convert,
  // two need US$96.82, and £77.46 and £77.45 are US$96.82 and US$96.81 at a bid of 1.25.
  const accounts = [{ isa: false, enough: '96.78', short: '96.50' }, { isa: true, enough: '77.46', short: '77.45' }];
  for (const { isa, enough, short } of accounts) {
    for (const [cash, second] of [[short, false], [enough, true]] as const) {
      const note = `${isa ? 'ISA' : 'margin'} ${cash}`;
      const own = await setup(t, { isa, cash });
      const engine = await own.start();
      await engine.broker.open(order(), 'first');
      const outcome = await engine.broker.open(order(), 'second').then(() => 'sent', (error: Error) => error.message);
      assert.match(outcome, second ? /sent/ : /does not borrow/, note);
      await engine.close();

      const hand = await setup(t, { isa, cash });
      const beside = await hand.start();
      hand.standIn.state.statuses.push(byHand({ lmtPrice: 12 }));
      const placed = await beside.broker.open(order(), 'beside').then(() => 'sent', (error: Error) => error.message);
      assert.match(placed, second ? /sent/ : /does not borrow/, note);
      await beside.close();
    }
  }
  const market = await setup(t);
  const engine = await market.start();
  market.standIn.state.statuses.push(byHand({}));
  await assert.rejects(() => engine.broker.open(order(), 'unpriced'), /names no contract, size or limit price/);
  assert.equal(market.standIn.placed.length, 0);
});

test('cash already promised: a working buy of its own that IBKR reports at another price or size holds buys', async t => {
  // One report, or two of the same order of which only one agrees, in either order.
  for (const reports of [[{ lmtPrice: 12.25 }], [{ remaining: 5 }], [{}, { lmtPrice: 12.25 }], [{ lmtPrice: 12.25 }, {}]]) {
    const stand = await setup(t);
    const engine = await stand.start();
    await engine.broker.open(order(), 'first');
    const [parent] = stand.standIn.placed[0].orders;
    for (const changed of reports) stand.standIn.state.statuses.push({ orderId: parent.orderId, permId: 7000 + parent.orderId, clientId: CLIENT, conId: FORD.conId, account: ACCOUNT, action: 'BUY', status: 'Submitted', filled: 0, remaining: 4, avgFillPrice: 0, lmtPrice: 12, ...changed });
    await assert.rejects(() => engine.broker.open(order({}, ATT), 'second'), /another size or limit/, JSON.stringify(reports));
    assert.equal(stand.standIn.placed.length, 1);
    await engine.close();
  }
});

test('refreshed costs: the broker judges the costs it reads itself before it writes', async t => {
  // The raw order path, past the guard: US$1 commission on US$48 is over 1%.
  const stand = await setup(t, { commission: 1 });
  const engine = await stand.start();
  await assert.rejects(() => engine.broker.open(order(), 'dear'), /costs are 2\.17% of the buy, over 1%/);
  assert.equal(stand.standIn.placed.length, 0);
});

test('fresh quotes: an old or undated stock quote or pound rate buys nothing, and a quote that ages before the write is not sent', async t => {
  for (const sourceTimeMs of [US_OPEN - 61_000, null]) {
    const stock = await setup(t);
    const engine = await stock.start();
    stock.quotes[FORD.conId] = { ...live(FORD.conId, 11.99, 12), sourceTimeMs };
    await assert.rejects(() => engine.broker.open(order(), 'old'), /no source time within the last 60 seconds/);
    assert.equal(stock.standIn.placed.length, 0);
    await engine.close();

    const isa = await setup(t, { isa: true });
    const sterling = await isa.start();
    isa.quotes[GBPUSD.conId] = { ...live(GBPUSD.conId, 1.25, 1.26), sourceTimeMs };
    assert.equal((await sterling.broker.portfolio()).cashCents, 0);
    await assert.rejects(() => sterling.broker.open(order(), 'old-pound'), /pound rate has no source time/);
    assert.equal(isa.standIn.placed.length, 0);
    await sterling.close();
  }
  const stand = await setup(t);
  const next = stand.standIn.gateway.nextOrderId.bind(stand.standIn.gateway);
  stand.standIn.gateway.nextOrderId = async () => { stand.clock.nowMs += 2_000; return next(); };
  const engine = await stand.start();
  stand.quotes[FORD.conId] = { ...live(FORD.conId, 11.99, 12), sourceTimeMs: stand.clock.nowMs - 59_000 };
  await assert.rejects(() => engine.broker.open(order(), 'aged'), /too old to send it/);
  assert.equal(stand.standIn.placed.length, 0);
  // The reservation for a buy placed by hand rests on that stock's quote, which ages the same way.
  delete stand.quotes[FORD.conId];
  stand.quotes[FORD.conId] = { ...live(FORD.conId, 11.99, 12), sourceTimeMs: stand.clock.nowMs };
  stand.standIn.state.statuses.push({ ...byHand({ lmtPrice: 12 }), conId: ATT.conId });
  stand.quotes[ATT.conId] = { ...live(ATT.conId, 11.99, 12), sourceTimeMs: stand.clock.nowMs - 59_000 };
  await assert.rejects(() => engine.broker.open(order(), 'aged-reservation'), /too old to send it/);
  assert.equal(stand.standIn.placed.length, 0);
});

test('holdings must cover the own book: a short or doubled report buys nothing and sells nothing, and it is read again after the cancel', async t => {
  const reports: [string, (stand: Stand) => void, RegExp][] = [
    ['short', stand => { stand.positions[0].pos = 2; }, /fewer than the 4/],
    ['two reports of two', stand => { stand.positions[0].pos = 2; stand.positions.push({ ...stand.positions[0] }); }, /2 times, so the holding cannot be read/],
  ];
  for (const [name, spoil, reason] of reports) {
    const stand = await setup(t);
    const engine = await stand.start();
    const lot = await ownLot(stand, engine);
    spoil(stand);
    await assert.rejects(() => engine.broker.close(lot.positionId, FORD_KEY, 'close'), reason, name);
    assert.deepEqual([stand.standIn.placed.length, stand.standIn.cancelled.length], [1, 0], name);
    await assert.rejects(() => engine.broker.open(order({}, ATT), 'buy'), reason, name);
    assert.equal((await engine.broker.portfolio()).positions[0].units, null, name);
    await engine.close();
  }
  const stand = await setup(t);
  const cancel = stand.standIn.gateway.cancel.bind(stand.standIn.gateway);
  stand.standIn.gateway.cancel = async (...args) => { await cancel(...args); stand.positions[0].pos = 2; };
  const engine = await stand.start();
  const lot = await ownLot(stand, engine);
  await assert.rejects(() => engine.broker.close(lot.positionId, FORD_KEY, 'after'), /nothing is sold/);
  assert.equal(stand.standIn.placed.length, 1);
});

// VISION.md: no plan approval is needed to hold orders with HALT or close the strategy's own lots with Flatten.
test('flatten: without an approved plan, HALT holds orders and Flatten sells only the engine\'s own shares after HALT clears', async t => {
  const stand = await setup(t);
  const engine = await stand.start({ liveBuySource: 'approved-plan' });
  const lot = await ownLot(stand, engine);
  // A holding the engine did not buy, a short, and cash IBKR no longer reports.
  stand.positions.push({ account: ACCOUNT, conId: VOD.conId, pos: 500, avgCost: 1 }, { account: ACCOUNT, conId: ATT.conId, pos: -100, avgCost: 12 });
  stand.summary.find(row => row.tag === 'TotalCashValue')!.value = '';
  assert.equal(engine.service.getState().plans.liveReview?.us, null);
  engine.service.setKillSwitch(true, 'test');
  engine.service.setFlatten(true, 'test');
  await engine.service.tick();
  assert.equal(stand.standIn.placed.length, 1);
  assert.deepEqual(stand.standIn.cancelled, []);
  engine.service.setKillSwitch(false, 'test');
  await engine.service.tick();
  approveAll(engine);
  await engine.service.tick();
  assert.deepEqual(stand.standIn.placed.slice(1).map(item => [item.contract.conId, item.orders.map(sale => [sale.action, sale.totalQuantity])]), [[FORD.conId, [['SELL', 4]]]]);
  assert.deepEqual([...stand.standIn.cancelled].sort(), [lot.stop.orderId, lot.target.orderId].sort());
});

test('a read that fails before anything is written is a refusal, never an unknown order', async t => {
  const stand = await setup(t);
  const down = new Set<'quote' | 'executions'>();
  const { quote, executions } = stand.standIn.gateway;
  const timeOut = () => Promise.reject(new Error('Gateway timed out'));
  stand.standIn.gateway.quote = conId => down.has('quote') ? timeOut() : quote(conId);
  stand.standIn.gateway.executions = () => down.has('executions') ? timeOut() : executions();
  const engine = await stand.start();
  const lot = await ownLot(stand, engine);
  down.add('quote');
  const bought = await engine.journal.submitOpen(engine.broker, order({}, ATT));
  assert.equal(bought.state, 'refused', bought.detail ?? '');
  down.delete('quote');
  down.add('executions');
  const closed = await engine.journal.submitClose(engine.broker, lot.positionId, FORD_KEY);
  assert.equal(closed.state, 'refused', closed.detail ?? '');
  assert.equal(stand.standIn.placed.length, 1);
});

test('what a launcher gets: no broker or journal to order through, and a page that says it is a stand-in', async t => {
  const stand = await setup(t);
  const engine = await createIbkrLiveLoop(stand.loopOptions);
  stand.defer(() => engine.close());
  assert.deepEqual(Object.keys(engine).sort(), ['close', 'isa', 'limits', 'ordersArmed', 'owner', 'service']);
  const server = createDashboardServer(engine.service, { environment: 'real', standIn: 'IBKR stand-in' });
  const { url } = await server.listen(0);
  stand.defer(() => server.close());
  const page = await (await fetch(url)).text();
  assert.match(page, /IBKR stand-in: a scripted stand-in\. No order leaves this computer/);
  assert.match(page, /Send this order to the IBKR stand-in once it passes every check again\?/);
  assert.doesNotMatch(page, /this real-money order/);
});

// The approved plan and signed strategy may each authorize buys, but neither backs up the other.
test('IBKR Live never falls back to a signed signal when the selected plan is unapproved', async t => {
  const stand = await setup(t);
  const engine = await stand.start({ liveBuySource: 'approved-plan' });
  await permitBuy(stand, engine);
  const id = seedLiveDraft(stand, engine, 'F', false);
  await engine.service.tick();
  assert.deepEqual(engine.service.getState().real?.approvals, []);
  assert.equal(engine.service.getState().plans.liveReview?.us?.status, 'closed');
  assert.equal(engine.service.approveSessionPlan('us', id), false);
  assert.equal(stand.standIn.placed.length, 0);
});

// A reviewable draft must survive draining outstanding work, but shutdown must cancel it.
test('IBKR Live drains its asynchronous draft on flush and cancels it on stop', async t => {
  for (const operation of ['flush', 'stop'] as const) {
    const stand = await setup(t);
    stand.clock.nowMs = Date.parse('2026-12-07T14:15:00.000Z');
    let finish: (() => void) | undefined;
    let observed: AbortSignal | undefined;
    const engine = await stand.start({ liveBuySource: 'approved-plan', runLivePlanner: ({ signal, now }) => new Promise((resolve, reject) => {
      observed = signal;
      const draft = ibkrDraft('F', now());
      finish = () => resolve(draft);
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    }) });
    await engine.service.tick();
    assert.ok(observed && finish, operation);
    const draining = engine.service[operation]();
    try {
      await new Promise<void>(done => setImmediate(done));
      assert.equal(observed.aborted, operation === 'stop', operation);
    } finally {
      finish();
      await draining;
    }
    assert.equal(engine.service.getState().plans.liveReview?.us?.status ?? null, operation === 'flush' ? 'pending' : null);
  }
});

// VISION.md distinguishes a reviewed session plan from a signed strategy; the dashboard names the source.
test('the IBKR dashboard labels an approved-plan order with the short plan ID', async t => {
  const stand = await setup(t);
  const engine = await stand.start({ liveBuySource: 'approved-plan' });
  await readMarket(stand, engine);
  const id = seedLiveDraft(stand, engine);
  await engine.service.tick();
  const server = createDashboardServer(engine.service, { environment: 'real', standIn: 'IBKR stand-in' });
  const { url } = await server.listen(0);
  stand.defer(() => server.close());
  const script = /<script>([\s\S]*?)<\/script>/.exec(await (await fetch(url)).text())?.[1];
  assert.ok(script);
  const elements = new Map<string, { dataset: object; addEventListener: () => void; innerHTML: string; textContent: string }>();
  const document = { getElementById(id: string) {
    if (!elements.has(id)) elements.set(id, { dataset: {}, addEventListener() {}, innerHTML: '', textContent: '' });
    return elements.get(id);
  } };
  const refresh = () => runInNewContext(`${script}\nrefresh()`, { document, fetch: (path: string) => fetch(new URL(path, url)), setInterval() {} });
  await refresh();
  const rows = elements.get('approvals-container')!.innerHTML;
  assert.ok(rows.includes(`Buy on approved plan <span class="mono">${id.slice(0, 12)}</span>`), rows);
  assert.ok(!rows.includes(id), rows);
  assert.match(elements.get('status-line')!.textContent, /^Buy source: approved session plan \|/);
  assert.doesNotMatch(elements.get('status-line')!.textContent, /Jev/);
  engine.service.setKillSwitch(true, 'operator');
  await refresh();
  assert.match(elements.get('halt-line')!.textContent, /Session planner paused: kill switch on/);
  assert.doesNotMatch(elements.get('halt-line')!.textContent, /Jev/);
});

test('held marks: a held stock with no current quote leaves the book unvalued, and the open cap holds at the write', async t => {
  const stand = await setup(t);
  const engine = await stand.start();
  await ownLot(stand, engine);
  await engine.service.tick();
  stand.clock.nowMs += 120_000;
  stand.quotes[FORD.conId] = { ...live(FORD.conId, 11.99, 12), sourceTimeMs: stand.clock.nowMs - 61_000 };
  await permitBuy(stand, engine, 'T');
  await engine.service.tick();
  assert.deepEqual(engine.service.getState().real!.approvals, []);
  await assert.rejects(() => engine.broker.open(order({}, ATT), 'old-mark'), /no current price/);
  // Four shares now worth US$252, over the cap whatever the guard marked them at.
  stand.quotes[FORD.conId] = { ...live(FORD.conId, 63, 63.01), sourceTimeMs: stand.clock.nowMs };
  await assert.rejects(() => engine.broker.open(order({}, ATT), 'moved'), /over its US\$250\.00 open cap/);
  // Another contract's answer, or a crossed market, is no price for the held stock.
  for (const wrong of [live(KO.conId, 11.99, 12), live(FORD.conId, 12.5, 12)]) {
    stand.quotes[FORD.conId] = { ...wrong, sourceTimeMs: stand.clock.nowMs };
    assert.deepEqual(await engine.broker.rates([FORD.conId]), []);
    await assert.rejects(() => engine.broker.open(order({}, ATT), 'wrong-quote'), /no current price/);
  }
  assert.equal(stand.standIn.placed.length, 1);
});

test('shares sold elsewhere during the wait for the sale: the dispatch refuses it', async t => {
  const stand = await setup(t);
  const engine = await stand.start();
  const lot = await ownLot(stand, engine);
  await assert.rejects(() => engine.broker.close(lot.positionId, FORD_KEY, 'late', orderId => { if (orderId !== undefined) stand.positions[0].pos = 2; }), /no longer holds the shares/);
  assert.equal(stand.standIn.placed.length, 1);
});

test('a later read that fails before the first cancel is a refusal too', async t => {
  // Each read of executions a close makes before it cancels anything.
  for (const failing of [1, 2, 3]) {
    const stand = await setup(t);
    let reads = Infinity;
    const { executions } = stand.standIn.gateway;
    stand.standIn.gateway.executions = () => --reads === 0 ? Promise.reject(new Error('Gateway timed out')) : executions();
    const engine = await stand.start();
    const lot = await ownLot(stand, engine);
    reads = failing;
    const closed = await engine.journal.submitClose(engine.broker, lot.positionId, FORD_KEY);
    assert.equal(closed.state, 'refused', `read ${failing}: ${closed.detail}`);
    assert.deepEqual(stand.standIn.cancelled, []);
    await engine.close();
  }
});

test('the loaded limits cannot be changed through what a launcher gets', async t => {
  const stand = await setup(t);
  const engine = await createIbkrLiveLoop(stand.loopOptions);
  stand.defer(() => engine.close());
  const state = engine.service.getState();
  for (const limits of [engine.limits, state.real!.limits]) assert.throws(() => { (limits as { approvalsRequired: number }).approvalsRequired = 0; }, TypeError);
  assert.throws(() => { (state.limits as { maxPositions: number }).maxPositions = 10; }, TypeError);
  assert.throws(() => { (state.limits.buyRatings as string[]).push('Sell'); }, TypeError);
});

test('its own limits: with the two files apart, the engine follows config/risk-ibkr-real.json', async t => {
  // A copy of the program whose IBKR file is tighter than eToro's, run with no --risk-config.
  const copy = mkdtempSync(join(tmpdir(), 'ibkr-own-limits-'));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  const root = fileURLToPath(new URL('../../../../', import.meta.url));
  for (const name of ['src', 'config', 'package.json']) cpSync(join(root, name), join(copy, name), { recursive: true });
  symlinkSync(join(root, 'node_modules'), join(copy, 'node_modules'), 'junction');
  const file = join(copy, 'config', 'risk-ibkr-real.json');
  writeFileSync(file, readFileSync(file, 'utf8').replace('"maxOrderCents": 5000', '"maxOrderCents": 2500'));
  const harness = await import(pathToFileURL(join(copy, 'src/broker/adapters/ibkr/live-test-engine.ts')).href) as typeof import('./live-test-engine.ts');
  const stand = await harness.setup(t);
  const engine = await stand.start();
  await harness.permitBuy(stand, engine);
  await engine.service.tick();
  // US$25 buys two shares at US$12; eToro's US$50 would buy four.
  assert.deepEqual(engine.service.getState().real!.approvals.map(item => item.units), [2]);
});

test('day loss at the write: a fall read after the buy was judged holds it by the loss rules before it is sent', async t => {
  // Four F bought at US$12 fall while IBKR is asked the costs of a buy of T: about US$10, US$14 and US$25 down of the US$250 book.
  // The book is its US$250 cap plus four shares at the ask, less their US$48.35 cost.
  for (const [bid, sent, paused, halted, equity] of [[9.5, true, false, false, 23969], [8.5, false, false, false, 23569], [5.7, false, true, true, 22449]] as const) {
    const stand = await setup(t);
    let falling = false;
    const whatIf = stand.standIn.gateway.whatIf;
    stand.standIn.gateway.whatIf = (contract, asked) => {
      if (falling) stand.quotes[FORD.conId] = { ...live(FORD.conId, bid, bid + 0.01), sourceTimeMs: (stand.clock.nowMs += 100) };
      return whatIf(contract, asked);
    };
    const engine = await stand.start();
    await ownLot(stand, engine);
    stand.clock.nowMs += 60_000;
    await permitBuy(stand, engine, 'T');
    await engine.service.tick();
    approveAll(engine);
    stand.clock.nowMs += 1_000;
    falling = true;
    const judged = stand.clock.nowMs;
    await engine.service.tick();
    assert.equal(stand.standIn.placed.length, sent ? 2 : 1, `bid ${bid}`);
    const account = engine.service.getState().account;
    assert.deepEqual([account.dayPaused, account.drawdownHalted], [paused, halted], `bid ${bid}`);
    // The dashboard shows the reading the rules ran on.
    // Four shares at the ask.
    const value = bid === 9.5 ? 3804 : bid === 8.5 ? 3404 : 2284;
    assert.deepEqual([account.equityCents, account.positions[0].currentPrice, account.positions[0].valueCents, Date.parse(account.at!) > judged],
      [equity, Math.round((bid + 0.01) * 100) / 100, value, true], `bid ${bid}`);
    await engine.close();
  }
});

test('own positions only: a stock the account is short, or reports twice, is not bought, and others are', async t => {
  for (const rows of [[-4], [2, 2]]) {
    const stand = await setup(t);
    const engine = await stand.start();
    stand.positions.push(...rows.map(pos => ({ account: ACCOUNT, conId: ATT.conId, pos, avgCost: 12 })));
    await assert.rejects(() => engine.broker.open(order({}, ATT), 'short'), /short this stock or reports it twice/, `${rows}`);
    assert.equal(stand.standIn.placed.length, 0);
    await engine.broker.open(order({}, GM), 'other');
    assert.equal(stand.standIn.placed.length, 1);
    await engine.close();
  }
});

test('cash already promised: cash, a working buy or a holding that changes during the wait for the buy refuses it at dispatch', async t => {
  const changes: [string, (stand: Stand) => void][] = [
    ['a buy by hand', stand => { stand.standIn.state.statuses.push(byHand({ lmtPrice: 12 })); }],
    ['less cash', stand => { stand.summary.find(row => row.tag === 'TotalCashValue')!.value = '50'; }],
    ['a short', stand => { stand.positions.push({ account: ACCOUNT, conId: FORD.conId, pos: -4, avgCost: 12 }); }],
  ];
  for (const [name, change] of changes) {
    const stand = await setup(t);
    const next = stand.standIn.gateway.nextOrderId.bind(stand.standIn.gateway);
    stand.standIn.gateway.nextOrderId = async () => { change(stand); return next(); };
    const engine = await stand.start();
    await assert.rejects(() => engine.broker.open(order(), 'changed'), /changed after the buy was checked/, name);
    assert.equal(stand.standIn.placed.length, 0, name);
    await engine.close();
  }
});

test('day loss at the write: a stop that fills during the wait for the next order number refuses the buy at dispatch', async t => {
  // Four F stopped out at US$5.70, while the cash still reads as before. IBKR may show the fill in any one of
  // the order's status, its executions or the holding first.
  const signs: [string, (stand: Stand, stop: number) => void][] = [
    ['status', (stand, stop) => { Object.assign(stand.standIn.state.statuses.find(item => item.orderId === stop)!, { filled: 4, remaining: 0, status: 'Filled' }); }],
    ['execution', (stand, stop) => { stand.standIn.state.executions.push({ execId: `0001.${stop}.01`, orderId: stop, permId: 7000 + stop, clientId: CLIENT, conId: FORD.conId,
      account: ACCOUNT, side: 'SLD', shares: 4, price: 5.7, at: new Date(stand.clock.nowMs).toISOString(), commission: 0.35, commissionCurrency: 'USD' }); }],
    ['holding', stand => { stand.positions[0].pos = 0; }],
  ];
  for (const [name, fill] of signs) {
    const stand = await setup(t);
    const next = stand.standIn.gateway.nextOrderId.bind(stand.standIn.gateway);
    let stop: number | null = null;
    stand.standIn.gateway.nextOrderId = async () => { if (stop !== null) fill(stand, stop); return next(); };
    const engine = await stand.start();
    stop = (await ownLot(stand, engine)).stop.orderId;
    await assert.rejects(() => engine.broker.open(order({}, ATT), 'stopped'), /changed after the buy was checked/, name);
    assert.equal(stand.standIn.placed.length, 1, name);
    await engine.close();
  }
});

test('day loss at the write: a fill whose execution changes or is contradicted during that wait refuses the buy, and a repeat does not', async t => {
  // IBKR repeats one execution id whole when nothing changed; another fee or price under it leaves the lot's cost unreadable.
  const reads: [string, boolean, (rows: IbExecution[]) => void][] = [
    ['an exact repeat', true, rows => { rows.push({ ...rows[0] }); }],
    ['another fee', false, rows => { rows[0].commission = 0.5; }],
    ['a second row with another price', false, rows => { rows.push({ ...rows[0], price: 11 }); }],
  ];
  for (const [name, sent, change] of reads) {
    const stand = await setup(t);
    const next = stand.standIn.gateway.nextOrderId.bind(stand.standIn.gateway);
    let owned = false;
    stand.standIn.gateway.nextOrderId = async () => { if (owned) change(stand.standIn.state.executions); return next(); };
    const engine = await stand.start();
    await ownLot(stand, engine);
    owned = true;
    const buy = () => engine.broker.open(order({}, ATT), 'reread');
    if (sent) await buy();
    else await assert.rejects(buy, /changed after the buy was checked/, name);
    assert.equal(stand.standIn.placed.length, sent ? 2 : 1, name);
    await engine.close();
  }
});

test('cash already promised: an unchanged working buy at a price with no exact binary cents holds no buy', async t => {
  // 8.05 x 4 is a hair over 3,220 cents in binary.
  const stand = await setup(t, { commission: 0.02, quotes: { [FORD.conId]: live(FORD.conId, 8.04, 8.05) } });
  const engine = await stand.start();
  await engine.broker.open({ ...order(), limitRate: 8.05, stopLossRate: 7.9, takeProfitRate: 8.37 }, 'first');
  const [parent] = stand.standIn.placed[0].orders;
  stand.standIn.state.statuses.push({ orderId: parent.orderId, permId: 7000 + parent.orderId, clientId: CLIENT, conId: FORD.conId, account: ACCOUNT, action: 'BUY', status: 'Submitted', filled: 0, remaining: 4, avgFillPrice: 0, lmtPrice: 8.05 });
  await engine.broker.open(order({}, ATT), 'second');
  assert.equal(stand.standIn.placed.length, 2);
});

test('one account and mode a folder: options changed while the engine starts do not change whose folder it is', async t => {
  const stand = await setup(t);
  const options = { ...stand.loopOptions };
  const starting = createIbkrLiveLoop(options);
  options.account = 'U7654321';
  options.clientId = CLIENT + 1;
  await (await starting).close();
  await assert.rejects(() => stand.start({ account: 'U7654321', clientId: CLIENT + 1 }), /belongs to the engine for account U1234567 margin client 4/);
  await assert.doesNotReject(async () => { await (await stand.start()).close(); });
});

test('day loss at the write: a lot sold or cut since the loss check is not a price, and the buy waits for a fresh check', async t => {
  // A stop fills all four F, or one of them, while IBKR is asked the costs of a buy of T.
  for (const shares of [4, 1]) {
    const stand = await setup(t);
    let stop: number | null = null;
    const whatIf = stand.standIn.gateway.whatIf;
    stand.standIn.gateway.whatIf = (contract, asked) => {
      if (stop !== null) {
        const row = stand.standIn.state.statuses.find(item => item.orderId === stop)!;
        Object.assign(row, { filled: shares, remaining: 4 - shares, status: shares === 4 ? 'Filled' : 'Submitted' });
        if (shares === 4) for (const item of stand.standIn.state.statuses) if (item.action === 'SELL' && item.orderId !== stop) item.status = 'Cancelled';
        stand.standIn.state.executions.push({ execId: `0001.${stop}.01`, orderId: stop, permId: row.permId, clientId: CLIENT, conId: FORD.conId, account: ACCOUNT,
          side: 'SLD', shares, price: 12, at: new Date(stand.clock.nowMs).toISOString(), commission: 0.35, commissionCurrency: 'USD' });
        stand.positions[0].pos = 4 - shares;
        stop = null;
      }
      return whatIf(contract, asked);
    };
    const engine = await stand.start();
    const lot = await ownLot(stand, engine);
    stand.clock.nowMs += 60_000;
    await permitBuy(stand, engine, 'T');
    await engine.service.tick();
    approveAll(engine);
    stop = lot.stop.orderId;
    await engine.service.tick();
    assert.equal(stand.standIn.placed.length, 1, `${shares} sold`);
    assert.match(engine.journal.ordersSince(['open'], '1970-01-01T00:00:00.000Z', 10).map(intent => intent.detail).join(' '), /lots held changed since the loss check/, `${shares} sold`);
    await engine.close();
  }
});

test('US$250 open: a buy whose fill IBKR reports before its executions holds buys, and not exits', async t => {
  // Filled, partly filled and working, and partly filled and cancelled.
  for (const report of [{ status: 'Filled', filled: 4, remaining: 0 }, { status: 'Submitted', filled: 2, remaining: 2 }, { status: 'Cancelled', filled: 2, remaining: 2 }] as const) {
    const stand = await setup(t);
    const engine = await stand.start();
    const lot = await ownLot(stand, engine);
    await engine.broker.open(order({}, ATT), 'first');
    const [parent] = stand.standIn.placed.at(-1)!.orders;
    stand.standIn.state.statuses.push({ orderId: parent.orderId, permId: 7000 + parent.orderId, clientId: CLIENT, conId: ATT.conId, account: ACCOUNT, action: 'BUY', avgFillPrice: 12, lmtPrice: 12, ...report });
    await assert.rejects(() => engine.broker.open(order({}, GM), 'second'), /executions do not match/, report.status);
    assert.equal(stand.standIn.placed.length, 2, report.status);
    await engine.broker.close(lot.positionId, FORD_KEY, 'exit');
    assert.equal(stand.standIn.placed.length, 3, report.status);
    await engine.close();
  }
});

test('day loss: a stop, target or sale whose fill IBKR reports before its execution holds buys, and not other exits', async t => {
  // Four F bought at US$12 are stopped out at US$5.70, a US$25.20 loss before fees, while the holding lags.
  for (const [role, filled] of [['stop', 4], ['target', 2], ['sale', 4]] as const) {
    const stand = await setup(t);
    const engine = await stand.start();
    const ford = await ownLot(stand, engine);
    stand.clock.nowMs += 60_000;
    const other = await ownLot(stand, engine, 4, ATT);
    let target = ford[role === 'target' ? 'target' : 'stop'];
    if (role === 'sale') {
      await engine.broker.close(ford.positionId, FORD_KEY, 'leave');
      target = stand.standIn.placed.at(-1)!.orders[0];
      stand.standIn.state.statuses.push({ orderId: target.orderId, permId: 7000 + target.orderId, clientId: CLIENT, conId: FORD.conId, account: ACCOUNT, action: 'SELL', status: 'Submitted', filled: 0, remaining: 4, avgFillPrice: 0, lmtPrice: target.lmtPrice });
    }
    Object.assign(stand.standIn.state.statuses.find(item => item.orderId === target.orderId)!, { filled, remaining: 4 - filled, status: filled === 4 ? 'Filled' : 'Submitted' });
    const sent = stand.standIn.placed.length;
    await assert.rejects(() => engine.broker.open(order({}, GM), 'blind'), /executions do not match/, role);
    assert.equal(stand.standIn.placed.length, sent, role);
    await engine.broker.close(other.positionId, ibkrKey(ATT.conId), 'exit');
    assert.equal(stand.standIn.placed.length, sent + 1, role);
    await engine.close();
  }
});
