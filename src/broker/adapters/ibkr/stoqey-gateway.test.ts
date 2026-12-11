import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NotSentError } from '../../errors.ts';
import { assertPaperEndpoint, createPaperGatewayClient, createStoqeyGateway } from './stoqey-gateway.ts';
import type { IbApiLike } from './stoqey-gateway.ts';

const ACCOUNT = 'DU1234567';
const contract = { conId: 265598, symbol: 'AAPL', currency: 'USD', exchange: 'NASDAQ' };

// Answers follow the TWS API's documented callback order; a real Gateway can still differ in timing.
function fakeApi(patch: Partial<IbApiLike> = {}, details: Record<string, unknown> = {}) {
  const bus = new EventEmitter();
  const sent: string[] = [];
  const later = (fn: () => void) => queueMicrotask(fn);
  const api: IbApiLike = {
    on: (event, listener) => bus.on(event, listener),
    reqManagedAccts: () => { sent.push('reqManagedAccts'); later(() => bus.emit('managedAccounts', ACCOUNT)); },
    reqAccountSummary: (id, _group, tags) => { sent.push(`reqAccountSummary ${tags}`); later(() => {
      bus.emit('accountSummary', id, 'DU7654321', 'TotalCashValue', '1', 'USD');
      bus.emit('accountSummary', id, ACCOUNT, 'TotalCashValue', '99500.25', 'USD'); bus.emit('accountSummaryEnd', id); }); },
    cancelAccountSummary: () => { sent.push('cancelAccountSummary'); },
    reqPositions: () => { sent.push('reqPositions'); later(() => { bus.emit('position', ACCOUNT, { conId: 265598 }, 4, 238.5); bus.emit('position', 'DU7654321', { conId: 1 }, 9, 1); bus.emit('positionEnd'); }); },
    cancelPositions: () => { sent.push('cancelPositions'); },
    reqAllOpenOrders: () => { sent.push('reqAllOpenOrders'); later(() => { bus.emit('openOrder', 100, { conId: 265598 }, { clientId: 3, account: ACCOUNT, action: 'BUY' }, {}); bus.emit('openOrderEnd'); }); },
    reqCompletedOrders: () => { sent.push('reqCompletedOrders'); later(() => {
      bus.emit('completedOrder', { conId: 265598 }, { orderId: 101, permId: 7101, clientId: 3, account: ACCOUNT, action: 'SELL', totalQuantity: 4, filledQuantity: 4 }, { status: 'Filled' });
      bus.emit('completedOrder', { conId: 1 }, { orderId: 102, permId: 7102, clientId: 3, account: 'DU7654321', action: 'SELL', totalQuantity: 4, filledQuantity: 4 }, { status: 'Filled' });
      bus.emit('completedOrdersEnd'); }); },
    reqExecutions: (id) => { sent.push('reqExecutions'); later(() => {
      bus.emit('commissionReport', { execId: '0000e0d5.65a12345.01.01', commission: 1.4, currency: 'USD' });
      bus.emit('execDetails', id, { conId: 265598 }, { execId: '0000e0d5.65a12345.01.01', orderId: 100, permId: 7100, clientId: 3, acctNumber: ACCOUNT, side: 'BOT', shares: 4, price: 238.5, time: '20261209 15:00:01 UTC' });
      bus.emit('execDetails', id, { conId: 265598 }, { execId: '0000e0d5.65a12399.01.01', orderId: 9, permId: 9, clientId: 3, acctNumber: 'DU7654321', side: 'BOT', shares: 1, price: 1, time: '20261209 15:00:01 UTC' });
      bus.emit('execDetailsEnd', id); }); },
    reqContractDetails: (id, query) => { sent.push(`reqContractDetails ${JSON.stringify(query)}`); later(() => {
      bus.emit('contractDetails', id, { contract: { conId: 265598, symbol: 'AAPL', currency: 'USD', primaryExch: 'NASDAQ' }, validExchanges: 'AMEX,SMART,NYSE', marketRuleIds: '11,26,32', ...details });
      bus.emit('contractDetailsEnd', id); }); },
    reqMarketRule: (ruleId) => { sent.push(`reqMarketRule ${ruleId}`); later(() => bus.emit('marketRule', ruleId, [{ lowEdge: 0, increment: 0.01 }])); },
    reqMktData: () => { throw new Error('not used'); },
    placeOrder: (id, _contract, order) => { sent.push(`placeOrder ${id} ${order.orderType} ${order.transmit} ${order.whatIf}`); if (order.whatIf) later(() => bus.emit('openOrder', id, {}, order, { commission: 1.7976931348623157e308 })); },
    cancelOrder: (id) => { sent.push(`cancelOrder ${id}`); },
    ...patch,
  };
  return { api, bus, sent };
}

