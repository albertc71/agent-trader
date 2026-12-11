import test from 'node:test';
import assert from 'node:assert/strict';
import { NotSentError } from '../../errors.ts';
import type { BrokerAdapter, OpenOrder } from '../../adapter.ts';
import { createGatewayStandIn } from './gateway-stand-in.ts';
import { createPaperIbkrBroker, roundToTick } from './paper-broker.ts';
import type { LotLedger } from './paper-broker.ts';
import { createPaperSession } from './paper-session.ts';
import type { IbExecution, IbOrderStatus } from './gateway.ts';
import type { RecordedOrderBinding } from './execution-reconciliation.ts';
import { ibkrKey } from './venue.ts';

const ACCOUNT = 'DU1234567';
const AAPL = { conId: 265598, symbol: 'AAPL', currency: 'USD', exchange: 'SMART' };
const VOD = { conId: 4082345, symbol: 'VOD', currency: 'GBP', exchange: 'LSE' };
const order: OpenOrder = { symbol: 'AAPL', instrument: ibkrKey(265598), units: 4, limitRate: 238.505, stopLossRate: 233.7349, takeProfitRate: 248.0401 };

function ledgerStandIn(): LotLedger & { all: RecordedOrderBinding[]; trusted: IbExecution[] } {
  const all: RecordedOrderBinding[] = [];
  const trusted: IbExecution[] = [];
  return { all, trusted, bindings: () => all, trustedExecutions: () => trusted.map(item => ({ account: item.account, clientId: item.clientId, orderId: item.orderId, permId: item.permId, contractId: item.conId, execId: item.execId, side: item.side, shares: item.shares })), bind: binding => { all.push(binding); } };
}

const exec = (patch: Partial<IbExecution>): IbExecution => ({ execId: '0000e0d5.65a12345.01.01', orderId: 100, permId: 7100, clientId: 3, conId: 265598, account: ACCOUNT, side: 'BOT', shares: 4, price: 238.5, at: '2026-12-09T15:00:01Z', commission: 1.4, commissionCurrency: 'USD', ...patch });
const status = (patch: Partial<IbOrderStatus>): IbOrderStatus => ({ orderId: 100, permId: 7100, status: 'Filled', filled: 4, remaining: 0, avgFillPrice: 238.5, ...patch });

function build(script: Parameters<typeof createGatewayStandIn>[0] = {}, protection: 'verified' | 'unverified' = 'verified', baseCurrency = 'USD') {
  const standIn = createGatewayStandIn({ contracts: [AAPL, VOD], ...script });
  const session = createPaperSession(ACCOUNT);
  standIn.gateway.onManagedAccounts(accounts => session.onManagedAccounts(accounts));
  standIn.gateway.onDisconnect(() => session.onDisconnect());
  const ledger = ledgerStandIn();
  const broker = createPaperIbkrBroker({ gateway: standIn.gateway, session, ledger, clientId: 3, baseCurrency, protection });
  return { ...standIn, session, ledger, broker };
}

test('Approved offline paper plan: no broker call reaches Gateway until this connection confirmed the one paper account', async () => {
  const situations: [string, (t: ReturnType<typeof build>) => void][] = [
    ['never answered', () => {}],
    ['live account', t => t.managedAccounts('U7654321')],
    ['paper account beside another', t => t.managedAccounts(`${ACCOUNT},DU7654321`)],
    ['another paper account', t => t.managedAccounts('DU7654321')],
    ['answered then disconnected', t => { t.managedAccounts(ACCOUNT); t.disconnect(); }],
  ];
  for (const [name, arrange] of situations) {
    const t = build();
    arrange(t);
    const b = t.broker as BrokerAdapter;
    const calls: (() => Promise<unknown>)[] = [
      () => b.portfolio(), () => b.eligibility(['AAPL']), () => b.open(order, 'r', () => {}), () => b.lookupOpen({ orderId: 100, instrument: order.instrument }),
      () => b.close(100, order.instrument, 'r'), () => b.lookupClose(101), () => b.cancel(100, 'r'), () => b.quoteCosts!(order),
    ];
    for (const call of calls) await assert.rejects(call, NotSentError, name);
    assert.deepEqual(t.calls, [], name);
  }
  const t = build();
  t.managedAccounts(ACCOUNT); t.disconnect();
  await assert.rejects(() => t.broker.portfolio(), NotSentError);
  t.managedAccounts(ACCOUNT);
  t.state.statuses.push(status({ status: 'Submitted', filled: 0, remaining: 4 }));
  assert.deepEqual(await t.broker.lookupOpen({ orderId: 100, instrument: order.instrument }), { state: 'pending', waitingForMarket: false });
});

