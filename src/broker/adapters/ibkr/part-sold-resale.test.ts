// Intent, as asked: after IBKR fills part of a lot's sale and cancels the rest, the IBKR paper engine sells the unsold
// rest, sized from the units left, once the journal's terminal-partial close is resolved, including on a halt or a
// flatten. The bounded checks own which sale endings free the lot (sale-release-formal.test.ts) and when IBKR's
// position lets the rest be sold (part-sold-resale-formal.test.ts); these follow it through the order journal and the
// risk engine of the trading loop. The live engine shares the sale code but keeps such a lot for a person, as it did
// before; one example holds it to that.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OpenOrder } from '../../adapter.ts';
import { loadPlannerConfig } from '../../../planner/config.ts';
import { loadRiskConfig } from '../../../risk/config.ts';
import { createGatewayStandIn } from './gateway-stand-in.ts';
import type { IbExecution, IbOrderStatus } from './gateway.ts';
import { ACCOUNT as LIVE_ACCOUNT, CLIENT, FORD, FORD_KEY, ownLot, setup } from './live-test-engine.ts';
import { createIbkrPaperLoop } from './paper-loop.ts';
import { ibkrKey } from './venue.ts';

const ACCOUNT = 'DU1234567';
const AAPL = { conId: 265598, symbol: 'AAPL', currency: 'USD', exchange: 'SMART', primaryExch: 'NASDAQ', secType: 'STK', orderTypes: 'LMT,STP,MKT' };
const order: OpenOrder = { symbol: 'AAPL', instrument: ibkrKey(265598), units: 4, limitRate: 238.5, stopLossRate: 233.7349, takeProfitRate: 248.0401 };
const POSITION = { positionId: 100, instrument: order.instrument, symbol: 'AAPL', valueCents: 95_400 };
const MARKET = { instrument: order.instrument, exchangeOpen: true, currentlyTradable: true };
const SUMMARY = [{ tag: 'TotalCashValue', value: '99000', currency: 'USD' }, { tag: 'NetLiquidation', value: '100000', currency: 'USD' }];
// Thursday 10 December 2026, 15:30 UTC: inside US regular hours.
const NOW = Date.parse('2026-12-10T15:30:00.000Z');
const HOUR = 60 * 60_000;
const sell = (patch: Partial<IbOrderStatus>): IbOrderStatus => ({ orderId: 101, permId: 7101, status: 'Submitted', filled: 0, remaining: 4, avgFillPrice: 0, clientId: 3, conId: 265598, account: ACCOUNT, action: 'SELL', ...patch });
const HELD = () => [{ ...sell({ orderId: 100, permId: 7100, status: 'Filled', filled: 4, remaining: 0, avgFillPrice: 238.5 }), action: 'BUY' as const }, sell({}), sell({ orderId: 102, permId: 7102 })];
const BOUGHT: IbExecution = { execId: '0000e0d5.65a12345.01.01', orderId: 100, permId: 7100, clientId: 3, conId: 265598, account: ACCOUNT, side: 'BOT', shares: 4, price: 238.5, at: '2026-12-10T15:30:01Z', commission: 1.4, commissionCurrency: 'USD' };
const sold = (orderId: number, permId: number, shares: number, n: number): IbExecution => ({ ...BOUGHT, execId: `0000e0d5.65a124${n}0.01.01`, orderId, permId, side: 'SLD', shares, price: 236, at: '2026-12-10T17:31:00Z', commission: 1, commissionCurrency: 'USD' });