async function ready(patch: Partial<IbApiLike> = {}, details: Record<string, unknown> = {}, timeoutMs = 200) {
  const t = fakeApi(patch, details);
  const gateway = createStoqeyGateway(t.api, { account: ACCOUNT, writes: 'for-checks', timeoutMs });
  gateway.handshake();
  t.bus.emit('nextValidId', 100);
  await new Promise(resolve => setImmediate(resolve));
  return { ...t, gateway };
}

test('Approved offline paper plan: the SDK wrapper turns documented Gateway callbacks into the engine gateway answers for the one paper account', async () => {
  const bare = fakeApi();
  const gateway = createStoqeyGateway(bare.api, { account: ACCOUNT, timeoutMs: 200 });
  const accounts: string[] = [];
  gateway.onManagedAccounts(list => accounts.push(list));
  await assert.rejects(() => gateway.nextOrderId(), NotSentError);
  gateway.handshake();
  bare.bus.emit('nextValidId', 100);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(accounts, [ACCOUNT]);
  assert.equal(await gateway.managedAccounts(), ACCOUNT);
  assert.equal(await gateway.nextOrderId(), 100);
  assert.equal(await gateway.nextOrderId(), 103);
  assert.deepEqual(await gateway.accountSummary(['TotalCashValue']), [{ tag: 'TotalCashValue', value: '99500.25', currency: 'USD' }]);
  assert.deepEqual(await gateway.positions(), [{ account: ACCOUNT, conId: 265598, pos: 4, avgCost: 238.5 }]);
  assert.deepEqual(await gateway.executions(), [{ execId: '0000e0d5.65a12345.01.01', orderId: 100, permId: 7100, clientId: 3, conId: 265598, account: ACCOUNT, side: 'BOT', shares: 4, price: 238.5, at: '2026-12-09T15:00:01.000Z', commission: 1.4, commissionCurrency: 'USD' }]);
  assert.deepEqual(await gateway.contract(265598), contract);
  assert.deepEqual(await gateway.priceIncrements(265598), [{ lowEdge: 0, increment: 0.01 }]);
  bare.bus.emit('orderStatus', 100, 'Filled', 4, 0, 238.5, 7100);
  bare.bus.emit('orderStatus', 101, 'SomethingNew', 0, 4, 0, 7101);
  assert.deepEqual(await gateway.openOrderStatuses(), [{ orderId: 100, permId: 7100, status: 'Filled', filled: 4, remaining: 0, avgFillPrice: 238.5, conId: 265598, clientId: 3, account: ACCOUNT, action: 'BUY' }]);
  assert.deepEqual(await gateway.completedOrders(), [{ orderId: 101, permId: 7101, status: 'Filled', filled: 4, remaining: 0, avgFillPrice: 0, clientId: 3, conId: 265598, account: ACCOUNT, action: 'SELL' }]);
  assert.equal(bare.sent.filter(item => item === 'cancelPositions').length, 1);
  bare.bus.emit('disconnected');
  await assert.rejects(() => gateway.nextOrderId(), NotSentError);
  assert.equal(await gateway.managedAccounts(), '');
});

