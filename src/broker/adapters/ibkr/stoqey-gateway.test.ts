import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NotSentError } from '../../errors.ts';
import { assertPaperEndpoint, createPaperGatewayClient, createStoqeyGateway, planPlacement } from './stoqey-gateway.ts';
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
    reqAccountUpdates: (sub, acct) => { sent.push(`reqAccountUpdates ${sub} ${acct}`); if (sub) later(() => { bus.emit('updateAccountValue', 'TradingType-S', 'STKNOPT', 'USD', ACCOUNT); bus.emit('accountDownloadEnd', ACCOUNT); }); },
    reqPositions: () => { sent.push('reqPositions'); later(() => { bus.emit('position', ACCOUNT, { conId: 265598 }, 4, 238.5); bus.emit('position', 'DU7654321', { conId: 1 }, 9, 1); bus.emit('positionEnd'); }); },
    cancelPositions: () => { sent.push('cancelPositions'); },
    reqAllOpenOrders: () => { sent.push('reqAllOpenOrders'); later(() => { bus.emit('openOrderEnd'); }); },
    reqCompletedOrders: () => { sent.push('reqCompletedOrders'); later(() => {
      bus.emit('completedOrder', { conId: 265598 }, { permId: 7101, account: ACCOUNT, action: 'SELL', totalQuantity: 4, filledQuantity: 4 }, { status: 'Filled' });
      bus.emit('completedOrder', { conId: 1 }, { permId: 7102, account: 'DU7654321', action: 'SELL', totalQuantity: 4, filledQuantity: 4 }, { status: 'Filled' });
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
    cancelMktData: (id) => { sent.push(`cancelMktData ${id}`); },
    reqHistoricalData: (id) => { sent.push(`reqHistoricalData ${id}`); later(() => bus.emit('historicalData', id, 'finished  -  ', -1, -1, -1, -1, -1, -1, -1, false)); },
    cancelHistoricalData: (id) => { sent.push(`cancelHistoricalData ${id}`); },
    placeOrder: (id, _contract, order) => { sent.push(`placeOrder ${id} ${order.orderType} ${order.transmit} ${order.whatIf}`); if (order.whatIf) later(() => bus.emit('openOrder', id, {}, { ...order, clientId: 3, account: ACCOUNT }, { commission: 1.7976931348623157e308 })); },
    cancelOrder: (id) => { sent.push(`cancelOrder ${id}`); },
    ...patch,
  };
  return { api, bus, sent };
}

async function ready(patch: Partial<IbApiLike> = {}, details: Record<string, unknown> = {}, timeoutMs = 200) {
  const t = fakeApi(patch, details);
  const gateway = createStoqeyGateway(t.api, { account: ACCOUNT, clientId: 3, timeoutMs });
  gateway.handshake();
  t.bus.emit('nextValidId', 100);
  await new Promise(resolve => setImmediate(resolve));
  return { ...t, gateway };
}

test('Approved offline paper plan: the SDK wrapper turns documented Gateway callbacks into the engine gateway answers for the one paper account', async () => {
  const bare = fakeApi({ reqAllOpenOrders: () => queueMicrotask(() => {
    // Statuses count only when they arrive during the read that reports them.
    bare.bus.emit('orderStatus', 100, 'Filled', 4, 0, 238.5, 7100, 0, 238.5, 3, '', 0);
    bare.bus.emit('orderStatus', 101, 'SomethingNew', 0, 4, 0, 7101, 0, 0, 3, '', 0);
    // Another client's order 100 sends a status with no open-order row: an asynchronous update, not part of the snapshot.
    bare.bus.emit('orderStatus', 100, 'Cancelled', 0, 4, 0, 7300, 0, 0, 9, '', 0);
    bare.bus.emit('openOrder', 100, { conId: 265598 }, { clientId: 3, account: ACCOUNT, action: 'BUY', permId: 7100 }, {});
    bare.bus.emit('openOrderEnd');
  }) });
  const gateway = createStoqeyGateway(bare.api, { account: ACCOUNT, clientId: 3, timeoutMs: 200 });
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
  assert.deepEqual(await gateway.openOrderStatuses(), [
    { orderId: 100, permId: 7100, status: 'Filled', filled: 4, remaining: 0, avgFillPrice: 238.5, conId: 265598, clientId: 3, account: ACCOUNT, action: 'BUY' },
  ]);
  assert.deepEqual(await gateway.completedOrders(), [{ orderId: 0, completed: true, permId: 7101, status: 'Filled', filled: 4, remaining: 0, avgFillPrice: 0, conId: 265598, account: ACCOUNT, action: 'SELL' }]);
  assert.equal(bare.sent.filter(item => item === 'cancelPositions').length, 1);
  bare.bus.emit('disconnected');
  await assert.rejects(() => gateway.nextOrderId(), NotSentError);
  assert.equal(await gateway.managedAccounts(), '');
});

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
    const gateway = createStoqeyGateway(t.api, { account: ACCOUNT, clientId: 3, timeoutMs: 20 });
    if (list !== undefined) t.bus.emit('managedAccounts', list);
    for (const call of [() => gateway.accountSummary(['x']), () => gateway.positions(), () => gateway.openOrderStatuses(), () => gateway.completedOrders(), () => gateway.executions(), () => gateway.contract(1), () => gateway.priceIncrements(1), () => gateway.cancel(1, 3), () => gateway.nextOrderId()]) {
      await assert.rejects(call, NotSentError, String(list));
    }
    assert.deepEqual(t.sent, [], String(list));
  }
});

