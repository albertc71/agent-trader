import { projectRecordedLots } from './execution-reconciliation.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openJournal } from '../../../orders/journal.ts';
import { withSendCheck } from '../../budget.ts';
import { NotSentError } from '../../errors.ts';
import type { BrokerAdapter, OpenOrder } from '../../adapter.ts';
import { createGatewayStandIn } from './gateway-stand-in.ts';
import { createOrderFlowMonitor, watchOrderFlow } from './order-flow.ts';
import { createPaperIbkrBroker, MAX_UNITS_PER_ORDER, roundToTick } from './paper-broker.ts';
import { createPaperSession } from './paper-session.ts';
import type { IbOrder, IbExecution, IbGateway, IbOrderStatus } from './gateway.ts';
import { asLotLedger, openRecordedJournal } from './recorded-stores.ts';
import { bindOwnOrders, reconcileOwn } from './own-orders.ts';
import type { LotLedger } from './own-orders.ts';
import { ibkrKey } from './venue.ts';

const ACCOUNT = 'DU1234567';
const AAPL = { conId: 265598, symbol: 'AAPL', currency: 'USD', exchange: 'SMART' };
const VOD = { conId: 4082345, symbol: 'VOD', currency: 'GBP', exchange: 'LSE' };
const order: OpenOrder = { symbol: 'AAPL', instrument: ibkrKey(265598), units: 4, limitRate: 238.5, stopLossRate: 233.7349, takeProfitRate: 248.0401 };

const exec = (patch: Partial<IbExecution>): IbExecution => ({ execId: '0000e0d5.65a12345.01.01', orderId: 100, permId: 7100, clientId: 3, conId: 265598, account: ACCOUNT, side: 'BOT', shares: 4, price: 238.5, at: '2026-12-09T15:00:01Z', commission: 1.4, commissionCurrency: 'USD', ...patch });
// A status carries the identity Gateway reports with it; orders 100 and 103 are the buys, any other is a sell.
const status = (patch: Partial<IbOrderStatus>): IbOrderStatus => ({ orderId: 100, permId: 7100, status: 'Filled', filled: 4, remaining: 0, avgFillPrice: 238.5, clientId: 3, conId: 265598, account: ACCOUNT, action: [100, 103].includes(patch.orderId ?? 100) ? 'BUY' : 'SELL', ...patch });

// A completed order is known by permanent id alone: the pinned decoder reads no order or client id for it.
const completedRow = (patch: Partial<IbOrderStatus>): IbOrderStatus => { const { clientId: _client, ...rest } = status(patch); return { ...rest, orderId: 0, completed: true }; };

// Request pacing runs on this clock, so no wait depends on real timers.
const pacedClock = () => { let paced = 0; return { now: () => paced, sleep: async (ms: number) => { paced += ms; } }; };

function build(script: Parameters<typeof createGatewayStandIn>[0] = {}, protection: 'verified' | 'unverified' = 'verified', baseCurrency = 'USD', path = ':memory:', wrap: (ledger: LotLedger) => LotLedger = ledger => ledger) {
  const standIn = createGatewayStandIn({ contracts: [AAPL, VOD], ...script });
  const session = createPaperSession(ACCOUNT);
  standIn.gateway.onManagedAccounts(accounts => session.onManagedAccounts(accounts));
  standIn.gateway.onDisconnect(() => session.onDisconnect());
  const lots = openRecordedJournal(path);
  const ledger = asLotLedger(lots);
  const broker = createPaperIbkrBroker({ gateway: standIn.gateway, session, ledger: wrap(ledger), clientId: 3, baseCurrency, protection, clock: pacedClock() });
  // What an engine reconcile does: bind the orders Gateway has named, then trust what it reports of them.
  const reconcile = () => { bindOwnOrders(ledger, standIn.state.statuses, standIn.state.executions); return reconcileOwn(ACCOUNT, standIn.state.executions, ledger); };
  return { ...standIn, session, ledger, lots, broker, reconcile };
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
      () => b.close(100, order.instrument, 'r'), () => b.lookupClose(101), () => b.cancel(100, 'r'), () => b.quoteCosts!(order), () => b.closedPositions('2026-12-01'),
    ];
    for (const call of calls) await assert.rejects(call, NotSentError, name);
    assert.deepEqual(t.calls, [], name);
  }
  const t = build();
  t.managedAccounts(ACCOUNT); t.disconnect();
  await assert.rejects(() => t.broker.portfolio(), NotSentError);
  t.managedAccounts(ACCOUNT);
  await t.broker.open(order, 'r');
  t.state.statuses.push(status({ status: 'Submitted', filled: 0, remaining: 4 }));
  assert.deepEqual(await t.broker.lookupOpen({ orderId: 100, instrument: order.instrument }), { state: 'pending', waitingForMarket: false });
});

test('Approved offline paper plan: a request ends when the connection changes between its steps and sends nothing', async () => {
  for (const [name, call] of [
    ['quoteCosts', 'whatIf'], ['portfolio', 'accountSummary'], ['eligibility', 'contractBySymbol'], ['lookupOpen', 'openOrderStatuses'], ['close', 'openOrderStatuses'], ['open', 'priceIncrements'],
  ] as const) {
    let t: ReturnType<typeof build>;
    t = build({ whatIf: { commission: 1, commissionCurrency: 'USD' }, summary: [{ tag: 'TotalCashValue', value: '1000', currency: 'USD' }], afterCall: done => { if (done === call) t.disconnect(); } });
    t.managedAccounts(ACCOUNT);
    const placedBefore = t.placed.length;
    const run: Record<string, () => Promise<unknown>> = {
      quoteCosts: () => t.broker.quoteCosts!(order), portfolio: () => t.broker.portfolio(), eligibility: () => t.broker.eligibility(['AAPL']),
      lookupOpen: async () => { await t.broker.lookupOpen({ orderId: 100, instrument: order.instrument }); }, close: () => t.broker.close(100, order.instrument, 'c'), open: () => t.broker.open(order, 'r'),
    };
    if (name === 'lookupOpen' || name === 'close') { t.ledger.addIntents([{ clientId: 3, orderId: 100, role: 'open', lotId: 'lot-100', account: ACCOUNT, contractId: 265598, side: 'BOT', units: 4 }]); }
    await assert.rejects(run[name], error => error instanceof NotSentError && /changed|not confirmed/.test(error.message), name);
    assert.equal(t.placed.length, placedBefore, name);
  }
});

test('Approved offline paper plan: an unverified IOC protection sends no order and a real gateway cannot be given verified', async () => {
  const t = build({}, 'unverified');
  t.managedAccounts(ACCOUNT);
  await assert.rejects(() => t.broker.open(order, 'r'), /not verified/);
  await assert.rejects(() => t.broker.close(100, order.instrument, 'c'), /not verified/);
  await assert.rejects(() => t.broker.cancel(100, 'c'), /not verified/);
  assert.deepEqual(t.placed, []);
  assert.deepEqual(t.cancelled, []);
  const eligible = (await t.broker.eligibility(['AAPL']))[0];
  assert.deepEqual([eligible.canOpen, eligible.canClose], [false, false]);
  assert.deepEqual(t.broker.capabilities.orderTypes, []);
  const real = Object.fromEntries(Object.entries(t.gateway)) as unknown as IbGateway;
  assert.throws(() => createPaperIbkrBroker({ gateway: real, session: createPaperSession(ACCOUNT), ledger: t.ledger, clientId: 3, baseCurrency: 'USD', protection: 'verified' }), /only a stand-in gateway/);
});