// Review finding: a what-if used the request counter, which can equal a real order id.
test('Approved offline paper plan: a what-if takes its order id from the same sequence as real orders and answers only to that id', async () => {
  const t = await ready();
  const base = { action: 'BUY' as const, orderType: 'LMT' as const, totalQuantity: 1, lmtPrice: 1, tif: 'IOC' as const, transmit: false, account: ACCOUNT, orderRef: 'w' };
  assert.deepEqual(await t.gateway.whatIf(contract, { ...base, orderId: 0 }), { commission: null, commissionCurrency: null });
  assert.equal(t.sent.at(-1), 'placeOrder 100 LMT false true');
  assert.equal(await t.gateway.nextOrderId(), 103);
  await assert.rejects(() => t.gateway.whatIf(contract, { ...base, orderId: 0, account: 'DU7654321' }), NotSentError);
});

test('Approved offline paper plan: an SDK error for a request ends it, an unrelated error does not, and a disconnect ends every waiting request', async () => {
  const t = await ready({ reqContractDetails: () => {} });
  const first = t.gateway.contract(1).then(() => 'answered', (error: Error) => error.message);
  t.bus.emit('error', new Error('unrelated'), 2104, -1);
  t.bus.emit('error', new Error('another request'), 200, 4242);
  t.bus.emit('error', new Error('No security definition'), 200, 1_000_000_001);
  assert.match(await first, /IBKR error 200 for the request: No security definition/);
  const second = t.gateway.contract(2).then(() => 'answered', (error: Error) => error.message);
  t.bus.emit('disconnected');
  assert.match(await second, /connection ended/);
});

test('Approved offline paper plan: a request whose start throws leaves no timer or waiter behind', async () => {
  const t = await ready({ reqContractDetails: () => { throw new Error('socket not connected'); } }, {}, 60_000);
  const timers = () => process.getActiveResourcesInfo().filter(name => name === 'Timeout').length;
  const before = timers();
  await assert.rejects(() => t.gateway.contract(1), /socket not connected/);
  assert.equal(timers(), before);
});

test('Approved offline paper plan: untagged reads take turns so two at once do not mix their answers', async () => {
  const t = await ready();
  const [positions, orders, completed] = await Promise.all([t.gateway.positions(), t.gateway.openOrderStatuses(), t.gateway.completedOrders()]);
  assert.equal(positions.length, 1);
  assert.equal(orders.length, 0);
  assert.equal(completed.length, 1);
  assert.deepEqual(t.sent.filter(item => ['reqPositions', 'cancelPositions', 'reqAllOpenOrders', 'reqCompletedOrders'].includes(item)), ['reqPositions', 'cancelPositions', 'reqAllOpenOrders', 'reqCompletedOrders']);
});

test('Approved offline paper plan: the tick rule is the one Gateway pairs with the SMART route, and anything unclear is refused', async () => {
  const t = await ready();
  await t.gateway.priceIncrements(265598);
  assert.equal(t.sent.at(-1), 'reqMarketRule 26');
  for (const [name, patch] of [
    ['no SMART route', { validExchanges: 'AMEX,NYSE', marketRuleIds: '11,32' }],
    ['SMART twice', { validExchanges: 'SMART,SMART', marketRuleIds: '26,27' }],
    ['lists differ in length', { validExchanges: 'AMEX,SMART', marketRuleIds: '26' }],
    ['blank rule', { validExchanges: 'AMEX,SMART', marketRuleIds: '11,' }],
    ['non-numeric rule', { validExchanges: 'SMART', marketRuleIds: 'x' }],
    ['missing lists', { validExchanges: undefined, marketRuleIds: undefined }],
  ] as const) {
    const bad = await ready({}, patch);
    await assert.rejects(() => bad.gateway.priceIncrements(265598), /market rule/, name);
    assert.ok(!bad.sent.some(item => item.startsWith('reqMarketRule')), name);
  }
});

