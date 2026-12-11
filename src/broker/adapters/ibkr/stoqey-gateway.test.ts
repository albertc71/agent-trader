import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { NotSentError } from '../../errors.ts';
import { assertPaperEndpoint, createStoqeyGateway } from './stoqey-gateway.ts';
import type { IbApiLike } from './stoqey-gateway.ts';

// Answers follow the TWS API's documented callback order; a real Gateway can still differ in timing.
function fakeApi() {
  const bus = new EventEmitter();
  const sent: string[] = [];
  const later = (fn: () => void) => queueMicrotask(fn);
  const api: IbApiLike = {
    on: (event, listener) => bus.on(event, listener),
    reqManagedAccts: () => { sent.push('reqManagedAccts'); later(() => bus.emit('managedAccounts', 'DU1234567')); },
    reqAccountSummary: (id, _group, tags) => { sent.push(`reqAccountSummary ${tags}`); later(() => { bus.emit('accountSummary', id, 'DU1234567', 'TotalCashValue', '99500.25', 'USD'); bus.emit('accountSummaryEnd', id); }); },
    cancelAccountSummary: () => { sent.push('cancelAccountSummary'); },
    reqPositions: () => { sent.push('reqPositions'); later(() => { bus.emit('position', 'DU1234567', { conId: 265598 }, 4, 238.5); bus.emit('positionEnd'); }); },
    reqAllOpenOrders: () => { sent.push('reqAllOpenOrders'); later(() => bus.emit('openOrderEnd')); },
    reqExecutions: (id) => { sent.push('reqExecutions'); later(() => {
      bus.emit('commissionReport', { execId: '0000e0d5.65a12345.01.01', commission: 1.4, currency: 'USD' });
      bus.emit('execDetails', id, { conId: 265598 }, { execId: '0000e0d5.65a12345.01.01', orderId: 100, permId: 7100, clientId: 3, acctNumber: 'DU1234567', side: 'BOT', shares: 4, price: 238.5, time: '20261209 15:00:01' });
      bus.emit('execDetailsEnd', id); }); },
    reqContractDetails: (id, query) => { sent.push(`reqContractDetails ${JSON.stringify(query)}`); later(() => {
      bus.emit('contractDetails', id, { contract: { conId: 265598, symbol: 'AAPL', currency: 'USD', primaryExch: 'NASDAQ' }, marketRuleIds: '26,26' });
      bus.emit('contractDetailsEnd', id); }); },
    reqMarketRule: (ruleId) => { sent.push('reqMarketRule'); later(() => bus.emit('marketRule', ruleId, [{ lowEdge: 0, increment: 0.01 }])); },
    reqMktData: () => { throw new Error('not used'); },
    placeOrder: (id, _contract, order) => { sent.push(`placeOrder ${id} ${order.orderType} ${order.transmit}`); if (order.whatIf) later(() => bus.emit('openOrder', id, {}, order, { commission: 1.7976931348623157e308 })); },
    cancelOrder: (id) => { sent.push(`cancelOrder ${id}`); },
  };
  return { api, bus, sent };
}

test('Approved offline paper plan: the SDK wrapper turns documented Gateway callbacks into the engine gateway answers', async () => {
  const { api, bus, sent } = fakeApi();
  const gateway = createStoqeyGateway(api, { timeoutMs: 200 });
  const accounts: string[] = [];
  gateway.onManagedAccounts(list => accounts.push(list));
  await assert.rejects(() => gateway.nextOrderId(), NotSentError);
  gateway.handshake();
  bus.emit('nextValidId', 100);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(accounts, ['DU1234567']);
  assert.equal(await gateway.managedAccounts(), 'DU1234567');
  assert.equal(await gateway.nextOrderId(), 100);
  assert.equal(await gateway.nextOrderId(), 103);
  assert.deepEqual(await gateway.accountSummary(['TotalCashValue']), [{ tag: 'TotalCashValue', value: '99500.25', currency: 'USD' }]);
  assert.deepEqual(await gateway.positions(), [{ account: 'DU1234567', conId: 265598, pos: 4, avgCost: 238.5 }]);
  assert.deepEqual(await gateway.executions(), [{ execId: '0000e0d5.65a12345.01.01', orderId: 100, permId: 7100, clientId: 3, conId: 265598, account: 'DU1234567', side: 'BOT', shares: 4, price: 238.5, at: '20261209 15:00:01', commission: 1.4, commissionCurrency: 'USD' }]);
  assert.deepEqual(await gateway.contract(265598), { conId: 265598, symbol: 'AAPL', currency: 'USD', exchange: 'NASDAQ' });
  assert.deepEqual(await gateway.priceIncrements(265598), [{ lowEdge: 0, increment: 0.01 }]);
  bus.emit('orderStatus', 100, 'Filled', 4, 0, 238.5, 7100);
  bus.emit('orderStatus', 101, 'SomethingNew', 0, 4, 0, 7101);
  assert.deepEqual(await gateway.openOrderStatuses(), [{ orderId: 100, permId: 7100, status: 'Filled', filled: 4, remaining: 0, avgFillPrice: 238.5 }]);
  const contract = { conId: 265598, symbol: 'AAPL', currency: 'USD', exchange: 'NASDAQ' };
  assert.deepEqual(await gateway.whatIf(contract, { orderId: 0, action: 'BUY', orderType: 'LMT', totalQuantity: 1, lmtPrice: 1, tif: 'IOC', transmit: false, account: 'DU1234567', orderRef: 'w' }), { commission: null, commissionCurrency: null });
  assert.equal(sent.at(-1)?.startsWith('placeOrder'), true);
  bus.emit('disconnected');
  await assert.rejects(() => gateway.nextOrderId(), NotSentError);
  assert.equal(await gateway.managedAccounts(), '');
});

