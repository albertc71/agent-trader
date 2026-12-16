import test from 'node:test';
import assert from 'node:assert/strict';
import { NotSentError } from '../../errors.ts';
import { createGatewayStandIn } from './gateway-stand-in.ts';
import { mkdirSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOrderFlowMonitor, creditFills, watchOrderFlow } from './order-flow.ts';
import { reconcileOwn } from './own-orders.ts';
import { asLotLedger, openRecordedJournal } from './recorded-stores.ts';
import type { IbExecution, IbOrder } from './gateway.ts';

// Source: the approved session rules (docs/ibkr-gateway-session.md): pause buys above 10 orders per fill; IBKR expects about 20 or less.
const AAPL = { conId: 265598, symbol: 'AAPL', currency: 'USD', exchange: 'SMART' };
const order = (orderId: number): IbOrder => ({ orderId, action: 'BUY', orderType: 'LMT', totalQuantity: 1, lmtPrice: 1, tif: 'IOC', transmit: true, account: 'DU1234567', orderRef: 'r' });
const fill = (n: number): IbExecution => ({ execId: `0000e0d5.65a${n}.01.01`, orderId: n, permId: 7000 + n, clientId: 3, conId: 265598, account: 'DU1234567', side: 'BOT', shares: 1, price: 1, at: '2026-12-09T15:00:01Z', commission: 1, commissionCurrency: 'USD' });

test('buys pause above ten orders per fill and resume once fills bring it back', () => {
  let now = 0;
  const monitor = createOrderFlowMonitor({ now: () => now });
  monitor.recordOrders(10);
  assert.equal(monitor.buyRefusal(), null, 'ten orders and no fill is a ratio of ten, which is not above ten');
  monitor.recordOrders(1);
  assert.match(monitor.buyRefusal()!, /11\.0, above 10; buys are paused/);
  monitor.recordFill('a', 0);
  assert.equal(monitor.ratio(), 11);
  monitor.recordFill('a', 0);
  assert.equal(monitor.counts().fills, 1, 'one execution reported twice is one fill');
  monitor.recordOrders(11);
  monitor.recordFill('b', 0);
  assert.equal(monitor.ratio(), 11, '22 orders over two fills');
  monitor.recordFill('c', 0);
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

const at = (iso: string) => Date.parse(iso);

test('the gateway counts what it accepted and what failed unclearly; a refusal before the write is no order', async () => {
  const standIn = createGatewayStandIn({ contracts: [AAPL] });
  const monitor = createOrderFlowMonitor({ now: () => at('2026-12-09T16:00:00Z') });
  const watched = watchOrderFlow(standIn.gateway, monitor);
  await watched.place(AAPL, [order(100), order(101), order(102), order(103)]);
  await watched.cancel(100, 3);
  assert.deepEqual(monitor.counts(), { orders: 5, fills: 0 });
  const refusing = watchOrderFlow(createGatewayStandIn({ contracts: [AAPL], placeFails: new NotSentError('off') }).gateway, monitor);
  await assert.rejects(() => refusing.place(AAPL, [order(1)]), /off/);
  assert.equal(monitor.counts().orders, 5);
  assert.equal(monitor.wasPlaced(1), false, 'an order that never left can be credited no fill');
  const unclear = watchOrderFlow(createGatewayStandIn({ contracts: [AAPL], placeFails: new Error('socket reset') }).gateway, monitor);
  await assert.rejects(() => unclear.place(AAPL, [order(1)]), /socket reset/);
  assert.equal(monitor.counts().orders, 6, 'an unclear failure may have left the order at Gateway');
});

test('each fill of this client\'s own placed orders is credited once, when the ledger accepts it', () => {
  // Fills 100 and 101 are this client's placed orders; 102 belongs to another client, 104 was never placed here,
  // and 103 filled two days before the window.
  const lots = openRecordedJournal(':memory:');
  const ledger = asLotLedger(lots);
  const own = [100, 101, 103, 104];
  ledger.addIntents(own.map(orderId => ({ clientId: 3, orderId, role: 'open' as const, lotId: `lot-${orderId}`, account: 'DU1234567', contractId: 265598, side: 'BOT' as const, units: 1 })));
  for (const orderId of own) ledger.bind({ account: 'DU1234567', lotId: `lot-${orderId}`, clientId: 3, orderId, permId: 7000 + orderId, contractId: 265598, side: 'BOT' });
  const monitor = createOrderFlowMonitor({ now: () => at('2026-12-09T16:00:00Z') });
  monitor.recordOrders(4, [100, 101, 102, 103]);
  const credited = creditFills(ledger, monitor, 3);
  const executions = [fill(100), fill(101), { ...fill(102), clientId: 9 }, { ...fill(103), at: '2026-12-07T15:00:01Z' }, fill(104)];
  reconcileOwn('DU1234567', executions, credited);
  reconcileOwn('DU1234567', executions, credited);
  assert.deepEqual(monitor.counts(), { orders: 4, fills: 2 });
  lots.close();
});

test('taking back a refused dispatch leaves later dispatches counted and an earlier placement eligible', () => {
  let now = 1000;
  const monitor = createOrderFlowMonitor({ now: () => now });
  monitor.recordOrders(3, [100]);
  now = 2000;
  const refusedChange = monitor.recordOrders(1, [100]);
  const refusedNew = monitor.recordOrders(2, [200]);
  now = 3000;
  monitor.recordOrders(4, [300]);
  refusedChange();
  refusedNew();
  assert.equal(monitor.counts().orders, 7);
  assert.deepEqual([100, 200, 300].map(id => monitor.wasPlaced(id)), [true, false, true]);
  now = 2000 + 86_400_000;
  assert.equal(monitor.counts().orders, 4, 'what was taken back was the refused dispatches, not the later one');
});

test('a message counted while the window cannot be written still holds buys after a restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-order-flow-'));
  const lots = openRecordedJournal(join(dir, 'lots.sqlite'));
  t.after(() => { lots.close(); rmSync(dir, { recursive: true, force: true }); });
  const file = join(dir, 'window.json');
  let now = 5000;
  const open = () => { const monitor = createOrderFlowMonitor({ now: () => now, windowMs: 10_000 }); monitor.persistTo(file, lots.flowHold('DU1234567', 3)); return monitor; };
  let monitor = open();
  monitor.recordOrders(10);
  mkdirSync(`${file}.tmp`);
  await watchOrderFlow(createGatewayStandIn({ contracts: [AAPL] }).gateway, monitor).cancel(101, 3);
  rmdirSync(`${file}.tmp`);
  // The process stops here: the file still holds ten messages, one short of the pause.
  monitor = open();
  assert.equal(monitor.counts().orders, 10);
  assert.match(monitor.buyRefusal() ?? '', /could not be read or saved; buys are paused/);
  now = 14_999;
  monitor = open();
  assert.notEqual(monitor.buyRefusal(), null);
  now = 15_000;
  assert.equal(open().buyRefusal(), null);
});