test('Approved offline paper plan: a placement plan needs reserved ids, one transmitting last order and the confirmed account, and consumes its reservation once', () => {
  const base = { action: 'BUY' as const, orderType: 'LMT' as const, totalQuantity: 1, lmtPrice: 1, tif: 'IOC' as const, account: ACCOUNT, orderRef: 'r' };
  const reserved = new Set([10, 11, 12]);
  const pair = [{ ...base, orderId: 10, transmit: false }, { ...base, orderId: 11, transmit: true }];
  assert.throws(() => planPlacement(ACCOUNT, [{ ...base, orderId: 10, transmit: true }, { ...base, orderId: 11, transmit: true }], reserved), NotSentError);
  assert.throws(() => planPlacement(ACCOUNT, [{ ...base, orderId: 10, transmit: false }], reserved), NotSentError);
  assert.throws(() => planPlacement(ACCOUNT, [{ ...pair[0], account: 'DU7654321' }, pair[1]], reserved), NotSentError);
  assert.throws(() => planPlacement(ACCOUNT, [{ ...base, orderId: 99, transmit: false }, { ...base, orderId: 100, transmit: true }], reserved), /not reserved/);
  assert.throws(() => planPlacement(ACCOUNT, [{ ...base, orderId: 10, transmit: false }, { ...base, orderId: 10, transmit: true }], reserved), NotSentError);
  assert.deepEqual([...reserved], [10, 11, 12], 'a refused plan consumes nothing');
  planPlacement(ACCOUNT, pair, reserved);
  assert.deepEqual([...reserved], [12]);
  assert.throws(() => planPlacement(ACCOUNT, pair, reserved), /not reserved/);
});

test('Approved offline paper plan: a silent Gateway is an error not an empty answer', async () => {
  const silent = await ready({ reqAllOpenOrders: () => {} }, {}, 20);
  await assert.rejects(() => silent.gateway.openOrderStatuses(), /timed out/);
});

test('Approved offline paper plan: nextValidId outside the order range is ignored so order ids never reach request ids', async () => {
  const t = await ready();
  for (const bad of [0, -5, 1.5, Number.NaN, 1_000_000_000, 4_000_000_000, 'x']) t.bus.emit('nextValidId', bad);
  assert.equal(await t.gateway.nextOrderId(), 100);
});