// A trading loop holding one lot of 4 AAPL bought through the journal two hours ago, with its stop (101) and target
// (102) resting and IBKR's position showing the 4 shares; then a close whose sale IBKR fills 1 share of and cancels.
async function partSoldLoop(dir: string) {
  let at = NOW;
  const clock = { now: () => at, sleep: async (ms: number) => { at += ms; } };
  const positions = [{ account: ACCOUNT, conId: 265598, pos: 4, avgCost: 238.85 }];
  const hook: { afterCall?: (call: string) => void } = {};
  const standIn = createGatewayStandIn({ contracts: [AAPL], summary: SUMMARY, positions, accountValues: [{ tag: 'TradingType-S', value: 'STKNOPT', currency: '' }],
    afterCall: call => hook.afterCall?.(call) });
  const loop = createIbkrPaperLoop({ dataDir: join(dir, 'loop'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, protection: 'verified', clock,
    stocks: [{ symbol: 'AAPL', market: 'US' }], riskConfig: loadRiskConfig(), plannerConfig: loadPlannerConfig() });
  standIn.managedAccounts(ACCOUNT);
  await loop.journal.submitOpen(loop.broker, order);
  standIn.state.statuses = HELD();
  standIn.state.executions = [{ ...BOUGHT }];
  at += 2 * HOUR;
  await loop.broker.portfolio();
  const first = await loop.service.riskEngine.placeClose(loop.journal, loop.broker, POSITION, MARKET, 'ordinary');
  assert.equal(first.intent?.state, 'accepted');
  const firstSale = first.intent!.orderId!;
  standIn.state.statuses.push(sell({ orderId: firstSale, permId: 7200 }));
  await loop.broker.portfolio();
  Object.assign(standIn.state.statuses.at(-1)!, { status: 'Cancelled', filled: 1, remaining: 3, avgFillPrice: 236 });
  standIn.state.executions.push(sold(firstSale, 7200, 1, 1));
  positions[0].pos = 3;
  await loop.service.reconcile();
  const sales = () => standIn.placed.filter(item => item.orders[0].orderType === 'MKT').map(item => [item.orders[0].orderId, item.orders[0].totalQuantity]);
  return { standIn, loop, clock, positions, hook, firstClose: first.intent!, firstSale, sales };
}

test('a part-sold lot\'s rest waits for a person to resolve its close, then a flatten close sells the 3 shares left once', async t0 => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-part-sold-'));
  t0.after(() => rmSync(dir, { recursive: true, force: true }));
  const t = await partSoldLoop(dir);
  t0.after(() => t.loop.close());
  assert.equal(t.loop.journal.get(t.firstClose.id)!.state, 'terminal-partial');
  assert.deepEqual((await t.loop.broker.portfolio()).positions.map(item => [item.positionId, item.units]), [[100, 3]]);
  assert.deepEqual(t.loop.broker.unprotected().map(item => item.missing), [['stop', 'target']]);
  // Until a person resolves the close, the journal holds the position: neither a flatten close nor a direct one sends.
  t.loop.service.riskEngine.setFlatten(true, 'test');
  await assert.rejects(() => t.loop.service.riskEngine.placeClose(t.loop.journal, t.loop.broker, POSITION, MARKET, 'flatten'), /An unresolved intent already covers position:100/);
  assert.deepEqual(t.sales(), [[t.firstSale, 4]]);

  t.loop.journal.operatorResolve(t.firstClose.id, 'tester', 'IBKR shows 1 of 4 sold and the rest cancelled; the engine sells the rest');
  const rest = await t.loop.service.riskEngine.placeClose(t.loop.journal, t.loop.broker, POSITION, MARKET, 'flatten');
  assert.equal(rest.intent?.state, 'accepted');
  const restSale = rest.intent!.orderId!;
  assert.deepEqual(t.sales(), [[t.firstSale, 4], [restSale, 3]]);
  t.standIn.state.statuses.push(sell({ orderId: restSale, permId: 7300, remaining: 3 }));
  await t.loop.broker.portfolio();
  assert.deepEqual(t.loop.broker.unprotected(), []);
  // IBKR fills the rest: the close settles and the lot holds nothing.
  Object.assign(t.standIn.state.statuses.at(-1)!, { status: 'Filled', filled: 3, remaining: 0, avgFillPrice: 236 });
  t.standIn.state.executions.push(sold(restSale, 7300, 3, 2));
  t.positions[0].pos = 0;
  await t.loop.service.reconcile();
  assert.equal(t.loop.journal.get(rest.intent!.id)!.state, 'closed');
  assert.deepEqual((await t.loop.broker.portfolio()).positions, []);
  assert.deepEqual(t.loop.broker.unprotected(), []);
  const again = await t.loop.service.riskEngine.placeClose(t.loop.journal, t.loop.broker, POSITION, MARKET, 'flatten');
  assert.deepEqual([again.intent?.state, again.intent?.detail], ['refused', 'The lot has nothing left to sell']);
  assert.equal(t.sales().length, 2);
});