test('Approved offline paper plan: an unverified IOC protection sends no buy', async () => {
  const t = build({}, 'unverified');
  t.managedAccounts(ACCOUNT);
  await assert.rejects(() => t.broker.open(order, 'r'), /not verified/);
  assert.deepEqual(t.placed, []);
  assert.equal((await t.broker.eligibility(['AAPL']))[0].canOpen, false);
  assert.deepEqual(t.broker.capabilities.orderTypes, []);
});

test('Approved offline paper plan: a verified buy is one whole-share IOC limit with linked stop and target on tick prices', async () => {
  const t = build();
  t.managedAccounts(ACCOUNT);
  let before = 0;
  const sent = await t.broker.open(order, 'req-1', () => { before += 1; assert.equal(t.placed.length, 0); });
  assert.equal(before, 1);
  assert.deepEqual(sent, { orderId: 100 });
  const [{ orders }] = t.placed;
  assert.deepEqual(orders.map(item => [item.orderId, item.parentId, item.action, item.orderType, item.tif, item.transmit, item.totalQuantity]), [
    [100, undefined, 'BUY', 'LMT', 'IOC', false, 4],
    [101, 100, 'SELL', 'STP', 'GTC', false, 4],
    [102, 100, 'SELL', 'LMT', 'GTC', true, 4],
  ]);
  assert.deepEqual([orders[0].lmtPrice, orders[1].auxPrice, orders[2].lmtPrice], [238.5, 233.74, 248.05]);
  assert.ok(orders.every(item => item.account === ACCOUNT && item.orderRef === 'req-1'));
  await assert.rejects(() => t.broker.open({ ...order, units: 1.5 }, 'r'), NotSentError);
  await assert.rejects(() => t.broker.open({ ...order, stopLossRate: 239 }, 'r'), NotSentError);
  await assert.rejects(() => t.broker.open({ ...order, instrument: 'etoro:1001' }, 'r'), NotSentError);
});

test('Approved offline paper plan: tick sizes follow the market rule band of each price', () => {
  const rule = [{ lowEdge: 0, increment: 0.0001 }, { lowEdge: 1, increment: 0.01 }, { lowEdge: 100, increment: 0.05 }];
  assert.equal(roundToTick(0.99996, rule, 'down'), 0.9999);
  assert.equal(roundToTick(1.004, rule, 'up'), 1.01);
  assert.equal(roundToTick(100.07, rule, 'down'), 100.05);
  assert.equal(roundToTick(100.07, rule, 'up'), 100.1);
  assert.equal(roundToTick(100, rule, 'down'), 100);
  assert.throws(() => roundToTick(10, [], 'down'), NotSentError);
  assert.throws(() => roundToTick(Number.NaN, rule, 'down'), NotSentError);
});

test('Approved offline paper plan: Gateway order states map to terminal, partial and unknown buy states', async () => {
  const t = build();
  t.managedAccounts(ACCOUNT);
  const ask = () => t.broker.lookupOpen({ orderId: 100, instrument: order.instrument });
  const set = (statuses: IbOrderStatus[], executions: IbExecution[]) => { t.state.statuses = statuses; t.state.executions = executions; };
  set([], []);
  assert.deepEqual(await ask(), { state: 'unknown' });
  set([status({ status: 'PreSubmitted', filled: 0, remaining: 4, permId: 0 })], []);
  assert.deepEqual(await ask(), { state: 'pending', waitingForMarket: false });
  set([status({ status: 'Submitted', filled: 2, remaining: 2 })], [exec({ shares: 2 })]);
  assert.deepEqual(await ask(), { state: 'partial' });
  set([status({ status: 'Cancelled', filled: 2, remaining: 2 })], [exec({ shares: 2 })]);
  assert.deepEqual(await ask(), { state: 'partial-terminal', orderId: 100, positionId: 100, fill: { price: 238.5, units: 2, at: '2026-12-09T15:00:01Z', conversionRate: 1, feesUsd: 1.4 } });
  set([status({ status: 'Cancelled', filled: 0, remaining: 4 })], []);
  assert.deepEqual(await ask(), { state: 'cancelled', executed: false });
  set([status({ status: 'Inactive', filled: 0, remaining: 4 })], []);
  assert.deepEqual(await ask(), { state: 'rejected', executed: false });
  set([status({ status: 'Filled' })], [exec({ shares: 3 })]);
  assert.deepEqual(await ask(), { state: 'unknown' });
  set([status({ status: 'Filled' })], [exec({ account: 'DU7654321' })]);
  assert.deepEqual(await ask(), { state: 'unknown' });
  set([status({ status: 'Filled' })], [exec({ commission: null, commissionCurrency: null })]);
  assert.deepEqual(await ask(), { state: 'filled', orderId: 100, positionId: 100 });
  set([status({ status: 'Filled' })], [exec({})]);
  assert.deepEqual(await ask(), { state: 'filled', orderId: 100, positionId: 100, fill: { price: 238.5, units: 4, at: '2026-12-09T15:00:01Z', conversionRate: 1, feesUsd: 1.4 } });
});