test('Approved offline paper plan: nothing is requested until Gateway has named exactly one paper account', async () => {
  for (const list of [undefined, 'U7654321', `${ACCOUNT},DU7654321`, '']) {
    const t = fakeApi();
    const gateway = createStoqeyGateway(t.api, { account: ACCOUNT, writes: 'for-checks', timeoutMs: 20 });
    if (list !== undefined) t.bus.emit('managedAccounts', list);
    for (const call of [() => gateway.accountSummary(['x']), () => gateway.positions(), () => gateway.openOrderStatuses(), () => gateway.completedOrders(), () => gateway.executions(), () => gateway.contract(1), () => gateway.priceIncrements(1), () => gateway.cancel(1), () => gateway.nextOrderId()]) {
      await assert.rejects(call, NotSentError, String(list));
    }
    assert.deepEqual(t.sent, [], String(list));
  }
});

test('Approved offline paper plan: a placement sends only its last order to transmit, and a silent Gateway is an error not an empty answer', async () => {
  const t = await ready({}, {}, 20);
  const base = { action: 'BUY' as const, orderType: 'LMT' as const, totalQuantity: 1, lmtPrice: 1, tif: 'IOC' as const, account: ACCOUNT, orderRef: 'r' };
  await assert.rejects(() => t.gateway.place(contract, [{ ...base, orderId: 1, transmit: true }, { ...base, orderId: 2, transmit: true }]), NotSentError);
  await assert.rejects(() => t.gateway.place(contract, [{ ...base, orderId: 1, transmit: false }]), NotSentError);
  await assert.rejects(() => t.gateway.place(contract, [{ ...base, orderId: 1, transmit: true, account: 'DU7654321' }]), NotSentError);
  assert.ok(!t.sent.some(item => item.startsWith('placeOrder')));
  await assert.rejects(() => t.gateway.place(contract, [{ ...base, orderId: 1, transmit: false }, { ...base, orderId: 2, transmit: true }]), /not reserved/);
  const first = await t.gateway.nextOrderId();
  await t.gateway.place(contract, [{ ...base, orderId: first, transmit: false }, { ...base, orderId: first + 1, transmit: true }]);
  assert.deepEqual(t.sent.filter(item => item.startsWith('placeOrder')), [`placeOrder ${first} LMT false false`, `placeOrder ${first + 1} LMT true false`]);
  const silent = await ready({ reqAllOpenOrders: () => {} }, {}, 20);
  await assert.rejects(() => silent.gateway.openOrderStatuses(), /timed out/);
});

test('Approved offline paper plan: only a loopback Gateway on a paper port is accepted, before the SDK object exists', () => {
  assertPaperEndpoint('127.0.0.1', 4002);
  assertPaperEndpoint('localhost', 7497);
  let built = 0;
  class Spy { constructor() { built += 1; } on() {} }
  createPaperGatewayClient(Spy as never, { host: '127.0.0.1', port: 4002, clientId: 3, account: ACCOUNT });
  assert.equal(built, 1);
  for (const [host, port, clientId] of [['127.0.0.1', 4001, 3], ['127.0.0.1', 7496, 3], ['127.0.0.1', 0, 3], ['192.168.1.20', 4002, 3], ['gateway.example.com', 7497, 3], ['127.0.0.1', 4002, -1], ['127.0.0.1', 4002, 1.5]] as const) {
    assert.throws(() => createPaperGatewayClient(Spy as never, { host, port, clientId, account: ACCOUNT }), NotSentError, `${host}:${port}:${clientId}`);
  }
  assert.equal(built, 1);
});