test('Approved offline paper plan: a verified buy is one whole-share IOC limit with linked stop and target on tick prices, recorded before it is sent', async () => {
  const t = build();
  t.managedAccounts(ACCOUNT);
  let before = 0;
  const sent = await t.broker.open(order, 'req-1', () => { before += 1; assert.equal(t.placed.length, 0); assert.equal(t.ledger.intents().length, 3); });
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
  assert.deepEqual(t.ledger.intents().map(item => [item.orderId, item.role, item.side, item.lotId]), [[100, 'open', 'BOT', 'lot-100'], [101, 'stop', 'SLD', 'lot-100'], [102, 'target', 'SLD', 'lot-100']]);
  await assert.rejects(() => t.broker.open({ ...order, units: 1.5 }, 'r'), NotSentError);
  await assert.rejects(() => t.broker.open({ ...order, units: MAX_UNITS_PER_ORDER + 1 }, 'r'), NotSentError);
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

test('Approved offline paper plan: Gateway order states map to terminal, partial and unknown buy states for this engine\'s own order only', async () => {
  let t = build();
  const ask = () => t.broker.lookupOpen({ orderId: 100, instrument: order.instrument });
  // Each case starts from a fresh journal, since a trusted execution is never replaced by a different one; the
  // reconcile is what a tick runs before the journal round asks.
  const set = async (statuses: IbOrderStatus[], executions: IbExecution[], completed: IbOrderStatus[] = []) => {
    t = build(); t.managedAccounts(ACCOUNT); await t.broker.open(order, 'r');
    t.state.statuses = statuses; t.state.executions = executions; t.state.completed = completed;
    try { t.reconcile(); } catch { /* a conflicting report stays unreconciled */ }
  };
  const at = '2026-12-09T15:00:01.000Z';
  await set([], []);
  assert.deepEqual(await ask(), { state: 'unknown' });
  await set([status({ status: 'PreSubmitted', filled: 0, remaining: 4, permId: 0 })], []);
  assert.deepEqual(await ask(), { state: 'pending', waitingForMarket: false });
  await set([status({ status: 'Submitted', filled: 2, remaining: 2 })], [exec({ shares: 2 })]);
  assert.deepEqual(await ask(), { state: 'partial' });
  await set([status({ status: 'Cancelled', filled: 2, remaining: 2 })], [exec({ shares: 2 })]);
  assert.deepEqual(await ask(), { state: 'partial-terminal', orderId: 100, positionId: 100, fill: { price: 238.5, units: 2, at, conversionRate: 1, feesUsd: 1.4 } });
  await set([status({ status: 'Cancelled', filled: 0, remaining: 4 })], []);
  assert.deepEqual(await ask(), { state: 'cancelled', executed: false });
  await set([status({ status: 'Inactive', filled: 0, remaining: 4 })], []);
  assert.deepEqual(await ask(), { state: 'rejected', executed: false });
  await set([status({ status: 'Filled' })], [exec({ shares: 3 })]);
  assert.deepEqual(await ask(), { state: 'unknown' });
  // Gateway lists only this account's executions; another account's row in the answer fails the read.
  await set([status({ status: 'Filled' })], [exec({ account: 'DU7654321' })]);
  await assert.rejects(ask, /account mismatch|contradicts the identity/);
  await set([status({ status: 'Filled' })], [exec({ side: 'SLD' })]);
  await assert.rejects(ask, /Invalid recorded execution|contradicts the identity/);
  await set([status({ status: 'Filled', clientId: 9 })], [exec({})]);
  assert.deepEqual(await ask(), { state: 'unknown' });
  // An execution whose commission is not reported yet is not trusted, so the lookup waits instead of answering.
  await set([status({ status: 'Filled' })], [exec({ commission: null, commissionCurrency: null })]);
  await assert.rejects(ask, /not reconciled|lacks trusted baseline/);
  await set([status({ status: 'Filled' })], [exec({ at: '20261209 15:00:01 UTC' })]);
  assert.deepEqual(await ask(), { state: 'filled', orderId: 100, positionId: 100, fill: { price: 238.5, units: 4, at, conversionRate: 1, feesUsd: 1.4 } });
  await set([status({ status: 'Filled' })], [exec({ at: '20261209 15:00:01 US/Eastern' })]);
  assert.deepEqual(await ask(), { state: 'filled', orderId: 100, positionId: 100 });
  // Gateway stops listing a finished order as open; the completed list still answers for it.
  await set([status({ status: 'Submitted', filled: 0, remaining: 4 })], []);
  assert.deepEqual(await t.broker.lookupOpen({ orderId: 100, instrument: ibkrKey(4082345) }), { state: 'unknown' });
  await set([status({ status: 'Submitted', filled: 0, remaining: 4, action: 'SELL' })], []);
  assert.deepEqual(await ask(), { state: 'unknown' });
  // The open row was seen once, so the journal bound its permanent id; the completed row then stands in for it.
  await set([status({})], [exec({})]);
  t.state.statuses = []; t.state.completed = [completedRow({ status: 'Filled' })];
  assert.deepEqual(await ask(), { state: 'filled', orderId: 100, positionId: 100, fill: { price: 238.5, units: 4, at, conversionRate: 1, feesUsd: 1.4 } });
  // An order id nobody here sent is not this engine's, whatever Gateway says of it.
  assert.deepEqual(await t.broker.lookupOpen({ orderId: 555, instrument: order.instrument }), { state: 'unknown' });
  assert.deepEqual(await t.broker.lookupOpen({ orderId: 100, instrument: ibkrKey(4082345) }), { state: 'unknown' });
});

test('Approved offline paper plan: a fill in another currency than dollars carries no fill', async () => {
  const t = build();
  t.managedAccounts(ACCOUNT);
  await t.broker.open({ ...order, symbol: 'VOD', instrument: ibkrKey(4082345), limitRate: 0.72, stopLossRate: 0.7, takeProfitRate: 0.75 }, 'r');
  t.state.statuses = [status({ conId: 4082345 })];
  t.state.executions = [exec({ conId: 4082345 })];
  t.reconcile();
  assert.deepEqual(await t.broker.lookupOpen({ orderId: 100, instrument: ibkrKey(4082345) }), { state: 'filled', orderId: 100, positionId: 100 });
});

// Two journal lots share the AAPL contract: only the lot asked for is sold, once, for exactly what it holds.
test('Approved offline paper plan: a sale takes only the asked lot of a shared contract, waits for its protection to end, and cannot repeat', async () => {
  const t = build();
  t.managedAccounts(ACCOUNT);
  await t.broker.open(order, 'a');
  await t.broker.open({ ...order, units: 2 }, 'b');
  const buyA = exec({});
  const buyB = exec({ orderId: 103, permId: 7103, execId: '0000e0d5.65a12347.01.01', shares: 2 });
  t.state.statuses = [status({}), status({ orderId: 101, permId: 7101, status: 'Submitted', filled: 0, remaining: 4 }), status({ orderId: 102, permId: 7102, status: 'Submitted', filled: 0, remaining: 4 }),
    status({ orderId: 103, permId: 7103, filled: 2, remaining: 0 }), status({ orderId: 104, permId: 7104, status: 'Submitted', filled: 0, remaining: 2 }), status({ orderId: 105, permId: 7105, status: 'Submitted', filled: 0, remaining: 2 })];
  t.state.executions = [buyA, buyB];
  await assert.rejects(() => t.broker.close(100, order.instrument, 'c'), /not reconciled|lacks trusted baseline/);
  t.reconcile();
  await assert.rejects(() => t.broker.close(100, ibkrKey(4082345), 'c'), /owns no such lot/);
  await assert.rejects(() => t.broker.close(999, order.instrument, 'c'), /owns no such lot/);
  assert.deepEqual(t.ledger.bindings().map(item => [item.orderId, item.side, item.lotId]).filter(item => Number(item[0]) < 103), [[100, 'BOT', 'lot-100'], [101, 'SLD', 'lot-100'], [102, 'SLD', 'lot-100']]);
  const sale = await t.broker.close(100, order.instrument, 'c');
  assert.deepEqual(t.cancelled, [102, 101], 'the target is cancelled before the stop');
  const last = t.placed[t.placed.length - 1].orders[0];
  assert.deepEqual([last.action, last.orderType, last.totalQuantity], ['SELL', 'MKT', 4]);
  await assert.rejects(() => t.broker.close(100, order.instrument, 'c2'), /already open/);
  t.state.statuses.push(status({ orderId: sale.orderId, permId: 7200, filled: 4, remaining: 0 }));
  const saleExec = exec({ orderId: sale.orderId, permId: 7200, execId: '0000e0d5.65a12400.01.01', side: 'SLD', shares: 4 });
  t.state.executions = [buyA, buyB, saleExec];
  t.reconcile();
  assert.deepEqual(await t.broker.lookupClose(sale.orderId), { state: 'filled', positionId: 100, remainingUnits: 0, fill: { price: 238.5, units: 4, at: '2026-12-09T15:00:01.000Z', conversionRate: 1, feesUsd: 1.4 } });
  assert.equal(t.ledger.bindings().find(item => item.orderId === sale.orderId)?.side, 'SLD');
  // Orders and executions that are not this engine's sale are not answered as one.
  assert.deepEqual(await t.broker.lookupClose(101), { state: 'unknown' });
  assert.deepEqual(await t.broker.lookupClose(100), { state: 'unknown' });
  assert.deepEqual(await t.broker.lookupClose(777), { state: 'unknown' });
});

test('Approved offline paper plan: a sale is sized from what is left after a protective order filled during the close', async () => {
  let t: ReturnType<typeof build>;
  t = build({ afterCall: call => {
    if (call === 'cancel' && t.cancelled.length === 1) {
      const stop = t.state.statuses.find(item => item.orderId === 101)!;
      Object.assign(stop, { status: 'Filled', filled: 1, remaining: 3 });
      t.state.executions.push(exec({ orderId: 101, permId: 7101, execId: '0000e0d5.65a12500.01.01', side: 'SLD', shares: 1 }));
    }
  } });
  t.managedAccounts(ACCOUNT);
  await t.broker.open(order, 'a');
  t.state.statuses = [status({}), status({ orderId: 101, permId: 7101, status: 'Submitted', filled: 0, remaining: 4 }), status({ orderId: 102, permId: 7102, status: 'Submitted', filled: 0, remaining: 4 })];
  t.state.executions = [exec({})];
  t.reconcile();
  await t.broker.close(100, order.instrument, 'c');
  const last = t.placed[t.placed.length - 1].orders[0];
  assert.deepEqual([last.action, last.totalQuantity], ['SELL', 3]);
});

test('Approved offline paper plan: a sale waits when the protective orders are not confirmed ended, and frees the lot so one retry sells it once', async () => {
  const t = build();
  t.managedAccounts(ACCOUNT);
  await t.broker.open(order, 'a');
  t.state.statuses = [status({}), status({ orderId: 101, permId: 7101, status: 'Submitted', filled: 0, remaining: 4 }), status({ orderId: 102, permId: 7102, status: 'Submitted', filled: 0, remaining: 4 })];
  t.state.executions = [exec({})];
  t.reconcile();
  const stuck = t.state.statuses[1];
  const cancel = t.gateway.cancel;
  t.gateway.cancel = async id => { t.cancelled.push(id); if (id !== 101) stuck.status = 'Submitted'; else t.state.statuses[1].status = 'PendingCancel'; };
  await assert.rejects(() => t.broker.close(100, order.instrument, 'c'), /not confirmed/);
  assert.equal(t.placed.length, 1);
  t.gateway.cancel = cancel;
  await t.broker.close(100, order.instrument, 'c');
  assert.equal(t.placed.length, 2);
  await assert.rejects(() => t.broker.close(100, order.instrument, 'c'), /already open/);
});

test('Approved offline paper plan: a sale reserved before a restart is still reserved after it, and a lot sold out is not sold again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-broker-restart-'));
  try {
    const path = join(dir, 'lots.sqlite');
    const first = build({}, 'verified', 'USD', path);
    first.managedAccounts(ACCOUNT);
    await first.broker.open(order, 'a');
    first.state.statuses = [status({}), status({ orderId: 101, permId: 7101, status: 'Submitted', filled: 0, remaining: 4 }), status({ orderId: 102, permId: 7102, status: 'Submitted', filled: 0, remaining: 4 })];
    first.state.executions = [exec({})];
    first.reconcile();
    await first.broker.close(100, order.instrument, 'c');
    first.lots.close();
    const second = build({ statuses: first.state.statuses, executions: first.state.executions }, 'verified', 'USD', path);
    second.managedAccounts(ACCOUNT);
    assert.equal(second.ledger.intents().length, 4);
    await assert.rejects(() => second.broker.close(100, order.instrument, 'again'), /already open/);
    assert.deepEqual(second.placed, []);
    second.lots.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Approved offline paper plan: cancel touches only an order this engine sent', async () => {
  const t = build();
  t.managedAccounts(ACCOUNT);
  await t.broker.open(order, 'a');
  t.state.statuses = [status({ status: 'Submitted', filled: 0, remaining: 4 }), status({ orderId: 900, permId: 9900, status: 'Submitted', filled: 0, remaining: 4 })];
  await assert.rejects(() => t.broker.cancel(900, 'c'), /not one this engine sent/);
  assert.deepEqual(t.cancelled, []);
  await t.broker.cancel(100, 'c');
  assert.deepEqual(t.cancelled, [100]);
});