test('a drawdown halt\'s forced close sells a part-sold lot\'s rest once its close is resolved, and not before', async t0 => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-part-sold-'));
  t0.after(() => rmSync(dir, { recursive: true, force: true }));
  const t = await partSoldLoop(dir);
  t0.after(() => t.loop.close());
  // US$100,000 then US$88,000 is a 12% drawdown, past the halt.
  t.loop.service.riskEngine.markEquity({ at: new Date(t.clock.now()).toISOString(), equityCents: 10_000_000, cashCents: 10_000_000, heldOrders: [], positions: [] });
  await t.clock.sleep(60_000);
  t.loop.service.riskEngine.markEquity({ at: new Date(t.clock.now()).toISOString(), equityCents: 8_800_000, cashCents: 8_800_000, heldOrders: [], positions: [] });
  assert.equal(t.loop.riskStore.lossHalted(), true);
  await assert.rejects(() => t.loop.service.riskEngine.placeClose(t.loop.journal, t.loop.broker, POSITION, MARKET), /An unresolved intent already covers position:100/);
  t.loop.journal.operatorResolve(t.firstClose.id, 'tester', 'IBKR shows 1 of 4 sold and the rest cancelled; the engine sells the rest');
  const forced = await t.loop.service.riskEngine.placeClose(t.loop.journal, t.loop.broker, POSITION, MARKET);
  assert.equal(forced.approved && forced.intent?.state, 'accepted');
  assert.deepEqual(t.sales(), [[t.firstSale, 4], [forced.intent!.orderId!, 3]]);
});

test('a part-sold lot\'s rest is not sold while IBKR shows the account holds fewer shares than the lot, as after a person sold it by hand', async t0 => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-part-sold-'));
  t0.after(() => rmSync(dir, { recursive: true, force: true }));
  const t = await partSoldLoop(dir);
  t0.after(() => t.loop.close());
  t.loop.journal.operatorResolve(t.firstClose.id, 'tester', 'IBKR shows 1 of 4 sold and the rest cancelled');
  t.loop.service.riskEngine.setFlatten(true, 'test');
  t.positions[0].pos = 0;
  const refused = await t.loop.service.riskEngine.placeClose(t.loop.journal, t.loop.broker, POSITION, MARKET, 'flatten');
  assert.equal(refused.intent?.state, 'refused');
  assert.match(refused.intent!.detail!, /IBKR shows 0 shares of this stock in the account, fewer than the 3 this engine's lots hold/);
  assert.deepEqual(t.sales(), [[t.firstSale, 4]]);
  assert.deepEqual(t.standIn.cancelled, [102, 101]);
  // A refused close holds nothing: once IBKR's position shows the 3 shares, the next flatten close sells them.
  t.positions[0].pos = 3;
  const rest = await t.loop.service.riskEngine.placeClose(t.loop.journal, t.loop.broker, POSITION, MARKET, 'flatten');
  assert.equal(rest.intent?.state, 'accepted');
  assert.deepEqual(t.sales(), [[t.firstSale, 4], [rest.intent!.orderId!, 3]]);
});