// The pinned SDK is built in a child process started in an empty folder: its configuration module reads a
// .env file from the working folder, and the child counts every socket connect it would make.
test('Approved offline paper plan: the pinned @stoqey/ib 1.6.15 has every call and event the wrapper uses, loads no environment file and opens no connection', () => {
  const folder = mkdtempSync(join(tmpdir(), 'ibkr-sdk-'));
  try {
    const child = fileURLToPath(new URL('./stoqey-sdk-child.ts', import.meta.url));
    const run = spawnSync('node', [child], { cwd: folder, encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } });
    assert.equal(run.status, 0, run.stderr);
    const seen = JSON.parse(run.stdout) as { connects: number; missingEvents: string[]; missingMethods: string[]; connected: boolean; answers: { managed: string; errorEnds: string }; refused: string; writeRefused: string };
    assert.deepEqual([seen.connects, seen.connected, seen.missingEvents, seen.missingMethods], [0, false, [], []]);
    assert.equal(seen.answers.managed, ACCOUNT);
    assert.match(seen.answers.errorEnds, /IBKR error 200/);
    assert.match(seen.refused, /not a paper port/);
    assert.match(seen.writeRefused, /orders are off/);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('Approved offline paper plan: the application factory refuses placement and cancellation at the SDK boundary and never sends them', async () => {
  const t = fakeApi();
  const gateway = createStoqeyGateway(t.api, { account: ACCOUNT, timeoutMs: 20 });
  gateway.handshake();
  t.bus.emit('nextValidId', 100);
  await new Promise(resolve => setImmediate(resolve));
  const id = await gateway.nextOrderId();
  const base = { action: 'BUY' as const, orderType: 'LMT' as const, totalQuantity: 1, lmtPrice: 1, tif: 'IOC' as const, account: ACCOUNT, orderRef: 'r' };
  await assert.rejects(() => gateway.place(contract, [{ ...base, orderId: id, transmit: true }]), /orders are off/);
  await assert.rejects(() => gateway.cancel(id), /orders are off/);
  assert.ok(!t.sent.some(item => item.startsWith('placeOrder') || item.startsWith('cancelOrder')));
  assert.throws(() => createStoqeyGateway(t.api, { account: 'U1234567' }), NotSentError);
});

test('Approved offline paper plan: a second managed account that is not the configured one stops every request', async () => {
  const t = fakeApi();
  const gateway = createStoqeyGateway(t.api, { account: ACCOUNT, timeoutMs: 20 });
  t.bus.emit('managedAccounts', 'DU7654321');
  await assert.rejects(() => gateway.positions(), NotSentError);
  assert.deepEqual(t.sent, []);
});

test('Approved offline paper plan: a late nextValidId never rewinds the order sequence', async () => {
  const t = await ready();
  assert.equal(await t.gateway.nextOrderId(), 100);
  t.bus.emit('nextValidId', 100);
  assert.equal(await t.gateway.nextOrderId(), 103);
  t.bus.emit('nextValidId', 500);
  assert.equal(await t.gateway.nextOrderId(), 500);
});

// A read that timed out can still be answered later with its untagged end marker.
test('Approved offline paper plan: after a read timed out its kind stays refused until the connection resets, so a late end marker cannot close the next read', async () => {
  const t = await ready({ reqAllOpenOrders: () => {} }, {}, 20);
  await assert.rejects(() => t.gateway.openOrderStatuses(), /timed out/);
  t.bus.emit('openOrderEnd');
  await assert.rejects(() => t.gateway.openOrderStatuses(), NotSentError);
  assert.equal((await t.gateway.positions()).length, 1);
  t.bus.emit('disconnected');
  t.bus.emit('managedAccounts', ACCOUNT);
  t.bus.emit('nextValidId', 100);
  await assert.rejects(() => t.gateway.openOrderStatuses(), /timed out/);
});

test('Approved offline paper plan: a read queued before a disconnect never starts on the next connection', async () => {
  const t = await ready();
  const first = t.gateway.positions();
  const queued = t.gateway.openOrderStatuses();
  const queuedAssertion = assert.rejects(() => queued, NotSentError);
  t.bus.emit('disconnected');
  t.bus.emit('managedAccounts', ACCOUNT);
  await first.catch(() => {});
  await queuedAssertion;
  assert.ok(!t.sent.includes('reqAllOpenOrders'));
});