test('a fill dated after now earns no credit, newly reported or restored', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-order-flow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'window.json');
  const now = at('2026-12-09T16:00:00Z');
  writeFileSync(file, JSON.stringify({ orders: Array(12).fill(now), fills: [['restored', now + 86_400_000]], placed: [], heldUntil: 0 }));
  const monitor = createOrderFlowMonitor({ now: () => now });
  monitor.persistTo(file);
  monitor.recordFill('reported', now + 60_000);
  assert.equal(monitor.counts().fills, 0);
  assert.match(monitor.buyRefusal() ?? '', /12\.0, above 10/);
});

test('an expired placement is credited no fill whether or not anything has read the counts since', () => {
  let now = 1000;
  const monitor = createOrderFlowMonitor({ now: () => now, windowMs: 1000 });
  monitor.recordOrders(1, [100]);
  assert.equal(monitor.wasPlaced(100), true);
  now = 2000;
  assert.equal(monitor.wasPlaced(100), false);
});

test('a window that cannot be written holds buys and sends none, lets cancels and sales go, and recovers when it can be written', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-order-flow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'window.json');
  // A directory where the temporary file goes makes every write fail.
  mkdirSync(`${file}.tmp`);
  const monitor = createOrderFlowMonitor();
  monitor.persistTo(file);
  assert.match(monitor.buyRefusal() ?? '', /cannot be saved; buys are paused/);
  const standIn = createGatewayStandIn({ contracts: [AAPL] });
  const watched = watchOrderFlow(standIn.gateway, monitor);
  await assert.rejects(() => watched.place(AAPL, [order(100)]), (error: unknown) => error instanceof NotSentError);
  assert.equal(standIn.placed.length, 0);
  assert.equal(monitor.counts().orders, 0);
  await watched.place(AAPL, [{ ...order(101), action: 'SELL' }]);
  await watched.cancel(101, 3);
  assert.equal(standIn.placed.length, 1);
  assert.equal(standIn.cancelled.length, 1);
  rmdirSync(`${file}.tmp`);
  assert.equal(monitor.buyRefusal(), null);
  const restarted = createOrderFlowMonitor();
  restarted.persistTo(file);
  assert.equal(restarted.counts().orders, 2, 'what was counted while the writes failed is saved once they work');
});

test('an unreadable window holds buys for a whole window, whatever fills arrive and across a restart', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-order-flow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'window.json');
  writeFileSync(file, '{"orders":[');
  let now = 5000;
  const open = () => { const monitor = createOrderFlowMonitor({ now: () => now, windowMs: 10_000 }); monitor.persistTo(file); return monitor; };
  let monitor = open();
  monitor.recordOrders(6);
  for (const id of ['a', 'b', 'c']) monitor.recordFill(id, now);
  assert.match(monitor.buyRefusal() ?? '', /could not be read or saved; buys are paused/);
  now = 14_999;
  monitor = open();
  assert.match(monitor.buyRefusal() ?? '', /could not be read or saved; buys are paused/);
  now = 15_000;
  assert.equal(monitor.buyRefusal(), null);
});

test('a fill ages out of the window with the time of the execution, not the time it was read', () => {
  let now = at('2026-12-09T16:00:00Z');
  const monitor = createOrderFlowMonitor({ now: () => now, windowMs: 3_600_000 });
  monitor.recordFill('late', at('2026-12-09T15:30:00Z'));
  monitor.recordFill('stale', at('2026-12-09T14:00:00Z'));
  assert.equal(monitor.counts().fills, 1, 'an execution older than the window is never counted');
  now = at('2026-12-09T16:31:00Z');
  assert.equal(monitor.counts().fills, 0, 'the counted one ages out an hour after it happened');
});

test('a ceiling above ten or one that is not a number is refused', () => {
  for (const pauseAbove of [11, 20, Number.NaN, Infinity, 0, -1]) assert.throws(() => createOrderFlowMonitor({ pauseAbove }), /ceiling/);
  assert.doesNotThrow(() => createOrderFlowMonitor({ pauseAbove: 5 }));
});