test('a part-sold lot\'s rest is not sold when the shares are sold by hand just after IBKR\'s position was read, and is sold once they are back', async t0 => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-part-sold-'));
  t0.after(() => rmSync(dir, { recursive: true, force: true }));
  const t = await partSoldLoop(dir);
  t0.after(() => t.loop.close());
  t.loop.journal.operatorResolve(t.firstClose.id, 'tester', 'IBKR shows 1 of 4 sold and the rest cancelled');
  t.loop.service.riskEngine.setFlatten(true, 'test');
  // The position read answers 3; a person sells the 3 by hand right after it, while the close goes on.
  let reads = 0;
  t.hook.afterCall = call => { if (call === 'positions') { reads += 1; t.positions[0].pos = 0; } };
  const refused = await t.loop.service.riskEngine.placeClose(t.loop.journal, t.loop.broker, POSITION, MARKET, 'flatten');
  t.hook.afterCall = undefined;
  assert.equal(reads, 1);
  assert.equal(refused.intent?.state, 'refused');
  assert.match(refused.intent!.detail!, /The lot changed after the sale was sized: the account no longer holds the shares/);
  assert.deepEqual(t.sales(), [[t.firstSale, 4]]);
  // Nothing was sent, so the lot stays free: once IBKR's position shows the 3 shares again, the next flatten close sells them.
  t.positions[0].pos = 3;
  const rest = await t.loop.service.riskEngine.placeClose(t.loop.journal, t.loop.broker, POSITION, MARKET, 'flatten');
  assert.equal(rest.intent?.state, 'accepted');
  assert.deepEqual(t.sales(), [[t.firstSale, 4], [rest.intent!.orderId!, 3]]);
});

test('on the live engine, a part-filled sale keeps its lot for a person: once its close is resolved, no second sale goes out', async t => {
  const stand = await setup(t);
  const engine = await stand.start();
  const lot = await ownLot(stand, engine);
  const first = await engine.journal.submitClose(engine.broker, lot.positionId, FORD_KEY);
  assert.equal(first.state, 'accepted', first.detail ?? '');
  const [sale] = stand.standIn.placed.at(-1)!.orders;
  // IBKR fills 1 of the 4 shares and cancels the rest.
  stand.standIn.state.statuses.push({ orderId: sale.orderId, permId: 7000 + sale.orderId, clientId: CLIENT, conId: FORD.conId, account: LIVE_ACCOUNT, action: 'SELL',
    status: 'Cancelled', filled: 1, remaining: 3, avgFillPrice: 12 });
  stand.standIn.state.executions.push({ execId: `0001.${sale.orderId}.01`, orderId: sale.orderId, permId: 7000 + sale.orderId, clientId: CLIENT, conId: FORD.conId,
    account: LIVE_ACCOUNT, side: 'SLD', shares: 1, price: 12, at: new Date(stand.clock.nowMs).toISOString(), commission: 0.35, commissionCurrency: 'USD' });
  stand.positions[0].pos = 3;
  await engine.journal.reconcile(engine.broker);
  assert.equal(engine.journal.get(first.id)!.state, 'terminal-partial');
  engine.journal.operatorResolve(first.id, 'tester', 'IBKR shows 1 of 4 sold and the rest cancelled');
  const again = await engine.journal.submitClose(engine.broker, lot.positionId, FORD_KEY);
  assert.deepEqual([again.state, again.detail], ['refused', 'A sale of this lot is already open']);
  assert.deepEqual(stand.standIn.placed.filter(item => item.orders[0].orderType === 'MKT').map(item => item.orders[0].totalQuantity), [4]);
});

test('on the live engine, a sale IBKR cancelled with nothing sold frees its lot, and the next close goes out though Gateway no longer lists that sale', async t => {
  const stand = await setup(t);
  const engine = await stand.start();
  const lot = await ownLot(stand, engine);
  const first = await engine.journal.submitClose(engine.broker, lot.positionId, FORD_KEY);
  assert.equal(first.state, 'accepted', first.detail ?? '');
  const [sale] = stand.standIn.placed.at(-1)!.orders;
  stand.standIn.state.statuses.push({ orderId: sale.orderId, permId: 7000 + sale.orderId, clientId: CLIENT, conId: FORD.conId, account: LIVE_ACCOUNT, action: 'SELL',
    status: 'Cancelled', filled: 0, remaining: 4, avgFillPrice: 0 });
  await engine.journal.reconcile(engine.broker);
  assert.equal(engine.journal.get(first.id)!.state, 'cancelled');
  stand.standIn.state.statuses = stand.standIn.state.statuses.filter(item => item.orderId !== sale.orderId);
  const again = await engine.journal.submitClose(engine.broker, lot.positionId, FORD_KEY);
  assert.equal(again.state, 'accepted', again.detail ?? '');
  assert.deepEqual(stand.standIn.placed.filter(item => item.orders[0].orderType === 'MKT').map(item => item.orders[0].totalQuantity), [4, 4]);
});
