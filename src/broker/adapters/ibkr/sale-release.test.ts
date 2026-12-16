// Intent, as asked: when IBKR cancels or rejects a lot's sale with nothing filled, the lot's sale reservation is
// released so a later close can sell it, while a sale that is still working or filled keeps the lot reserved. The
// bounded check in sale-release-formal.test.ts owns which sale states free the lot; these follow it through the order
// journal and the trading loop, and across a restart.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OpenOrder } from '../../adapter.ts';
import { loadPlannerConfig } from '../../../planner/config.ts';
import { loadRiskConfig } from '../../../risk/config.ts';
import { createGatewayStandIn } from './gateway-stand-in.ts';
import type { IbOrderStatus } from './gateway.ts';
import { createIbkrPaperLoop } from './paper-loop.ts';
import { ibkrKey } from './venue.ts';

const ACCOUNT = 'DU1234567';
const AAPL = { conId: 265598, symbol: 'AAPL', currency: 'USD', exchange: 'SMART', primaryExch: 'NASDAQ', secType: 'STK', orderTypes: 'LMT,STP,MKT' };
const order: OpenOrder = { symbol: 'AAPL', instrument: ibkrKey(265598), units: 4, limitRate: 238.5, stopLossRate: 233.7349, takeProfitRate: 248.0401 };
const SUMMARY = [{ tag: 'TotalCashValue', value: '99000', currency: 'USD' }, { tag: 'NetLiquidation', value: '100000', currency: 'USD' }];
const NOW = Date.parse('2026-12-10T15:30:00.000Z');
const pacedClock = () => { let at = NOW; return { now: () => at, sleep: async (ms: number) => { at += ms; } }; };
const sell = (patch: Partial<IbOrderStatus>): IbOrderStatus => ({ orderId: 101, permId: 7101, status: 'Submitted', filled: 0, remaining: 4, avgFillPrice: 0, clientId: 3, conId: 265598, account: ACCOUNT, action: 'SELL', ...patch });
const HELD = () => [{ ...sell({ orderId: 100, permId: 7100, status: 'Filled', filled: 4, remaining: 0, avgFillPrice: 238.5 }), action: 'BUY' as const }, sell({}), sell({ orderId: 102, permId: 7102 })];
const BOUGHT = { execId: '0000e0d5.65a12345.01.01', orderId: 100, permId: 7100, clientId: 3, conId: 265598, account: ACCOUNT, side: 'BOT' as const, shares: 4, price: 238.5, at: '2026-12-10T15:30:01Z', commission: 1.4, commissionCurrency: 'USD' };

// A trading loop holding one lot of 4 AAPL with its stop (101) and target (102) resting.
async function heldLoop(dir: string) {
  const standIn = createGatewayStandIn({ contracts: [AAPL], summary: SUMMARY, accountValues: [{ tag: 'TradingType-S', value: 'STKNOPT', currency: '' }] });
  const open = () => createIbkrPaperLoop({ dataDir: join(dir, 'loop'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, protection: 'verified', clock: pacedClock(),
    stocks: [{ symbol: 'AAPL', market: 'US' }], riskConfig: loadRiskConfig(), plannerConfig: loadPlannerConfig() });
  let loop = open();
  standIn.managedAccounts(ACCOUNT);
  await loop.broker.open(order, 'a');
  standIn.state.statuses = HELD();
  standIn.state.executions = [{ ...BOUGHT }];
  await loop.broker.portfolio();
  const sales = () => standIn.placed.filter(item => item.orders[0].orderType === 'MKT').map(item => [item.orders[0].orderId, item.orders[0].totalQuantity]);
  return { standIn, sales, get loop() { return loop; }, async restart(whileStopped: () => void) { await loop.close(); whileStopped(); loop = open(); standIn.managedAccounts(ACCOUNT); } };
}

test('a sale IBKR cancels with nothing filled frees its lot once the journal looks it up, and the next close sells the whole lot once', async t0 => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-sale-release-'));
  t0.after(() => rmSync(dir, { recursive: true, force: true }));
  const t = await heldLoop(dir);
  t0.after(() => t.loop.close());
  const first = await t.loop.journal.submitClose(t.loop.broker, 100, order.instrument, 'AAPL');
  assert.equal(first.state, 'accepted');
  t.standIn.state.statuses.push(sell({ orderId: first.orderId!, permId: 7200 }));
  await t.loop.broker.portfolio();
  // IBKR ends the sale with nothing sold; the journal has not looked yet, so the lot is still the first close's.
  Object.assign(t.standIn.state.statuses.at(-1)!, { status: 'Cancelled' });
  await assert.rejects(() => t.loop.broker.close(100, order.instrument, 'early'), /already open/);
  await t.loop.journal.reconcile(t.loop.broker);
  assert.equal(t.loop.journal.get(first.id)!.state, 'cancelled');
  // Its stop and target went with the first close, so a reading names the lot unprotected until the next sale works.
  await t.loop.broker.portfolio();
  assert.deepEqual(t.loop.broker.unprotected().map(item => item.missing), [['stop', 'target']]);
  const second = await t.loop.journal.submitClose(t.loop.broker, 100, order.instrument, 'AAPL');
  assert.equal(second.state, 'accepted');
  assert.deepEqual(t.sales(), [[first.orderId, 4], [second.orderId, 4]]);
  assert.notEqual(second.orderId, first.orderId);
  t.standIn.state.statuses.push(sell({ orderId: second.orderId!, permId: 7300 }));
  await t.loop.broker.portfolio();
  assert.deepEqual(t.loop.broker.unprotected(), []);
  // A late lookup of the ended sale leaves the lot with the second close.
  assert.deepEqual(await t.loop.broker.lookupClose(first.orderId!), { state: 'cancelled', executed: false });
  await assert.rejects(() => t.loop.broker.close(100, order.instrument, 'third'), /already open/);
  assert.equal(t.sales().length, 2);
});

test('a sale IBKR rejects while the loop is stopped frees its lot after a restart, and the next close sells it', async t0 => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-sale-release-'));
  t0.after(() => rmSync(dir, { recursive: true, force: true }));
  const t = await heldLoop(dir);
  t0.after(() => t.loop.close());
  const first = await t.loop.journal.submitClose(t.loop.broker, 100, order.instrument, 'AAPL');
  t.standIn.state.statuses.push(sell({ orderId: first.orderId!, permId: 7200 }));
  await t.loop.broker.portfolio();
  await t.restart(() => Object.assign(t.standIn.state.statuses.at(-1)!, { status: 'Inactive' }));
  await t.loop.journal.reconcile(t.loop.broker);
  assert.equal(t.loop.journal.get(first.id)!.state, 'rejected');
  const second = await t.loop.journal.submitClose(t.loop.broker, 100, order.instrument, 'AAPL');
  assert.equal(second.state, 'accepted');
  assert.deepEqual(t.sales(), [[first.orderId, 4], [second.orderId, 4]]);
});