test('Approved offline paper plan: a placement sends only its last order to transmit, and a silent Gateway is an error not an empty answer', async () => {
  const { api, sent } = fakeApi();
  const gateway = createStoqeyGateway(api, { timeoutMs: 20 });
  const contract = { conId: 265598, symbol: 'AAPL', currency: 'USD', exchange: 'NASDAQ' };
  const base = { action: 'BUY' as const, orderType: 'LMT' as const, totalQuantity: 1, lmtPrice: 1, tif: 'IOC' as const, account: 'DU1234567', orderRef: 'r' };
  await assert.rejects(() => gateway.place(contract, [{ ...base, orderId: 1, transmit: true }, { ...base, orderId: 2, transmit: true }]), NotSentError);
  await assert.rejects(() => gateway.place(contract, [{ ...base, orderId: 1, transmit: false }]), NotSentError);
  assert.deepEqual(sent, []);
  await gateway.place(contract, [{ ...base, orderId: 1, transmit: false }, { ...base, orderId: 2, transmit: true }]);
  assert.deepEqual(sent, ['placeOrder 1 LMT false', 'placeOrder 2 LMT true']);
  const silent = createStoqeyGateway({ ...api, reqAllOpenOrders: () => {} }, { timeoutMs: 20 });
  await assert.rejects(() => silent.openOrderStatuses(), /timed out/);
});

test('Approved offline paper plan: only a loopback Gateway on a paper port is accepted', () => {
  assertPaperEndpoint('127.0.0.1', 4002);
  assertPaperEndpoint('localhost', 7497);
  for (const [host, port] of [['127.0.0.1', 4001], ['127.0.0.1', 7496], ['127.0.0.1', 0], ['192.168.1.20', 4002], ['gateway.example.com', 7497]] as const) {
    assert.throws(() => assertPaperEndpoint(host, port), NotSentError, `${host}:${port}`);
  }
});

test('Approved offline paper plan: the pinned @stoqey/ib 1.6.15 has every call and event the wrapper uses, and loading it opens no connection', async () => {
  const before = process.getActiveResourcesInfo().filter(name => name === 'TCPSocketWrap' || name === 'TCPConnectWrap').length;
  const sdk = await import('@stoqey/ib');
  const api = new sdk.IBApi({ host: '127.0.0.1', port: 4002 });
  const after = process.getActiveResourcesInfo().filter(name => name === 'TCPSocketWrap' || name === 'TCPConnectWrap').length;
  assert.equal(after, before);
  for (const method of ['reqManagedAccts', 'reqAccountSummary', 'cancelAccountSummary', 'reqPositions', 'reqAllOpenOrders', 'reqExecutions', 'reqContractDetails', 'reqMarketRule', 'reqMktData', 'placeOrder', 'cancelOrder', 'on']) {
    assert.equal(typeof (api as unknown as Record<string, unknown>)[method], 'function', method);
  }
  const names = Object.values(sdk.EventName) as string[];
  for (const event of ['nextValidId', 'managedAccounts', 'disconnected', 'orderStatus', 'openOrder', 'openOrderEnd', 'commissionReport', 'accountSummary', 'accountSummaryEnd', 'position', 'positionEnd', 'execDetails', 'execDetailsEnd', 'contractDetails', 'contractDetailsEnd', 'marketRule', 'tickPrice', 'error']) {
    assert.ok(names.includes(event), event);
  }
});