test('Approved offline paper plan: portfolio holds the limit value of a working buy and refuses unreadable cash', async () => {
  const t = build({ summary: [{ tag: 'TotalCashValue', value: '10000.50', currency: 'USD' }] });
  t.managedAccounts(ACCOUNT);
  await t.broker.open(order, 'a');
  t.state.statuses = [status({ status: 'Submitted', filled: 0, remaining: 4 })];
  const working = await t.broker.portfolio();
  assert.deepEqual(working.heldOrders, [{ orderId: 100, cents: 95_400 }]);
  assert.equal(working.cashCents, 1_000_050 - 95_400);
  t.state.statuses = [status({ status: 'Cancelled', filled: 0, remaining: 4 })];
  assert.deepEqual((await t.broker.portfolio()).heldOrders, []);
  for (const value of ['abc', '-5', '']) {
    const bad = build({ summary: [{ tag: 'TotalCashValue', value, currency: 'USD' }] });
    bad.managedAccounts(ACCOUNT);
    await assert.rejects(() => bad.broker.portfolio(), /cash is not readable/, value);
  }
  const euro = build({ summary: [{ tag: 'TotalCashValue', value: '100', currency: 'EUR' }] });
  euro.managedAccounts(ACCOUNT);
  await assert.rejects(() => euro.broker.portfolio(), /cash is not readable/);
});

test('Approved offline paper plan: a sold-out lot is reported as a closed position with its dollar result', async () => {
  const t = build();
  t.managedAccounts(ACCOUNT);
  await t.broker.open(order, 'a');
  t.state.statuses = [status({}), status({ orderId: 101, permId: 7101, status: 'Filled', filled: 4, remaining: 0 }), status({ orderId: 102, permId: 7102, status: 'Cancelled', filled: 0, remaining: 4 })];
  const stopExec = exec({ orderId: 101, permId: 7101, execId: '0000e0d5.65a12500.01.01', side: 'SLD', price: 233.74, at: '2026-12-10T15:30:00Z' });
  t.state.executions = [exec({}), stopExec];
  t.reconcile();
  const closed = await t.broker.closedPositions('2026-12-10');
  assert.equal(closed.length, 1);
  assert.deepEqual([closed[0].positionId, closed[0].units, closed[0].closeRate, closed[0].closedAt, closed[0].exit], [100, 4, 233.74, '2026-12-10T15:30:00.000Z', 'stop-loss']);
  assert.ok(Math.abs(closed[0].netProfitUsd - ((233.74 - 238.5) * 4 - 2.8)) < 1e-9);
  assert.deepEqual(await t.broker.closedPositions('2026-12-11'), []);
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
  const token = session.begin();
  session.onDisconnect();
  assert.throws(() => session.assertCurrent(token), NotSentError);
  session.onManagedAccounts(ACCOUNT);
  assert.throws(() => session.assertCurrent(token), NotSentError);
  session.onManagedAccounts(`${ACCOUNT},${ACCOUNT}`);
  assert.equal(session.isConfirmed(), false);
});

test('Approved offline paper plan: a sale refused before it left frees the lot, while one that may have left keeps it reserved', async () => {
  const t = build();
  t.managedAccounts(ACCOUNT);
  await t.broker.open(order, 'a');
  t.state.statuses = [status({}), status({ orderId: 101, permId: 7101, status: 'Submitted', filled: 0, remaining: 4 }), status({ orderId: 102, permId: 7102, status: 'Submitted', filled: 0, remaining: 4 })];
  t.state.executions = [exec({})];
  t.reconcile();
  const place = t.gateway.place;
  t.gateway.place = async () => { throw new NotSentError('refused'); };
  await assert.rejects(() => t.broker.close(100, order.instrument, 'c'), NotSentError);
  t.gateway.place = async () => { throw new Error('socket closed'); };
  await assert.rejects(() => t.broker.close(100, order.instrument, 'c'), /request unconfirmed/);
  await assert.rejects(() => t.broker.close(100, order.instrument, 'c'), /already open/);
  t.gateway.place = place;
});

test('Approved offline paper plan: an own execution that is not trusted yet blocks the account read even before its order has a permanent id', async () => {
  const t = build({ summary: [{ tag: 'TotalCashValue', value: '1000', currency: 'USD' }] });
  t.managedAccounts(ACCOUNT);
  await t.broker.open(order, 'a');
  t.state.statuses = [];
  t.state.executions = [exec({})];
  await assert.rejects(() => t.broker.portfolio(), /not reconciled/);
  // Without a permanent id the pair is unbound, so reconciling trusts nothing and the block stays.
  assert.equal(t.reconcile(), 0);
  await assert.rejects(() => t.broker.portfolio(), /not reconciled/);
  t.state.statuses = [status({})];
  assert.equal(t.reconcile(), 1);
  assert.equal((await t.broker.portfolio()).positions.length, 1);
});

// A lot of 4 shares bought as order 100 with stop 101 and target 102 still working, trusted by the journal.
async function heldLot(script: Parameters<typeof createGatewayStandIn>[0] = {}) {
  const t = build(script);
  t.managedAccounts(ACCOUNT);
  await t.broker.open(order, 'a');
  t.state.statuses = [status({}), status({ orderId: 101, permId: 7101, status: 'Submitted', filled: 0, remaining: 4 }), status({ orderId: 102, permId: 7102, status: 'Submitted', filled: 0, remaining: 4 })];
  t.state.executions = [exec({})];
  t.reconcile();
  return t;
}

test('Approved offline paper plan: a status is this engine\'s order only when client, contract, account, side and any bound permanent id all agree', async () => {
  const t = await heldLot();
  const ask = () => t.broker.lookupOpen({ orderId: 100, instrument: order.instrument });
  assert.equal((await ask()).state, 'filled');
  for (const [name, patch] of [
    ['no client', { clientId: undefined }], ['other client', { clientId: 9 }], ['no contract', { conId: undefined }], ['other contract', { conId: 1 }],
    ['no account', { account: undefined }], ['other account', { account: 'DU7654321' }], ['no side', { action: undefined }], ['wrong side', { action: 'SELL' as const }], ['other permanent id', { permId: 7999 }],
  ] as const) {
    t.state.statuses[0] = status(patch as Partial<IbOrderStatus>);
    assert.deepEqual(await ask(), { state: 'unknown' }, name);
    await assert.rejects(() => t.broker.cancel(100, 'x'), NotSentError, name);
  }
  // Another client reusing the same order number, with its own permanent id, is a harmless sibling.
  t.state.statuses[0] = status({ clientId: 9, permId: 7300, status: 'Cancelled', filled: 0 });
  t.state.statuses.push(status({}));
  assert.equal((await ask()).state, 'filled');
  // The same permanent id under another client is an identity conflict, not a sibling: the order is unknown.
  t.state.statuses[0] = status({ clientId: 9, status: 'Cancelled', filled: 0 });
  assert.deepEqual(await ask(), { state: 'unknown' });
  await assert.rejects(() => t.broker.cancel(100, 'x'), NotSentError);
  // One order number of ours reported with two permanent ids is a conflict as well.
  t.state.statuses = [status({}), status({ permId: 7555 })];
  assert.deepEqual(await ask(), { state: 'unknown' });
  // A fill above the units the intent was saved for is a conflict.
  t.state.statuses = [status({ filled: 5, remaining: -1 })];
  assert.deepEqual(await ask(), { state: 'unknown' });
  // An open order of another client with our number and its own permanent id does not hide our completed one.
  t.state.statuses = [status({ clientId: 9, permId: 7300, status: 'Submitted', filled: 0, remaining: 4 })];
  t.state.completed = [completedRow({})];
  assert.equal((await ask()).state, 'filled');
});

test('Approved offline paper plan: a buy refused before it left keeps no intent, so it holds no cash and blocks nothing', async () => {
  const t = build({ summary: [{ tag: 'TotalCashValue', value: '1000', currency: 'USD' }] });
  t.managedAccounts(ACCOUNT);
  t.gateway.place = async () => { throw new NotSentError('refused'); };
  await assert.rejects(() => t.broker.open(order, 'a'), NotSentError);
  assert.deepEqual(t.ledger.intents(), []);
  await assert.rejects(() => t.broker.open(order, 'b', () => { throw new NotSentError('guard'); }), /guard/);
  assert.deepEqual(t.ledger.intents(), []);
  assert.deepEqual((await t.broker.portfolio()).heldOrders, []);
});