// Two journal lots share the AAPL contract: only the lot asked for is sold, once, for exactly what it holds.
test('Approved offline paper plan: a sale takes only the asked lot of a shared contract, cancels its protection, and cannot repeat', async () => {
  const t = build();
  t.managedAccounts(ACCOUNT);
  const buyA = exec({});
  const buyB = exec({ orderId: 150, permId: 7103, execId: '0000e0d5.65a12347.01.01', shares: 2 });
  t.ledger.all.push(
    { account: ACCOUNT, lotId: 'lot-100', clientId: 3, orderId: 100, permId: 7100, contractId: 265598, side: 'BOT' },
    { account: ACCOUNT, lotId: 'lot-103', clientId: 3, orderId: 150, permId: 7103, contractId: 265598, side: 'BOT' });
  t.ledger.trusted.push(buyA, buyB);
  t.state.executions = [buyA, buyB];
  await t.broker.open(order, 'r');
  await assert.rejects(() => t.broker.close(100, ibkrKey(4082345), 'c'), /owns no such lot/);
  await assert.rejects(() => t.broker.close(999, order.instrument, 'c'), /owns no such lot/);
  const sale = await t.broker.close(100, order.instrument, 'c');
  assert.deepEqual(t.cancelled, [101, 102]);
  const last = t.placed[t.placed.length - 1].orders[0];
  assert.deepEqual([last.action, last.orderType, last.totalQuantity], ['SELL', 'MKT', 4]);
  await assert.rejects(() => t.broker.close(100, order.instrument, 'c2'), /already open/);
  t.state.statuses = [status({ orderId: sale.orderId, permId: 7200, filled: 4, remaining: 0 })];
  const saleExec = exec({ orderId: sale.orderId, permId: 7200, execId: '0000e0d5.65a12400.01.01', side: 'SLD', shares: 4 });
  t.state.executions = [buyA, buyB, saleExec];
  t.ledger.trusted.push(saleExec);
  assert.deepEqual(await t.broker.lookupClose(sale.orderId), { state: 'filled', positionId: 100, remainingUnits: 0 });
  assert.equal(t.ledger.all.at(-1)?.side, 'SLD');
  await assert.rejects(() => t.broker.close(150, order.instrument, 'c3').then(async () => t.broker.close(150, order.instrument, 'c4')), /already open/);
});

test('Approved offline paper plan: costs come from IBKR what-if, add the 0.03% conversion and 0.5% London stamp duty, and never invent a commission', async () => {
  const us = build({ whatIf: { commission: 1.4, commissionCurrency: 'USD' } }, 'verified', 'GBP');
  us.managedAccounts(ACCOUNT);
  const quoted = await us.broker.quoteCosts!({ ...order, units: 10, limitRate: 200 });
  assert.deepEqual(quoted.charges, [{ kind: 'commission', amount: 1.4, currency: 'USD' }, { kind: 'fx', amount: 0.6, currency: 'USD' }]);
  const uk = build({ whatIf: { commission: 1, commissionCurrency: 'GBP' } }, 'verified', 'GBP');
  uk.managedAccounts(ACCOUNT);
  const ukQuote = await uk.broker.quoteCosts!({ symbol: 'VOD', instrument: ibkrKey(4082345), units: 1000, limitRate: 0.72, stopLossRate: 0.7, takeProfitRate: 0.75 });
  assert.deepEqual(ukQuote.charges, [{ kind: 'commission', amount: 1, currency: 'GBP' }, { kind: 'sdrt', amount: 3.6, currency: 'GBP' }]);
  const none = build({}, 'verified', 'USD');
  none.managedAccounts(ACCOUNT);
  await assert.rejects(() => none.broker.quoteCosts!(order), /no commission/);
});

test('Approved offline paper plan: an unreadable send is unconfirmed, a refused send is not sent', async () => {
  const t = build({ placeFails: new Error('socket closed') });
  t.managedAccounts(ACCOUNT);
  await assert.rejects(() => t.broker.open(order, 'r'), /request unconfirmed/);
  const refused = build({ placeFails: new NotSentError('refused') });
  refused.managedAccounts(ACCOUNT);
  await assert.rejects(() => refused.broker.open(order, 'r'), NotSentError);
});

test('Approved offline paper plan: a session only trusts a paper account id, and only the one account it expects', () => {
  for (const live of ['U1234567', 'DF1234567', 'du1234567', 'DU12', '', ' DU1234567']) assert.throws(() => createPaperSession(live), /not a paper account/, live);
  const session = createPaperSession(ACCOUNT);
  assert.equal(session.isConfirmed(), false);
  session.onManagedAccounts(` ${ACCOUNT} `);
  assert.equal(session.isConfirmed(), true);
  session.onManagedAccounts(`${ACCOUNT},${ACCOUNT}`);
  assert.equal(session.isConfirmed(), false);
});
