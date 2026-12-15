import test from 'node:test';
import assert from 'node:assert/strict';
import { NotSentError } from '../../errors.ts';
import { createGatewayStandIn } from './gateway-stand-in.ts';
import { createOrderFlowMonitor, watchOrderFlow } from './order-flow.ts';
import type { IbExecution, IbOrder } from './gateway.ts';

// Source: the AGT-260 brief: pause buys above 10 orders per fill; IBKR expects about 20 or less.
const AAPL = { conId: 265598, symbol: 'AAPL', currency: 'USD', exchange: 'SMART' };
const order = (orderId: number): IbOrder => ({ orderId, action: 'BUY', orderType: 'LMT', totalQuantity: 1, lmtPrice: 1, tif: 'IOC', transmit: true, account: 'DU1234567', orderRef: 'r' });
const fill = (n: number): IbExecution => ({ execId: `e${n}`, orderId: n, permId: 7000 + n, clientId: 3, conId: 265598, account: 'DU1234567', side: 'BOT', shares: 1, price: 1, at: '2026-12-09T15:00:01Z', commission: 1, commissionCurrency: 'USD' });

test('buys pause above ten orders per fill and resume once fills bring it back', () => {
  let now = 0;
  const monitor = createOrderFlowMonitor({ now: () => now });
  monitor.recordOrders(10);
  assert.equal(monitor.buyRefusal(), null, 'ten orders and no fill is a ratio of ten, which is not above ten');
  monitor.recordOrders(1);
  assert.match(monitor.buyRefusal()!, /11\.0, above 10; buys are paused/);
  monitor.recordFill('a');
  assert.equal(monitor.ratio(), 11);
  monitor.recordFill('a');
  assert.equal(monitor.counts().fills, 1, 'one execution reported twice is one fill');
  monitor.recordOrders(11);
  monitor.recordFill('b');
  assert.equal(monitor.ratio(), 11, '22 orders over two fills');
  monitor.recordFill('c');
  assert.equal(monitor.buyRefusal(), null, '22 orders over three fills is about 7.3');
});

test('old orders and fills age out of the window', () => {
  let now = 0;
  const monitor = createOrderFlowMonitor({ now: () => now, windowMs: 1000 });
  monitor.recordOrders(20);
  assert.notEqual(monitor.buyRefusal(), null);
  now = 1001;
  assert.equal(monitor.buyRefusal(), null);
  assert.deepEqual(monitor.counts(), { orders: 0, fills: 0 });
});

test('the gateway counts what it accepted, what failed unclearly, and each fill once; a refusal before the write is no order', async () => {
  const standIn = createGatewayStandIn({ contracts: [AAPL], executions: [fill(1), fill(2)] });
  const monitor = createOrderFlowMonitor();
  const watched = watchOrderFlow(standIn.gateway, monitor);
  await watched.place(AAPL, [order(100), order(101), order(102)]);
  await watched.cancel(100, 3);
  assert.deepEqual(monitor.counts(), { orders: 4, fills: 0 });
  await watched.executions();
  await watched.executions();
  assert.deepEqual(monitor.counts(), { orders: 4, fills: 2 });
  const refusing = watchOrderFlow(createGatewayStandIn({ contracts: [AAPL], placeFails: new NotSentError('off') }).gateway, monitor);
  await assert.rejects(() => refusing.place(AAPL, [order(1)]), /off/);
  assert.equal(monitor.counts().orders, 4);
  const unclear = watchOrderFlow(createGatewayStandIn({ contracts: [AAPL], placeFails: new Error('socket reset') }).gateway, monitor);
  await assert.rejects(() => unclear.place(AAPL, [order(1)]), /socket reset/);
  assert.equal(monitor.counts().orders, 5, 'an unclear failure may have left the order at Gateway');
});