test('Approved offline paper plan: two closes at once send one sale, and the loser leaves the winner\'s reservation alone', async () => {
  const t = await heldLot();
  const results = await Promise.allSettled([t.broker.close(100, order.instrument, 'c1'), t.broker.close(100, order.instrument, 'c2')]);
  assert.deepEqual(results.map(item => item.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(t.placed.length, 2);
  assert.equal(t.placed.filter(item => item.orders[0].action === 'SELL').length, 1);
  assert.equal(t.ledger.intents().filter(item => item.role === 'sale').length, 1);
  await assert.rejects(() => t.broker.close(100, order.instrument, 'c3'), /already open/);
});

test('Approved offline paper plan: a sale is not written for a lot whose reservation this close does not hold', async () => {
  const t = await heldLot();
  assert.throws(() => t.ledger.markSale('lot-100', { clientId: 3, orderId: 500, role: 'sale', lotId: 'lot-100', account: ACCOUNT, contractId: 265598, side: 'SLD', units: 4 }), /reservation is not held/);
  assert.equal(t.ledger.intents().some(item => item.orderId === 500), false);
  t.ledger.reserveSale('lot-100');
  assert.throws(() => t.ledger.reserveSale('lot-100'), /already open/);
});

test('Approved offline paper plan: a protective order that reports a fill the executions do not show yet stops the sale and frees the lot', async () => {
  let t: ReturnType<typeof build>;
  t = build({ afterCall: call => {
    if (call === 'cancel' && t.cancelled.length === 1) Object.assign(t.state.statuses.find(item => item.orderId === 101)!, { status: 'Filled', filled: 2, remaining: 2 });
  } });
  t.managedAccounts(ACCOUNT);
  await t.broker.open(order, 'a');
  t.state.statuses = [status({}), status({ orderId: 101, permId: 7101, status: 'Submitted', filled: 0, remaining: 4 }), status({ orderId: 102, permId: 7102, status: 'Submitted', filled: 0, remaining: 4 })];
  t.state.executions = [exec({})];
  t.reconcile();
  await assert.rejects(() => t.broker.close(100, order.instrument, 'c'), /not in the trusted executions/);
  assert.equal(t.placed.length, 1);
  // The execution arrives and is reconciled; the same close now sizes the sale from what is left.
  t.state.executions.push(exec({ orderId: 101, permId: 7101, execId: '0000e0d5.65a12500.01.01', side: 'SLD', shares: 2 }));
  t.reconcile();
  await t.broker.close(100, order.instrument, 'c');
  assert.equal(t.placed.at(-1)!.orders[0].totalQuantity, 2);
});

test('Approved offline paper plan: a filled buy is reported closed only when the reconciled lot has nothing left, whether a stop or a sale took it', async () => {
  const t = await heldLot();
  const ask = () => t.broker.lookupOpen({ orderId: 100, instrument: order.instrument });
  Object.assign(t.state.statuses[1], { status: 'Filled', filled: 1, remaining: 3 });
  t.state.executions.push(exec({ orderId: 101, permId: 7101, execId: '0000e0d5.65a12500.01.01', side: 'SLD', shares: 1 }));
  t.reconcile();
  assert.equal((await ask()).state, 'filled');
  t.state.executions.push(exec({ orderId: 101, permId: 7101, execId: '0000e0d5.65a12501.01.01', side: 'SLD', shares: 3 }));
  Object.assign(t.state.statuses[1], { filled: 4, remaining: 0 });
  t.reconcile();
  assert.equal((await ask()).state, 'filled-closed');
});

test('Approved offline paper plan: an execution id reported again with different content is refused, whether first or later in the answer', async () => {
  const t = await heldLot();
  const again = exec({ shares: 3 });
  const foreign = exec({ orderId: 55, permId: 55, clientId: 8, shares: 3 });
  for (const rows of [[exec({}), again], [foreign, exec({})], [exec({}), foreign]]) {
    t.state.executions = rows;
    assert.throws(() => t.reconcile(), /different content|changed/);
  }
  t.state.executions = [exec({}), exec({})];
  assert.equal(t.reconcile(), 0);
});

test('Approved offline paper plan: a sale cancels nothing until the buy has ended and every protective order is corroborated as ours', async () => {
  const rows = (patch: (list: IbOrderStatus[]) => IbOrderStatus[]) => patch([status({}), status({ orderId: 101, permId: 7101, status: 'Submitted', filled: 0, remaining: 4 }), status({ orderId: 102, permId: 7102, status: 'Submitted', filled: 0, remaining: 4 })]);
  for (const [name, patch, message] of [
    ['buy still working', (list: IbOrderStatus[]) => [{ ...list[0], status: 'Submitted' as const, filled: 0, remaining: 4 }, list[1], list[2]], /not confirmed that the buy ended/],
    ['buy not listed', (list: IbOrderStatus[]) => [list[1], list[2]], /not confirmed that the buy ended/],
    ['stop listed under another client', (list: IbOrderStatus[]) => [list[0], { ...list[1], clientId: 9 }, list[2]], /not corroborated|disagree about/],
    ['target on another contract', (list: IbOrderStatus[]) => [list[0], list[1], { ...list[2], conId: 1 }], /not corroborated|disagree about/],
  ] as const) {
    const t = await heldLot();
    t.state.statuses = rows(patch);
    await assert.rejects(() => t.broker.close(100, order.instrument, 'c'), message, name);
    assert.deepEqual(t.cancelled, [], name);
    assert.equal(t.placed.length, 1, name);
  }
});

test('Approved offline paper plan: a sale refuses a lot whose saved protection is incomplete, and a same-numbered order of another client is never cancelled', async () => {
  const t = build();
  t.managedAccounts(ACCOUNT);
  t.ledger.addIntents([{ clientId: 3, orderId: 100, role: 'open', lotId: 'lot-100', account: ACCOUNT, contractId: 265598, side: 'BOT', units: 4 }]);
  t.state.statuses = [status({})];
  t.state.executions = [exec({})];
  t.reconcile();
  await assert.rejects(() => t.broker.close(100, order.instrument, 'c'), /not both saved/);
  assert.deepEqual(t.cancelled, []);
  const held = await heldLot();
  const sibling = status({ orderId: 101, permId: 7999, clientId: 9, status: 'Submitted', filled: 0, remaining: 4 });
  held.state.statuses = [sibling, ...held.state.statuses.map(item => item.orderId === 100 ? item : { ...item, status: 'Submitted' as const })];
  await held.broker.close(100, order.instrument, 'c');
  assert.equal(sibling.status, 'Submitted');
  assert.deepEqual(held.state.statuses.filter(item => item.clientId === 3 && [101, 102].includes(item.orderId)).map(item => item.status), ['Cancelled', 'Cancelled']);
});

test('Approved offline paper plan: an open row of another client under this engine\'s permanent id is a conflict and hides nothing: the order is unknown, whichever source it came from', async () => {
  const t = await heldLot();
  t.state.statuses = [status({ clientId: 9, status: 'Submitted', filled: 0, remaining: 4 })];
  t.state.completed = [completedRow({})];
  assert.deepEqual(await t.broker.lookupOpen({ orderId: 100, instrument: order.instrument }), { state: 'unknown' });
});

test('Approved offline paper plan: one execution id reported with different content is refused as a whole, and an exact repeat counts once', async () => {
  const t = await heldLot();
  t.state.executions = [exec({}), exec({})];
  assert.equal(t.reconcile(), 0);
  assert.equal((await t.broker.lookupOpen({ orderId: 100, instrument: order.instrument })).state, 'filled');
  for (const patch of [{ price: 239 }, { at: '2026-12-09T15:00:02Z' }, { commission: 9 }, { shares: 3 }]) {
    t.state.executions = [exec({}), exec(patch)];
    assert.throws(() => t.reconcile(), /different content/);
    await assert.rejects(() => t.broker.lookupOpen({ orderId: 100, instrument: order.instrument }), /different content/);
  }
});

const CASH = { summary: [{ tag: 'TotalCashValue', value: '10000', currency: 'USD' }] };

// The order-flow monitor repeats the caller's check after saving the count, still before the Gateway write.
function watched(t: ReturnType<typeof build>) {
  const clock = pacedClock();
  const gateway = watchOrderFlow(t.gateway, createOrderFlowMonitor({ now: clock.now }));
  const broker = createPaperIbkrBroker({ gateway, session: t.session, ledger: t.ledger, clientId: 3, baseCurrency: 'USD', protection: 'verified', clock });
  return { broker, gateway };
}

// VISION.md: only a definitely unsent write leaves its subject free; a lost reply must never allow a resend.
for (const kind of ['buy', 'cancel'] as const) test(`bounded check: IBKR ${kind} preparation cannot lock the journal, but a lost reply does`, async ctx => {
  const preparation = kind === 'buy' ? ['contract', 'priceIncrements', 'nextOrderId', 'addIntents'] as const
    : ['intents', 'openOrderStatuses', 'completedOrders', 'bindings'] as const;
  for (const fault of [...preparation, 'paced check', 'caller check', 'recheck', 'refusal', 'lost reply'] as const) {
    const t = build();
    const journal = openJournal(':memory:', undefined, { owner: 'ibkr-recorded' });
    try {
      t.managedAccounts(ACCOUNT);
      if (kind === 'cancel') {
        await t.broker.open(order, 'a');
        t.state.statuses = [status({ status: 'Submitted', filled: 0, remaining: 4 })];
      }
      const timeout = () => { throw new Error('Request timed out'); };
      if (fault === 'intents' || fault === 'bindings' || fault === 'addIntents') ctx.mock.method(t.ledger, fault, timeout, { times: 1 });
      const { broker, gateway } = watched(t);
      if (fault === 'contract' || fault === 'priceIncrements' || fault === 'nextOrderId' || fault === 'openOrderStatuses' || fault === 'completedOrders') {
        ctx.mock.method(gateway, fault, async () => timeout(), { times: 1 });
      }
      let attempts = 0;
      const write = async (send: () => Promise<void>) => {
        attempts++;
        if (attempts === 1 && fault === 'refusal') throw new NotSentError('Order changed');
        await send();
        if (fault === 'lost reply') timeout();
      };
      const { place, cancel } = t.gateway;
      t.gateway.place = (...args) => write(() => place(...args));
      t.gateway.cancel = (...args) => write(() => cancel(...args));
      let checks = 0;
      const check = () => {
        checks++;
        if ((checks === 1 && fault === 'caller check') || (checks === 2 && fault === 'recheck')) timeout();
      };
      const submit = () => kind === 'buy'
        ? journal.submitOpen({ open: (o, id, link) => broker.open(o, id, n => { check(); link?.(n); }) }, order)
        : journal.submitCancel({ cancel: (n, id) => broker.cancel(n, id, check) }, { orderId: 100, instrument: order.instrument });
      const first = await withSendCheck(() => {
        if (fault === 'paced check' && t.calls.at(-1) === (kind === 'buy' ? 'nextOrderId' : 'completedOrders')) timeout();
      }, submit);
      const lost = fault === 'lost reply';
      assert.equal(first.state, lost ? 'unknown' : 'refused', fault);
      assert.match(first.detail!, fault === 'refusal' ? /Order changed/ : /Request timed out/, fault);
      assert.equal(attempts, lost || fault === 'refusal' ? 1 : 0, fault);
      assert.equal(t.ledger.intents().length, kind === 'cancel' || lost ? 3 : 0, fault);
      if (lost) {
        if (kind === 'buy') assert.equal(first.orderId, 100);
        await assert.rejects(submit, /unresolved intent/);
        assert.equal(attempts, 1);
      } else {
        assert.equal((await submit()).state, 'accepted', fault);
        assert.equal(kind === 'buy' ? t.placed.length : t.cancelled.length, 1, fault);
      }
    } finally { journal.close(); t.lots.close(); }
  }
});

// VISION.md and the paper engine's sale reservation: a returned cancel is not dispatch of the sale.
test('bounded check: IBKR close refuses pre-sale failures but holds a lost cancel or sale reply', async ctx => {
  const guards = ['target check', 'target recheck', 'stop check', 'stop recheck', 'sale check', 'sale recheck'] as const;
  const faults = ['intents', ...guards, 'target reply', 'stop reply', 'pending cancel', 'openOrderStatuses', 'completedOrders',
    'verify fills', 'size lot', 'markSale', 'sale refusal', 'sale reply'] as const;
  for (const fault of faults) {
    const t = await heldLot();
    const journal = openJournal(':memory:', undefined, { owner: 'ibkr-recorded' });
    try {
      const timeout = () => { throw new Error('Request timed out'); };
      if (fault === 'intents' || fault === 'markSale') ctx.mock.method(t.ledger, fault, timeout, { times: 1 });
      const { cancel, place, executions } = t.gateway;
      let reads = 0;
      t.gateway.executions = async () => {
        if (t.cancelled.length === 2) {
          reads++;
          if ((reads === 1 && fault === 'verify fills') || (reads === 2 && fault === 'size lot')) timeout();
        }
        return executions();
      };
      t.gateway.cancel = async (...args) => {
        await cancel(...args);
        if (args[0] === 102 && fault === 'target reply') timeout();
        if (args[0] !== 101) return;
        if (fault === 'stop reply') timeout();
        if (fault === 'pending cancel') t.state.statuses[1].status = 'PendingCancel';
        if (fault === 'openOrderStatuses' || fault === 'completedOrders') ctx.mock.method(gateway, fault, async () => timeout(), { times: 1 });
      };
      let attempts = 0;
      t.gateway.place = async (...args) => {
        attempts++;
        if (attempts === 1 && fault === 'sale refusal') throw new NotSentError('Lot changed');
        await place(...args);
        if (fault === 'sale reply') timeout();
      };
      const { broker, gateway } = watched(t);
      let checks = 0;
      const submit = () => journal.submitClose({ close: (n, key, id, link) => broker.close(n, key, id, saleId => {
        if (fault === guards[checks++]) timeout();
        link?.(saleId);
      }) }, 100, order.instrument);
      const first = await submit();
      const lost = fault.endsWith('reply');
      assert.equal(first.state, lost ? 'unknown' : 'refused', fault);
      assert.equal(attempts, fault === 'sale reply' || fault === 'sale refusal' ? 1 : 0, fault);
      const missing = fault === 'intents' || fault === 'target check' || fault === 'target recheck' ? []
        : fault === 'target reply' || fault === 'stop check' || fault === 'stop recheck' ? ['target'] : ['stop', 'target'];
      assert.deepEqual(broker.unprotected().flatMap(item => item.missing), missing, fault);
      assert.equal(t.ledger.intents().some(item => item.role === 'sale'), fault === 'sale reply', fault);
      if (lost) {
        assert.equal(first.orderId, fault === 'sale reply' ? 103 : null, fault);
        await assert.rejects(submit, /unresolved intent/, fault);
        if (fault === 'sale reply') await assert.rejects(() => broker.close(100, order.instrument, 'again'), /already open/);
      } else {
        if (fault === 'pending cancel') t.state.statuses[1].status = 'Cancelled';
        assert.equal((await submit()).state, 'accepted', fault);
        assert.equal(t.placed.length, 2, `${fault}: one bracket, one sale`);
      }
    } finally { journal.close(); t.lots.close(); }
  }
});

// VISION.md forbids resending an unknown order: the old rates do not rule out a delayed edit.
test('bounded check: only a definitely unsent stop or target edit leaves the journal free for a fresh edit', async ctx => {
  const edits = [{ stopLossRate: 235.1 }, { takeProfitRate: 249.5 }, { stopLossRate: 235.1, takeProfitRate: 249.5 }];
  const faults = ['openOrderStatuses', 'completedOrders', 'executions', 'contract', 'priceIncrements', 'intents', 'send check', 'refusal', 'lost reply'] as const;
  for (const edit of edits) for (const fault of faults) {
    const name = `${JSON.stringify(edit)}: ${fault}`;
    const t = await heldLot(CASH);
    const [, stop, target] = t.placed[0].orders;
    t.state.statuses[1].auxPrice = stop.auxPrice;
    t.state.statuses[2].lmtPrice = target.lmtPrice;
    const journal = openJournal(':memory:', undefined, { owner: 'ibkr-recorded' });
    try {
      const timeout = () => { throw new Error('Request timed out'); };
      const place = t.gateway.place;
      let attempts = 0;
      t.gateway.place = async (...args) => {
        attempts += 1;
        if (attempts === 1 && fault === 'lost reply') timeout();
        if (attempts === 1 && fault === 'refusal') throw new NotSentError('Protective order changed');
        await place(...args);
      };
      if (fault === 'intents') ctx.mock.method(t.ledger, fault, timeout, { times: 1 });
      else if (fault !== 'send check' && fault !== 'refusal' && fault !== 'lost reply') {
        ctx.mock.method(t.gateway, fault, async () => timeout(), { times: 1 });
      }
      const submit = () => journal.submitEdit(t.broker, 100, edit);
      const first = await withSendCheck(() => {
        if (fault === 'send check' && t.calls.at(-1) === 'priceIncrements') timeout();
      }, submit);
      assert.equal(first.state, fault === 'lost reply' ? 'unknown' : 'refused', name);
      assert.equal(first.detail, fault === 'refusal' ? 'Protective order changed' : 'Request timed out', name);
      assert.equal(attempts, fault === 'lost reply' || fault === 'refusal' ? 1 : 0, name);
      await journal.reconcile(t.broker);
      if (fault === 'lost reply') {
        assert.equal(journal.get(first.id)?.state, 'unknown', name);
        await assert.rejects(submit, /unresolved intent/, name);
        assert.equal(attempts, 1, name);
      } else {
        const next = await submit();
        assert.equal(next.state, 'accepted', name);
        await journal.reconcile(t.broker);
        assert.equal(journal.get(next.id)?.state, 'done', name);
        assert.equal(t.placed.length, 2, `${name}: one opening bracket and one edit`);
      }
    } finally {
      journal.close();
      t.lots.close();
    }
  }
});

// lookup, settlement and history are one durable result.
test('Approved offline paper plan: a buy that left Gateway\'s execution window and a split exit are still one lot with its fills and dollar result', async () => {
  const t = await heldLot(CASH);
  // The buy's execution ages out of Gateway's answer; the trusted copy keeps the lot and its fill.
  t.state.executions = [];
  assert.deepEqual((await t.broker.portfolio()).positions.map(item => item.units), [4]);
  const open = await t.broker.lookupOpen({ orderId: 100, instrument: order.instrument });
  assert.deepEqual(open, { state: 'filled', orderId: 100, positionId: 100, fill: { price: 238.5, units: 4, at: '2026-12-09T15:00:01.000Z', conversionRate: 1, feesUsd: 1.4 } });
  // The target sells 1 and the stop sells 3, each reported on its own execution.
  t.state.statuses = [status({}), status({ orderId: 101, permId: 7101, status: 'Filled', filled: 3, remaining: 1 }), status({ orderId: 102, permId: 7102, status: 'Filled', filled: 1, remaining: 3 })];
  t.state.executions = [exec({}), exec({ orderId: 101, permId: 7101, execId: '0000e0d5.65a12501.01.01', side: 'SLD', shares: 3, price: 233.74, at: '2026-12-10T15:30:00Z' }), exec({ orderId: 102, permId: 7102, execId: '0000e0d5.65a12502.01.01', side: 'SLD', shares: 1, price: 248, at: '2026-12-10T15:31:00Z' })];
  t.reconcile();
  t.state.executions = [];
  const closed = await t.broker.closedPositions('2026-12-10');
  assert.equal(closed.length, 1, 'valued from the trusted executions although Gateway lists none now');
  assert.equal(closed[0].units, 4);
  assert.ok(Math.abs(closed[0].closeRate - (3 * 233.74 + 248) / 4) < 1e-9);
  assert.ok(Math.abs(closed[0].netProfitUsd - ((3 * 233.74 + 248) - 4 * 238.5 - 1.4 * 3)) < 1e-9);
  assert.deepEqual((await t.broker.portfolio()).positions, []);
});

// one comparison for the append and the read, price, time and commission included.
test('Approved offline paper plan: a trusted execution read again with another price, time or commission is refused on every read path, a pending fee is not, and an unknown side is not a sale', async () => {
  for (const patch of [{ price: 239 }, { at: '2026-12-09T15:00:02Z' }, { commission: 9 }, { commissionCurrency: 'EUR' }]) {
    const t = await heldLot(CASH);
    t.state.executions = [exec(patch)];
    await assert.rejects(() => t.broker.portfolio(), /economics differ|different content/, JSON.stringify(patch));
    await assert.rejects(() => t.broker.lookupOpen({ orderId: 100, instrument: order.instrument }), /economics differ|different content/, JSON.stringify(patch));
    assert.throws(() => t.reconcile(), /economics differ|different content/, JSON.stringify(patch));
  }
  const t = await heldLot(CASH);
  t.state.executions = [exec({ commission: null, commissionCurrency: null })];
  assert.equal((await t.broker.lookupOpen({ orderId: 100, instrument: order.instrument })).state, 'filled', 'the fee is pending again after a reconnect; nothing was corrected');
  assert.equal(t.reconcile(), 0);
  t.state.executions = [exec({ price: Number.NaN })];
  await assert.rejects(() => t.broker.portfolio(), /Invalid recorded execution/);
  t.state.executions = [exec({ side: 'SHORT' as unknown as 'BOT' })];
  await assert.rejects(() => t.broker.portfolio(), /Invalid recorded execution|contradicts the identity/);
});

// known quantities are checked before the first cancel.
test('Approved offline paper plan: a protective fill Gateway reports but has not listed stops the close before anything is cancelled', async () => {
  const t = await heldLot(CASH);
  t.state.statuses = [status({}), status({ orderId: 101, permId: 7101, status: 'Submitted', filled: 1, remaining: 3 }), status({ orderId: 102, permId: 7102, status: 'Submitted', filled: 0, remaining: 4 })];
  await assert.rejects(() => t.broker.close(100, order.instrument, 'c'), /not in the trusted executions/);
  assert.deepEqual(t.cancelled, []);
  assert.deepEqual(t.ledger.intents().filter(item => item.role === 'sale'), []);
});

test('Approved offline paper plan: a cancel names the client it is for, so the stand-in cancels that client\'s order and never a same-number sibling', async () => {
  const standIn = createGatewayStandIn({ statuses: [status({ orderId: 101, clientId: 5, status: 'Submitted', filled: 0 }), status({ orderId: 101, clientId: 3, permId: 7300, status: 'Submitted', filled: 0 })] });
  await standIn.gateway.cancel(101, 5);
  assert.deepEqual(standIn.state.statuses.map(item => [item.clientId, item.status]), [[5, 'Cancelled'], [3, 'Submitted']]);
});

// a request whose connection ended starts no further Gateway call and writes no binding.
test('Approved offline paper plan: a request whose connection ended during a read uses none of its answers and binds nothing', async () => {
  let armed = false, fired = false;
  const t = build({ afterCall: call => { if (armed && !fired && call === 'openOrderStatuses') { fired = true; t.disconnect(); t.managedAccounts(ACCOUNT); } } });
  t.managedAccounts(ACCOUNT);
  await t.broker.open(order, 'a');
  t.state.statuses = [status({}), status({ orderId: 101, permId: 7101, status: 'Submitted', filled: 0, remaining: 4 }), status({ orderId: 102, permId: 7102, status: 'Submitted', filled: 0, remaining: 4 })];
  t.state.executions = [exec({})];
  const before = t.calls.length;
  armed = true;
  await assert.rejects(() => t.broker.lookupOpen({ orderId: 100, instrument: order.instrument }), /connection changed|changed during/);
  assert.ok(!t.calls.slice(before).includes('completedOrders'), 'no later read of that request was used');
  assert.deepEqual(t.ledger.bindings(), [], 'nothing was bound from the old connection');
});

// a permanent id another order also claims is ambiguous before the first binding, and executions above the saved size never enter the ledger.
test('Approved offline paper plan: a permanent id claimed by two orders is bound to neither, and executions above the saved units are refused before the ledger keeps them', async () => {
  const t = build();
  t.managedAccounts(ACCOUNT);
  await t.broker.open(order, 'a');
  t.state.statuses = [status({}), status({ orderId: 55, clientId: 9, permId: 7100, status: 'Submitted', filled: 0, remaining: 3 })];
  assert.throws(() => t.reconcile(), /disagree about/);
  assert.deepEqual(t.ledger.bindings(), [], 'two pairs under one permanent id bind nothing');
  const u = await heldLot(CASH);
  u.state.executions = [exec({}), exec({ execId: '0000e0d5.65a12345.02.01', shares: 1 })];
  assert.throws(() => u.reconcile(), /exceed the units/);
  await assert.rejects(() => u.broker.portfolio(), /exceed the units|lacks trusted baseline|not reconciled/);
  assert.equal(u.ledger.trustedExecutions().length, 1, 'only the first, size-fitting execution stays trusted');
});

// a commission reported two ways is a conflict, a missing one is a fee still pending, and a repeat is dropped only when it is the same row.
test('Approved offline paper plan: a conflicting commission is refused where a pending one waits, and a repeated row with other economics is a conflict', async () => {
  const t = await heldLot(CASH);
  t.state.executions = [exec({ commission: NaN })];
  assert.throws(() => t.reconcile(), /unreadable or conflicting commission/);
  // A trusted fill read again with a malformed fee is refused by the broker's own read, not taken for a fee still to come.
  await assert.rejects(() => t.broker.portfolio(), /unreadable or conflicting commission/);
  t.state.executions = [exec({ commission: null, commissionCurrency: null })];
  assert.equal(t.reconcile(), 0, 'a fee that has not arrived is not a correction');
  await t.broker.portfolio();
  const rows = [exec({}), exec({ price: 239 })];
  assert.throws(() => projectRecordedLots(ACCOUNT, t.ledger.bindings(), rows.map(item => ({ ...item, contractId: item.conId })) as never, t.ledger.trustedExecutions()), /Conflicting recorded execution/);
});

// a protective fill delivered while the sale's order id is allocated is seen before the sale is sized: the sale is refused, not sent for the old remainder.
test('Approved offline paper plan: a protective fill that arrives while the sale\'s order id is taken stops the sale and releases the lot', async () => {
  let armed = false;
  const t = await heldLot({ afterCall: call => {
    if (armed && call === 'nextOrderId') {
      armed = false;
      t.state.statuses = [status({}), status({ orderId: 101, permId: 7101, status: 'Submitted', filled: 1, remaining: 3 }), status({ orderId: 102, permId: 7102, status: 'Submitted', filled: 0, remaining: 4 })];
      t.state.executions = [exec({}), exec({ orderId: 101, permId: 7101, execId: '0000e0d5.65a12501.01.01', side: 'SLD', shares: 1, price: 233.74, at: '2026-12-10T15:30:00Z' })];
    }
  } });
  armed = true;
  await assert.rejects(() => t.broker.close(100, order.instrument, 'c'), /not in the trusted executions yet|not reconciled/);
  assert.deepEqual(t.placed.filter((item: { orders: IbOrder[] }) => item.orders[0].orderType === 'MKT'), [], 'no sale left');
  assert.deepEqual(t.cancelled, [], 'nothing was cancelled on a reading that was already stale');
});

// a sale is sized from the last execution read; a fill that lands after that read is refused where the sale is dispatched.
test('Approved offline paper plan: a protective fill after the last execution read refuses the sale at dispatch, and a current close is sent whole', async () => {
  const control = await heldLot();
  await control.broker.close(100, order.instrument, 'c');
  const sold = control.placed.filter((item: { orders: IbOrder[] }) => item.orders[0].orderType === 'MKT');
  assert.equal(sold.length, 1);
  assert.equal(sold[0].orders[0].totalQuantity, 4, 'the control sells the lot as it stood');

  let reads = 0;
  const t = await heldLot({ afterCall: call => {
    if (call !== 'executions') return;
    reads += 1;
    // The fourth read of the close is the one the sale is sized from; the fill follows it.
    if (reads === 4) t.state.executions = [...t.state.executions, exec({ orderId: 101, permId: 7101, execId: '0000e0d5.65a12501.01.01', side: 'SLD', shares: 1, price: 233.74, at: '2026-12-10T15:30:00Z' })];
  } });
  reads = 0;
  await assert.rejects(() => t.broker.close(100, order.instrument, 'c'), error => error instanceof NotSentError && /lot changed after the sale was sized/.test(error.message));
  assert.equal(reads, 4);
  assert.equal(t.placed.filter((item: { orders: IbOrder[] }) => item.orders[0].orderType === 'MKT').length, 0, 'the stale sale never left');
  assert.ok(t.calls.includes('place-refused'));
  t.state.statuses = [status({}), status({ orderId: 101, permId: 7101, status: 'Filled', filled: 1, remaining: 0 }), status({ orderId: 102, permId: 7102, status: 'Cancelled', filled: 0, remaining: 4 })];
  t.reconcile();
  await t.broker.close(100, order.instrument, 'c');
  assert.equal(t.placed.filter((item: { orders: IbOrder[] }) => item.orders[0].orderType === 'MKT').at(-1)!.orders[0].totalQuantity, 3, 'the lot was released, and the next close sells what is left');
});

// the second protective order is cancelled only if it is still the one that was checked.
test('Approved offline paper plan: a protective order replaced after the first cancel is not cancelled, and the sale is not sent', async () => {
  let t: Awaited<ReturnType<typeof heldLot>>;
  t = await heldLot({ afterCall: call => {
    if (call !== 'cancel') return;
    // Another order now carries the second child's number, under another permanent id.
    t.state.statuses = t.state.statuses.map(item => item.orderId === 101 ? { ...item, permId: 9101 } : item);
  } });
  await assert.rejects(() => t.broker.close(100, order.instrument, 'c'), error => error instanceof NotSentError && /not the one that was checked/.test(error.message));
  assert.deepEqual(t.cancelled, [102], 'only the first child, the target, was cancelled');
  assert.equal(t.state.statuses.find(item => item.orderId === 101)!.status, 'Submitted', 'the replacement is untouched');
  assert.equal(t.placed.filter((item: { orders: IbOrder[] }) => item.orders[0].orderType === 'MKT').length, 0);
  // The target is gone and no sale went out, so the lot is recorded as unprotected.
  assert.deepEqual(t.broker.unprotected().map(item => [item.lotId, item.positionId]), [['lot-100', 100]]);
  assert.match(t.broker.unprotected()[0].reason, /sent no sale: .*not the one that was checked/);
});

// an answer read before a reconnect is not written after it, even when the reconnect lands after the last read check.
test('Approved offline paper plan: a reconnect between the last read and the binding write keeps the binding out of the ledger', async () => {
  let armed = false;
  let t: ReturnType<typeof build>;
  t = build({}, 'verified', 'USD', ':memory:', ledger => ({ ...ledger, trustedExecutions: () => { if (armed) { armed = false; t.disconnect(); } return ledger.trustedExecutions(); } }));
  t.managedAccounts(ACCOUNT);
  await t.broker.open(order, 'a');
  t.state.statuses = [status({})];
  t.state.executions = [];
  armed = true;
  await assert.rejects(() => t.broker.lookupOpen({ orderId: 100, instrument: order.instrument }), /changed/);
  assert.deepEqual(t.ledger.bindings(), [], 'nothing was bound from the old connection');
  assert.deepEqual(t.ledger.trustedExecutions(), []);
});

// an answer is judged whole before any identity or fill in it is kept.
test('Approved offline paper plan: an over-size execution, a contradicting completed row or a conflicting order row keeps no binding and no fill', async () => {
  const t = build();
  t.managedAccounts(ACCOUNT);
  await t.broker.open(order, 'a');
  t.state.statuses = [status({})];
  t.state.executions = [exec({}), exec({ execId: '0000e0d5.65a12345.02.01', shares: 1 })];
  await assert.rejects(() => t.broker.lookupOpen({ orderId: 100, instrument: order.instrument }), /exceed the units/);
  assert.deepEqual(t.ledger.bindings(), [], 'the over-size answer bound nothing');
  t.state.executions = [exec({})];
  t.state.statuses = [status({}), completedRow({ permId: 7100, conId: 1 })];
  assert.throws(() => t.reconcile(), /disagree about/);
  assert.deepEqual(t.ledger.bindings(), [], 'a completed row that names another contract blocks the first binding');
  assert.deepEqual(t.ledger.trustedExecutions(), []);

  const held = await heldLot();
  const trusted = held.ledger.trustedExecutions().length;
  held.state.statuses = [...held.state.statuses, status({ orderId: 55, clientId: 9, permId: 7100, status: 'Submitted', filled: 0, remaining: 3 })];
  held.state.executions = [exec({}), exec({ execId: '0000e0d5.65a12345.09.01', orderId: 101, permId: 7101, side: 'SLD', shares: 1 })];
  assert.throws(() => held.reconcile(), /disagree about/);
  assert.equal(held.ledger.trustedExecutions().length, trusted, 'an already bound pair is not trusted while its rows conflict');
});

// the parent order carries the price the caps judged; a limit off the tick is refused, not rounded a second time.
test('Approved offline paper plan: an order whose limit is not on a tick is refused at the parent order instead of being rounded again', async () => {
  const t = build({ increments: [{ lowEdge: 0, increment: 0.7 }] });
  t.managedAccounts(ACCOUNT);
  await assert.rejects(() => t.broker.open({ ...order, limitRate: 90, stopLossRate: 80, takeProfitRate: 99 }, 'a'), /not on a tick/);
  assert.equal(t.placed.length, 0);
  await t.broker.open({ ...order, limitRate: 89.6, stopLossRate: 80, takeProfitRate: 99 }, 'b');
  assert.equal(t.placed[0].orders[0].lmtPrice, 89.6);
});

// an execution is judged against the bindings as they would stand, before any of them is written.
test('Approved offline paper plan: an in-size execution that names another permanent id keeps the binding out of the ledger on every read path', async () => {
  const t = build(CASH);
  t.managedAccounts(ACCOUNT);
  await t.broker.open(order, 'a');
  t.state.statuses = [status({})];
  t.state.executions = [exec({ permId: 7999 })];
  assert.throws(() => t.reconcile(), /contradicts the identity/);
  await assert.rejects(() => t.broker.lookupOpen({ orderId: 100, instrument: order.instrument }), /contradicts the identity/);
  await assert.rejects(() => t.broker.portfolio(), /contradicts the identity/);
  t.state.executions = [exec({}), exec({ clientId: 9, orderId: 55, execId: '0000e0d5.65a12345.02.01', shares: 1 })];
  assert.throws(() => t.reconcile(), /claims the permanent id of another order/);
  assert.deepEqual(t.ledger.bindings(), [], 'no binding was written ahead of the rejection');
  assert.deepEqual(t.ledger.trustedExecutions(), []);
  t.state.executions = [exec({})];
  assert.equal(t.reconcile(), 1, 'the same order with a consistent execution binds and is trusted');
});

// the lot is judged from the validated, trusted executions, so a buy Gateway no longer lists does not make a valid close look oversold.
test('Approved offline paper plan: a close after the buy left Gateway\'s execution window still sells the whole lot', async () => {
  const t = await heldLot();
  t.state.executions = [];
  await t.broker.close(100, order.instrument, 'c');
  const sold = t.placed.filter((item: { orders: IbOrder[] }) => item.orders[0].orderType === 'MKT');
  assert.equal(sold.length, 1);
  assert.equal(sold[0].orders[0].totalQuantity, 4);
});

// a cancel names the order that was checked, whether it is a child of a close or the order a caller cancels directly.
test('Approved offline paper plan: a direct cancel is refused at dispatch when another order took the number after it was checked', async () => {
  const control = await heldLot();
  await control.broker.cancel(101, 'r');
  assert.deepEqual(control.cancelled, [101]);
  let armed = false;
  let t: Awaited<ReturnType<typeof heldLot>>;
  t = await heldLot({ afterCall: call => { if (armed && call === 'completedOrders') { armed = false; t.state.statuses = t.state.statuses.map(item => item.orderId === 101 ? { ...item, permId: 9101 } : item); } } });
  armed = true;
  await assert.rejects(() => t.broker.cancel(101, 'r'), error => error instanceof NotSentError && /not the one that was checked/.test(error.message));
  assert.deepEqual(t.cancelled, [], 'the replacement was not cancelled');
});

// the dispatch check rests on the validated lot and on each order's reported state, not on raw execution rows alone.
test('Approved offline paper plan: a protective order that works again, or reports a fill no execution shows, stops the sale at dispatch', async () => {
  for (const [name, change, message] of [
    ['working again', (row: IbOrderStatus) => ({ ...row, status: 'Submitted' as const }), /working again/],
    ['fill without an execution', (row: IbOrderStatus) => ({ ...row, status: 'Cancelled' as const, filled: 1, remaining: 3 }), /another identity or fill/],
  ] as const) {
    let reads = 0;
    let t: Awaited<ReturnType<typeof heldLot>>;
    t = await heldLot({ afterCall: call => {
      if (call !== 'executions') return;
      reads += 1;
      if (reads === 4) t.state.statuses = t.state.statuses.map(item => item.orderId === 101 ? change(item) : item);
    } });
    reads = 0;
    await assert.rejects(() => t.broker.close(100, order.instrument, 'c'), error => error instanceof NotSentError && message.test(error.message), name);
    assert.equal(t.placed.filter((item: { orders: IbOrder[] }) => item.orders[0].orderType === 'MKT').length, 0, name);
  }
});

// the dispatch looks at every row that names an order of the lot and at every execution the gateway lists for it, so a
// cancelled first row cannot hide a later one, and a different row under a validated execution id is a refusal, not a replacement.
test('Approved offline paper plan: a late contradictory row or execution for the lot stops the sale at dispatch, wherever it sits in the answer', async () => {
  const cases: [string, (t: Awaited<ReturnType<typeof heldLot>>) => void, RegExp][] = [
    ['a working row after the cancelled child', t => { t.state.completed = [...t.state.completed, completedRow({ orderId: 101, permId: 7101, status: 'Submitted', filled: 0, remaining: 4 })]; }, /working again/],
    ['a filled row after the cancelled child', t => { t.state.completed = [...t.state.completed, completedRow({ orderId: 101, permId: 7101, status: 'Cancelled', filled: 1, remaining: 3 })]; }, /another identity or fill/],
    ['the buy working again', t => { t.state.statuses = t.state.statuses.map(item => item.orderId === 100 ? { ...item, status: 'Submitted' as const } : item); }, /working again/],
    ['another order row under the number of the stop', t => { t.state.statuses = [...t.state.statuses, status({ orderId: 101, permId: 9101, status: 'Cancelled', filled: 0, remaining: 4 })]; }, /another identity or fill/],
    ['an execution id re-attributed to the stop with the same shares', t => { t.state.executions = t.state.executions.map(item => ({ ...item, orderId: 101, permId: 7101 })); }, /differs from the one checked/],
    ['a terminal row for the stop with the same permanent id and fill under another account', t => { t.state.completed = [...t.state.completed, completedRow({ orderId: 101, permId: 7101, status: 'Cancelled', filled: 0, remaining: 4, account: 'DU7654321' })]; }, /another identity or fill/],
    ['a terminal row for the stop with the same permanent id and fill under another contract', t => { t.state.completed = [...t.state.completed, completedRow({ orderId: 101, permId: 7101, status: 'Cancelled', filled: 0, remaining: 4, conId: 1 })]; }, /another identity or fill/],
    ['the validated execution reported again under another permanent id with the same shares', t => { t.state.executions = t.state.executions.map(item => ({ ...item, permId: 7999 })); }, /differs from the one checked/],
    ['the validated execution reported again with another price', t => { t.state.executions = t.state.executions.map(item => ({ ...item, price: 240 })); }, /differs from the one checked/],
    ['the validated execution reported again with another time', t => { t.state.executions = t.state.executions.map(item => ({ ...item, at: '2026-12-09T15:00:09Z' })); }, /differs from the one checked/],
    ['a new execution naming the permanent id of the stop under another order', t => { t.state.executions = [...t.state.executions, exec({ execId: '0000e0d5.65a19999.01.01', orderId: 555, permId: 7101, side: 'SLD', shares: 1 })]; }, /differs from the one checked/],
  ];
  for (const [name, change, message] of cases) {
    let reads = 0;
    let t: Awaited<ReturnType<typeof heldLot>>;
    t = await heldLot({ afterCall: call => { if (call !== 'executions') return; reads += 1; if (reads === 4) change(t); } });
    reads = 0;
    await assert.rejects(() => t.broker.close(100, order.instrument, 'c'), error => error instanceof NotSentError && message.test(error.message), name);
    assert.equal(t.placed.filter((item: { orders: IbOrder[] }) => item.orders[0].orderType === 'MKT').length, 0, name);
  }
});

// the same corroboration applies to every row for the order being cancelled, not only the first, and a pending fee is no change.
test('Approved offline paper plan: a cancel is refused when any row for the number carries another identity, and a fee still pending is not one', async () => {
  for (const [name, change] of [
    ['a row under the permanent id for another account', (t: Awaited<ReturnType<typeof heldLot>>) => { t.state.completed = [completedRow({ orderId: 101, permId: 7101, status: 'Cancelled', filled: 0, remaining: 4, account: 'DU7654321' })]; }],
    ['a row under the permanent id for another contract', (t: Awaited<ReturnType<typeof heldLot>>) => { t.state.completed = [completedRow({ orderId: 101, permId: 7101, status: 'Cancelled', filled: 0, remaining: 4, conId: 1 })]; }],
    ['a row of another client under the permanent id', (t: Awaited<ReturnType<typeof heldLot>>) => { t.state.statuses = [...t.state.statuses, status({ orderId: 101, permId: 7101, clientId: 9, status: 'Cancelled', filled: 0, remaining: 4 })]; }],
  ] as const) {
    let armed = false;
    let t: Awaited<ReturnType<typeof heldLot>>;
    t = await heldLot({ afterCall: call => { if (armed && call === 'completedOrders') { armed = false; change(t); } } });
    armed = true;
    await assert.rejects(() => t.broker.cancel(101, 'r'), error => error instanceof NotSentError, name);
    assert.deepEqual(t.cancelled, [], name);
  }
  const control = await heldLot();
  control.state.executions = control.state.executions.map(item => ({ ...item, commission: null, commissionCurrency: null }));
  await control.broker.close(100, order.instrument, 'c');
  assert.equal(control.placed.filter((item: { orders: IbOrder[] }) => item.orders[0].orderType === 'MKT').length, 1, 'a fee not reported again is no change');
});

// a read that appends nothing refuses an unreconciled own execution before it binds, so a corrected answer is not blocked by the first one.
test('Approved offline paper plan: a refused lookup of a fee-complete unreconciled execution leaves no permanent id behind, and a corrected answer binds', async () => {
  for (const read of [
    (t: ReturnType<typeof build>) => t.broker.lookupOpen({ orderId: 100, instrument: order.instrument }),
    (t: ReturnType<typeof build>) => t.broker.portfolio(),
  ]) {
    const t = build(CASH);
    t.managedAccounts(ACCOUNT);
    await t.broker.open(order, 'a');
    t.state.statuses = [status({})];
    t.state.executions = [exec({})];
    await assert.rejects(() => read(t), /not reconciled yet/);
    assert.deepEqual(t.ledger.bindings(), [], 'the refused read bound nothing');
    t.state.statuses = [status({ permId: 7200 })];
    t.state.executions = [exec({ permId: 7200 })];
    assert.equal(t.reconcile(), 1);
    assert.deepEqual(t.ledger.bindings().map(item => item.permId), [7200], 'the corrected id is the one bound');
  }
});

// copies of one corroborated order are one order: a cancel reaches them all, and an unassigned permanent id (zero) relates nothing.
test('Approved offline paper plan: a repeated working child row is cancelled as one order, and a zero permanent id does not alias unrelated rows', async () => {
  const t = await heldLot();
  t.state.statuses = [...t.state.statuses, { ...t.state.statuses.find(item => item.orderId === 101)! }];
  await t.broker.close(100, order.instrument, 'c');
  assert.equal(t.placed.filter((item: { orders: IbOrder[] }) => item.orders[0].orderType === 'MKT').length, 1, 'the close went through');
  assert.deepEqual(t.state.statuses.filter(item => item.orderId === 101).map(item => item.status), ['Cancelled', 'Cancelled']);
  const zero = createGatewayStandIn({ statuses: [status({ orderId: 101, permId: 0, status: 'Submitted', filled: 0, remaining: 4 }), status({ orderId: 500, clientId: 4, permId: 0, status: 'Submitted', filled: 0, remaining: 4 })] });
  await zero.gateway.cancel(101, 3, { permId: 0, conId: 265598, account: ACCOUNT, action: 'SELL' });
  assert.deepEqual(zero.state.statuses.map(item => [item.orderId, item.status]), [[101, 'Cancelled'], [500, 'Submitted']]);
});

// a whole answer that the replay refuses leaves no binding and no trusted fill behind.
test('Approved offline paper plan: an execution of a new order that the lot replay refuses leaves no binding and no trusted execution', async () => {
  for (const [name, patch, message] of [
    ['a negative price', { price: -1 }, /Invalid recorded execution/],
    ['a zero price', { price: 0 }, /Invalid recorded execution/],
    ['a price that is not a number', { price: Number.NaN }, /Invalid recorded execution/],
  ] as const) {
    const t = build();
    t.managedAccounts(ACCOUNT);
    await t.broker.open(order, 'a');
    t.state.statuses = [status({}), status({ orderId: 101, permId: 7101, status: 'Submitted', filled: 0, remaining: 4 }), status({ orderId: 102, permId: 7102, status: 'Submitted', filled: 0, remaining: 4 })];
    t.state.executions = [exec(patch)];
    assert.throws(() => t.reconcile(), message, name);
    assert.deepEqual([t.ledger.bindings().length, t.ledger.trustedExecutions().length], [0, 0], name);
    await assert.rejects(() => t.broker.lookupOpen({ orderId: 100, instrument: order.instrument }), message, name);
    assert.equal(t.ledger.bindings().length, 0, `${name}: nor does a lookup`);
    t.state.executions = [exec({})];
    t.reconcile();
    assert.equal(t.ledger.bindings().length, 3, `${name}: the sound answer binds the order and both children`);
  }
});

// the same refusal the append would give is given before anything is bound, whether the answer carries executions or not.
test('Approved offline paper plan: an answer the ledger would refuse binds nothing, an order-only one and one with a fill whose fee is pending included', async () => {
  const rows = [status({}), status({ orderId: 101, permId: 7101, status: 'Submitted', filled: 0, remaining: 4 }), status({ orderId: 102, permId: 7102, status: 'Submitted', filled: 0, remaining: 4 })];
  for (const [name, statuses, executions, message] of [
    ['a fractional permanent id with no executions', [status({ permId: 7100.5 }), ...rows.slice(1)], [], /Invalid recorded order binding/],
    ['a zero permanent id counts as not named', rows.map(item => item.orderId === 100 ? { ...item, permId: 0 } : item), [], null],
    ['a new fill whose fee is pending', rows, [exec({ commission: null, commissionCurrency: null })], /lacks trusted baseline/],
  ] as const) {
    const t = build();
    t.managedAccounts(ACCOUNT);
    await t.broker.open(order, 'a');
    t.state.statuses = [...statuses];
    t.state.executions = [...executions];
    if (message) assert.throws(() => t.reconcile(), message, name);
    else t.reconcile();
    assert.equal(t.ledger.bindings().length, message ? 0 : 2, name);
    assert.equal(t.ledger.trustedExecutions().length, 0, name);
  }
  const t = build();
  t.managedAccounts(ACCOUNT);
  await t.broker.open(order, 'a');
  t.state.statuses = rows;
  t.state.executions = [exec({ commission: null, commissionCurrency: null })];
  assert.throws(() => t.reconcile(), /lacks trusted baseline/);
  t.state.executions = [exec({})];
  t.reconcile();
  assert.deepEqual([t.ledger.bindings().length, t.ledger.trustedExecutions().length], [3, 1], 'the fee arriving settles it');
});

// a filled sale whose fill cannot be valued is not a settled close: the journal asks again until it can.
test('Approved offline paper plan: a filled sale whose contract cannot be read stays unknown, then settles with its fill', async () => {
  const contracts = [AAPL, VOD];
  const t = await heldLot({ contracts });
  await t.broker.close(100, order.instrument, 'c');
  const sale = t.placed.at(-1)!.orders[0];
  t.state.statuses = [...t.state.statuses, status({ orderId: sale.orderId, permId: 7103, status: 'Filled', filled: 4, remaining: 0, action: 'SELL' })];
  t.state.executions = [...t.state.executions, exec({ orderId: sale.orderId, permId: 7103, execId: '0000e0d5.65a12503.01.01', side: 'SLD', shares: 4, price: 235, at: '2026-12-10T15:30:00Z' })];
  t.reconcile();
  contracts.length = 0;
  assert.deepEqual(await t.broker.lookupClose(sale.orderId), { state: 'unknown' });
  contracts.push(AAPL, VOD);
  const done = await t.broker.lookupClose(sale.orderId);
  assert.equal(done.state, 'filled');
  assert.deepEqual(done.state === 'filled' ? [done.remainingUnits, done.fill?.units, done.fill?.price] : null, [0, 4, 235]);
});