test('Approved offline paper plan: an account change leaves a market-rule read refused so its late answer cannot serve the next read of that rule', async () => {
  let asked = 0;
  const t = await ready({ reqMarketRule: () => { asked += 1; } }, {}, 30);
  const first = t.gateway.priceIncrements(265598).then(() => 'answered', (error: Error) => error.message);
  await new Promise(resolve => setImmediate(resolve));
  t.bus.emit('managedAccounts', ACCOUNT);
  assert.match(await first, /account list changed/);
  t.bus.emit('managedAccounts', ACCOUNT);
  await assert.rejects(() => t.gateway.priceIncrements(265598), /did not finish/);
  assert.equal(asked, 1);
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
    const seen = JSON.parse(run.stdout) as { connects: number; missingEvents: string[]; missingMethods: string[]; connected: boolean; answers: { managed: string; errorEnds: string; open: unknown[]; completed: unknown[]; summary: unknown }; refused: string; writeRefused: string };
    assert.deepEqual([seen.connects, seen.connected, seen.missingEvents, seen.missingMethods], [0, false, [], []]);
    assert.equal(seen.answers.managed, ACCOUNT);
    assert.match(seen.answers.errorEnds, /IBKR error 200/);
    assert.match(seen.refused, /not a paper port/);
    assert.match(seen.writeRefused, /orders are off/);
    // The managed-account, order-status, open-order, completed-order and error messages all pass through the pinned
    // decoder: two orders sharing a number stay apart by client, and the completed order carries no client or order id.
    assert.deepEqual(seen.answers.open, [
      { orderId: 100, clientId: 3, permId: 7100, status: 'Filled', filled: 4, remaining: 0, avgFillPrice: 238.5, conId: 265598, account: ACCOUNT, action: 'BUY' },
      { orderId: 100, clientId: 9, permId: 7300, status: 'Cancelled', filled: 0, remaining: 4, avgFillPrice: 0, conId: 777, account: ACCOUNT, action: 'SELL' },
    ]);
    assert.deepEqual(seen.answers.completed, [{ orderId: 0, completed: true, permId: 7101, status: 'Filled', filled: 4, remaining: 0, avgFillPrice: 0, conId: 265598, account: ACCOUNT, action: 'SELL' }]);
    assert.deepEqual(seen.answers.summary, { account: ACCOUNT, cashDollars: 2500.5, positions: [{ conId: 265598, units: 4 }], workingOrders: 2, completedOrders: 1, executions: 0 });
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('Approved offline paper plan: the application factory refuses placement and cancellation at the SDK boundary and never sends them', async () => {
  const t = fakeApi();
  const gateway = createStoqeyGateway(t.api, { account: ACCOUNT, clientId: 3, timeoutMs: 20 });
  gateway.handshake();
  t.bus.emit('nextValidId', 100);
  await new Promise(resolve => setImmediate(resolve));
  const id = await gateway.nextOrderId();
  const base = { action: 'BUY' as const, orderType: 'LMT' as const, totalQuantity: 1, lmtPrice: 1, tif: 'IOC' as const, account: ACCOUNT, orderRef: 'r' };
  await assert.rejects(() => gateway.place(contract, [{ ...base, orderId: id, transmit: true }]), /orders are off/);
  await assert.rejects(() => gateway.cancel(id, 3), /orders are off/);
  assert.ok(!t.sent.some(item => item.startsWith('placeOrder') || item.startsWith('cancelOrder')));
  assert.throws(() => createStoqeyGateway(t.api, { account: 'U1234567', clientId: 3 }), NotSentError);
});

test('Approved offline paper plan: a second managed account that is not the configured one stops every request', async () => {
  const t = fakeApi();
  const gateway = createStoqeyGateway(t.api, { account: ACCOUNT, clientId: 3, timeoutMs: 20 });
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

test('Approved offline paper plan: an open-order read reports only the rows it brought back, and order ids never reach the request-id range', async () => {
  const t = await ready();
  t.bus.emit('orderStatus', 55, 'Submitted', 0, 4, 0, 7055, 0, 0, 3, '', 0);
  assert.deepEqual(await t.gateway.openOrderStatuses(), []);
  t.bus.emit('nextValidId', 999_999_994);
  assert.equal(await t.gateway.nextOrderId(), 999_999_994);
  assert.equal(await t.gateway.nextOrderId(), 999_999_997);
  await assert.rejects(() => t.gateway.nextOrderId(), /exhausted/);
});

test('Approved offline paper plan: an order id reserved before an account change is not spent after it', async () => {
  const t = await ready();
  const id = await t.gateway.nextOrderId();
  const base = { action: 'BUY' as const, orderType: 'LMT' as const, totalQuantity: 1, lmtPrice: 1, tif: 'IOC' as const, account: ACCOUNT, orderRef: 'r', transmit: true };
  await assert.rejects(() => t.gateway.place(contract, [{ ...base, orderId: id }]), /orders are off/);
  const second = await t.gateway.nextOrderId();
  t.bus.emit('managedAccounts', ACCOUNT);
  await assert.rejects(() => t.gateway.place(contract, [{ ...base, orderId: second }]), /not reserved/);
});

test('Approved offline paper plan: an account-summary read cut off by an account change does not send its cleanup to the new epoch', async () => {
  let cancelled = 0;
  const t = await ready({ reqAccountSummary: () => {}, cancelAccountSummary: () => { cancelled += 1; } }, {}, 40);
  const read = t.gateway.accountSummary(['TotalCashValue']).then(() => 'answered', (error: Error) => error.message);
  await new Promise(resolve => setImmediate(resolve));
  t.bus.emit('managedAccounts', ACCOUNT);
  assert.match(await read, /account list changed/);
  assert.equal(cancelled, 0);
});

// An open-order snapshot is anchored on its openOrder rows (review finding sdk-request-correlation).
test('Approved offline paper plan: an open order with no status, a contradictory report or a status naming another permanent id fails the read instead of passing as empty', async () => {
  const row = (bus: EventEmitter, patch: Record<string, unknown> = {}) => bus.emit('openOrder', 100, { conId: 265598 }, { clientId: 3, account: ACCOUNT, action: 'BUY', permId: 7100, ...patch }, {});
  const status = (bus: EventEmitter, permId = 7100) => bus.emit('orderStatus', 100, 'Submitted', 0, 4, 0, permId, 0, 0, 3, '', 0);
  const read = async (feed: (bus: EventEmitter) => void) => {
    let bus!: EventEmitter;
    const t = await ready({ reqAllOpenOrders: () => queueMicrotask(() => { feed(bus); bus.emit('openOrderEnd'); }) });
    bus = t.bus;
    return t.gateway.openOrderStatuses();
  };
  await assert.rejects(() => read(bus => row(bus)), /no status/);
  await assert.rejects(() => read(bus => { row(bus); status(bus, 7999); }), /different permanent ids/);
  await assert.rejects(() => read(bus => { row(bus); row(bus, { action: 'SELL' }); status(bus); }), /two different ways/);
  await assert.rejects(() => read(bus => { row(bus, { account: 'DU7654321' }); status(bus); }), /does not name this paper account/);
  assert.equal((await read(bus => { row(bus); status(bus); })).length, 1);
});

// a what-if is answered only by the reserving client's own reply.
test('Approved offline paper plan: a what-if ignores a sibling client\'s same-number reply and waits for the reply of its own client', async () => {
  let bus!: EventEmitter;
  const t = await ready({ placeOrder: (id, _contract, order) => queueMicrotask(() => {
    bus.emit('openOrder', id, {}, { ...order, clientId: 9, account: ACCOUNT }, { commission: 9, commissionCurrency: 'USD' });
    bus.emit('openOrder', id, {}, { ...order, clientId: 3, account: 'DU7654321' }, { commission: 8, commissionCurrency: 'USD' });
    bus.emit('openOrder', id, {}, { ...order, clientId: 3, account: ACCOUNT }, { commission: 1.2, commissionCurrency: 'USD' });
  }) });
  bus = t.bus;
  const base = { action: 'BUY' as const, orderType: 'LMT' as const, totalQuantity: 1, lmtPrice: 1, tif: 'IOC' as const, transmit: false, account: ACCOUNT, orderRef: 'w', orderId: 0 };
  assert.deepEqual(await t.gateway.whatIf(contract, base), { commission: 1.2, commissionCurrency: 'USD' });
});

test('Approved offline paper plan: an execution with an unknown side or an unusable price fails the read instead of being counted as a sale', async () => {
  const bad = (patch: Record<string, unknown>) => { let bus!: EventEmitter; const t = ready({ reqExecutions: id => queueMicrotask(() => { bus.emit('execDetails', id, { conId: 265598 }, { execId: '0000e0d5.65a12345.01.01', orderId: 100, permId: 7100, clientId: 3, acctNumber: ACCOUNT, side: 'BOT', shares: 4, price: 238.5, time: '20261209 15:00:01 UTC', ...patch }); bus.emit('execDetailsEnd', id); }) }); return t.then(r => { bus = r.bus; return r.gateway.executions(); }); };
  await assert.rejects(() => bad({ side: 'SHORT' }), /no known side/);
  await assert.rejects(() => bad({ price: Number.NaN }), /no usable size or price/);
});

// a snapshot is what stood at its end marker, and one order that named two permanent ids fails the read even when the later status looks fine.
test('Approved offline paper plan: rows after the open-order end marker are not in the snapshot, and an order that changed its permanent id fails the read', async () => {
  const read = async (feed: (bus: EventEmitter) => void) => {
    let bus!: EventEmitter;
    const t = await ready({ reqAllOpenOrders: () => queueMicrotask(() => feed(bus)) });
    bus = t.bus;
    return t.gateway.openOrderStatuses();
  };
  const row = (bus: EventEmitter, id = 100) => bus.emit('openOrder', id, { conId: 265598 }, { clientId: 3, account: ACCOUNT, action: 'BUY', permId: 7100 }, {});
  const status = (bus: EventEmitter, permId: number, state = 'Submitted', id = 100) => bus.emit('orderStatus', id, state, 0, 4, 0, permId, 0, 0, 3, '', 0);
  const late = await read(bus => { row(bus); status(bus, 7100); bus.emit('openOrderEnd'); row(bus, 101); });
  assert.deepEqual(late.map(item => item.orderId), [100], 'an asynchronous row after the end marker is not part of this read');
  await assert.rejects(() => read(bus => { row(bus); status(bus, 7100); status(bus, 7999); bus.emit('openOrderEnd'); }), /two different ways/);
  const progressed = await read(bus => { row(bus); status(bus, 7100, 'PreSubmitted'); status(bus, 7100, 'Submitted'); bus.emit('openOrderEnd'); });
  assert.equal(progressed[0].status, 'Submitted', 'a status that moves on under the same permanent id is not a conflict');
});

// a commission reported two ways stays a conflict, not a missing fee.
test('Approved offline paper plan: two different commission reports, or one unreadable report, read as a conflict, and a missing report as a pending fee', async () => {
  const run = async (reports: { commission: number; currency: string }[]) => {
    let bus!: EventEmitter;
    const t = await ready({ reqExecutions: id => queueMicrotask(() => {
      for (const report of reports) bus.emit('commissionReport', { execId: '0000e0d5.65a12345.01.01', ...report });
      bus.emit('execDetails', id, { conId: 265598 }, { execId: '0000e0d5.65a12345.01.01', orderId: 100, permId: 7100, clientId: 3, acctNumber: ACCOUNT, side: 'BOT', shares: 4, price: 238.5, time: '20261209 15:00:01 UTC' });
      bus.emit('execDetailsEnd', id);
    }) });
    bus = t.bus;
    return (await t.gateway.executions())[0].commission;
  };
  assert.equal(await run([]), null);
  assert.equal(await run([{ commission: 1.4, currency: 'USD' }, { commission: 1.4, currency: 'USD' }]), 1.4);
  assert.ok(Number.isNaN(await run([{ commission: 1.4, currency: 'USD' }, { commission: 2.8, currency: 'USD' }]) as number));
  // One report with no readable figure is malformed, not a fee still to come, so it cannot pass for a missing report.
  assert.ok(Number.isNaN(await run([{ commission: Number.NaN, currency: 'USD' }]) as number));
  assert.ok(Number.isNaN(await run([{ commission: undefined as unknown as number, currency: 'USD' }]) as number));
});

test('IBKR loop adapter (AGT-259): SDK wrapper parses contract search (.L/GBPUSD), accountValues, level-1 last tick + CASH routing, openOrder prices, and historicalData sentinel', async () => {
  let bus!: EventEmitter;
  const queries: Record<string, unknown>[] = [];
  const mktContracts: Record<string, unknown>[] = [];
  const t = await ready({
    reqContractDetails: (id, query) => {
      queries.push(query);
      queueMicrotask(() => {
        if (query.secType === 'CASH' || query.conId === 12087792) {
          bus.emit('contractDetails', id, {
            contract: { conId: 12087792, symbol: 'GBP', secType: 'CASH', currency: 'USD', exchange: 'IDEALPRO' },
            longName: 'British pound',
            orderTypes: 'LMT,MKT',
            validExchanges: 'IDEALPRO',
            marketRuleIds: '239',
          });
        } else if (query.currency === 'GBP') {
          bus.emit('contractDetails', id, {
            contract: { conId: 39341214, symbol: 'SHEL', secType: 'STK', currency: 'GBP', exchange: 'SMART', primaryExch: 'LSE' },
            longName: 'SHELL PLC',
            priceMagnifier: 100,
            orderTypes: 'LMT,STP,MKT',
            minSize: 1,
            sizeIncrement: 1,
            ineligibilityReasonList: [{ id: 'PERM', description: 'No LSE permission' }],
            validExchanges: 'SMART,LSE',
            marketRuleIds: '26,26',
          });
        } else {
          bus.emit('contractDetails', id, {
            contract: { conId: 265598, symbol: 'AAPL', secType: 'STK', currency: 'USD', exchange: 'SMART', primaryExch: 'NASDAQ' },
            longName: 'Apple Inc',
            orderTypes: 'LMT,STP,MKT',
            validExchanges: 'SMART,NASDAQ',
            marketRuleIds: '26,26',
          });
        }
        bus.emit('contractDetailsEnd', id);
      });
    },
    reqMktData: (id, mktContract) => {
      mktContracts.push(mktContract);
      queueMicrotask(() => {
        bus.emit('marketDataType', id, 1);
        bus.emit('tickPrice', id, 1, 238.48, {});
        bus.emit('tickPrice', id, 2, 238.50, {});
        bus.emit('tickPrice', id, 4, 238.49, {});
        bus.emit('tickSnapshotEnd', id);
      });
    },
    reqAllOpenOrders: () => queueMicrotask(() => {
      bus.emit('orderStatus', 101, 'PreSubmitted', 0, 4, 0, 7101, 100, 0, 3, '', 0);
      bus.emit('openOrder', 101, { conId: 265598 }, { clientId: 3, account: ACCOUNT, action: 'SELL', permId: 7101, auxPrice: 233.74, lmtPrice: 1.7976931348623157e308 }, {});
      bus.emit('openOrderEnd');
    }),
    reqHistoricalData: (id) => queueMicrotask(() => {
      bus.emit('historicalData', id, '20261204', 237.0, 239.5, 236.2, 238.5, 120000, 500, 238.1, false);
      bus.emit('historicalData', id, '20261207', 238.5, 240.0, 238.0, 239.2, 95000, 410, 239.0, false);
      bus.emit('historicalData', id, 'finished-20261204  -20261207  ', -1, -1, -1, -1, -1, -1, -1, false);
    }),
  });
  bus = t.bus;

  const fx = await t.gateway.searchContracts('GBPUSD');
  assert.deepEqual(queries[0], { symbol: 'GBP', secType: 'CASH', currency: 'USD', exchange: 'IDEALPRO' });
  assert.deepEqual(fx.map(item => [item.conId, item.symbol, item.secType]), [[12087792, 'GBPUSD'.slice(0, 3), 'CASH']]);

  const uk = await t.gateway.searchContracts('SHEL.L');
  assert.deepEqual(queries[1], { symbol: 'SHEL', secType: 'STK', currency: 'GBP', exchange: 'SMART', primaryExch: 'LSE' });
  assert.deepEqual(uk[0].ineligibilityReasons, ['No LSE permission']);
  assert.equal(uk[0].longName, 'SHELL PLC');
  assert.equal(uk[0].priceMagnifier, 100);

  const acctVals = await t.gateway.accountValues();
  assert.deepEqual(acctVals, [{ tag: 'TradingType-S', value: 'STKNOPT', currency: 'USD' }]);

  const q = await t.gateway.quote(265598);
  assert.deepEqual({ ask: q.ask, bid: q.bid, last: q.last, marketDataType: q.marketDataType, tickType: q.tickType }, { ask: 238.5, bid: 238.48, last: 238.49, marketDataType: 1, tickType: 2 });
  await t.gateway.quote(12087792);
  assert.equal(mktContracts[1].exchange, 'IDEALPRO');
  assert.equal(mktContracts[1].secType, 'CASH');

  const open = await t.gateway.openOrderStatuses();
  assert.equal(open[0].auxPrice, 233.74);
  assert.equal(open[0].lmtPrice, undefined);

  const bars = await t.gateway.historicalData({ contract, durationStr: '5 D', barSizeSetting: '1 day' });
  assert.equal(bars.length, 2);
  assert.deepEqual(bars[0], { time: '20261204', open: 237.0, high: 239.5, low: 236.2, close: 238.5, volume: 120000 });
});
