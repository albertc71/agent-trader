// Intent, as asked: a close that cancels a lot's resting stop and target and then cannot send its sale restores
// protection or alerts the person, so no lot is left unprotected unnoticed. VISION.md's rules hold beside it: a halt
// or the kill switch blocks every new order, closes included, while a stop or target already resting stays in force.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrokerUnconfirmedError, NotSentError } from '../../errors.ts';
import type { OpenOrder } from '../../adapter.ts';
import { loadPlannerConfig } from '../../../planner/config.ts';
import { loadRiskConfig } from '../../../risk/config.ts';
import { createGatewayStandIn } from './gateway-stand-in.ts';
import type { IbExecution, IbOrderStatus } from './gateway.ts';
import { bindOwnOrders, reconcileOwn } from './own-orders.ts';
import { createPaperIbkrBroker } from './paper-broker.ts';
import { createIbkrPaperLoop } from './paper-loop.ts';
import { createIbkrPaperRuntime } from './paper-runtime.ts';
import { createPaperSession } from './paper-session.ts';
import { asLotLedger, openRecordedJournal } from './recorded-stores.ts';
import { ibkrKey } from './venue.ts';

const ACCOUNT = 'DU1234567';
const AAPL = { conId: 265598, symbol: 'AAPL', currency: 'USD', exchange: 'SMART', primaryExch: 'NASDAQ', secType: 'STK', orderTypes: 'LMT,STP,MKT' };
const order: OpenOrder = { symbol: 'AAPL', instrument: ibkrKey(265598), units: 4, limitRate: 238.5, stopLossRate: 233.7349, takeProfitRate: 248.0401 };
const NOW = Date.parse('2026-12-10T15:30:00.000Z');
// The buy is order 100; its stop is 101 and its target 102, as the bracket numbers them.
const STOP = 101;
const TARGET = 102;

const exec = (patch: Partial<IbExecution>): IbExecution => ({ execId: '0000e0d5.65a12345.01.01', orderId: 100, permId: 7100, clientId: 3, conId: 265598, account: ACCOUNT, side: 'BOT', shares: 4, price: 238.5, at: '2026-12-09T15:00:01Z', commission: 1.4, commissionCurrency: 'USD', ...patch });
const status = (patch: Partial<IbOrderStatus>): IbOrderStatus => ({ orderId: 100, permId: 7100, status: 'Filled', filled: 4, remaining: 0, avgFillPrice: 238.5, clientId: 3, conId: 265598, account: ACCOUNT, action: patch.orderId === undefined || patch.orderId === 100 ? 'BUY' : 'SELL', ...patch });
const HELD = () => [status({}), status({ orderId: STOP, permId: 7101, status: 'Submitted', filled: 0, remaining: 4 }), status({ orderId: TARGET, permId: 7102, status: 'Submitted', filled: 0, remaining: 4 })];
// Time moves only when the request pacer waits, so a recorded time lies between NOW and the clock's time afterwards.
const pacedClock = () => { let at = NOW; return { now: () => at, sleep: async (ms: number) => { at += ms; } }; };
const within = (since: string, clock: { now(): number }) => Date.parse(since) >= NOW && Date.parse(since) <= clock.now();

// A filled buy with its stop and target resting, reconciled the way an engine tick does it.
async function heldLot(script: Parameters<typeof createGatewayStandIn>[0] = {}, path = ':memory:') {
  const standIn = createGatewayStandIn({ contracts: [AAPL], ...script });
  const session = createPaperSession(ACCOUNT);
  standIn.gateway.onManagedAccounts(accounts => session.onManagedAccounts(accounts));
  standIn.gateway.onDisconnect(() => session.onDisconnect());
  const lots = openRecordedJournal(path);
  const ledger = asLotLedger(lots);
  const clock = pacedClock();
  const broker = createPaperIbkrBroker({ gateway: standIn.gateway, session, ledger, clientId: 3, baseCurrency: 'USD', protection: 'verified', clock });
  const reconcile = () => { bindOwnOrders(ledger, standIn.state.statuses, standIn.state.executions); return reconcileOwn(ACCOUNT, standIn.state.executions, ledger); };
  standIn.managedAccounts(ACCOUNT);
  await broker.open(order, 'a');
  standIn.state.statuses = HELD();
  standIn.state.executions = [exec({})];
  reconcile();
  return { ...standIn, session, lots, ledger, broker, reconcile, clock };
}

const working = (t: Awaited<ReturnType<typeof heldLot>>) => t.state.statuses.filter(item => item.orderId !== 100 && item.status === 'Submitted').map(item => item.orderId);
const sales = (t: Awaited<ReturnType<typeof heldLot>>) => t.placed.filter(item => item.orders[0].orderType === 'MKT');
const SUMMARY = [{ tag: 'TotalCashValue', value: '99000', currency: 'USD' }, { tag: 'NetLiquidation', value: '100000', currency: 'USD' }];

test('a close the caller refuses before its first cancel removes no protection and records nothing', async () => {
  const t = await heldLot();
  const refuse = () => { throw new NotSentError('Kill switch is on'); };
  await assert.rejects(() => t.broker.close(100, order.instrument, 'c', refuse), (error: unknown) => error instanceof NotSentError && /Kill switch/.test(error.message));
  assert.deepEqual(t.cancelled, []);
  assert.deepEqual(working(t), [STOP, TARGET]);
  assert.deepEqual(t.broker.unprotected(), []);
});

test('a close stopped between its two cancels keeps the stop working and records the lot', async () => {
  const t = await heldLot({ summary: SUMMARY });
  let checks = 0;
  const check = () => { checks += 1; if (checks === 2) throw new NotSentError('Kill switch is on'); };
  await assert.rejects(() => t.broker.close(100, order.instrument, 'c', check), NotSentError);
  assert.deepEqual(t.cancelled, [TARGET], 'only the target was cancelled');
  assert.deepEqual(working(t), [STOP], 'the stop still rests at IBKR');
  const [record, ...others] = t.broker.unprotected();
  assert.deepEqual([{ ...record, since: null }, others], [{ lotId: 'lot-100', positionId: 100, contractId: 265598, missing: ['target'], since: null, reason: 'A close cancelled its target, then sent no sale: Kill switch is on' }, []]);
  assert.ok(within(record.since, t.clock));
  // A confirmed reading keeps the record while the target is gone, and keeps the first reason and time.
  await t.broker.reading();
  assert.deepEqual(t.broker.unprotected(), [record]);
  // Once IBKR shows the stop gone too, the record names both legs and why, and keeps its first time.
  t.state.statuses.find(item => item.orderId === STOP)!.status = 'Cancelled';
  await t.broker.reading();
  assert.deepEqual(t.broker.unprotected(), [{ ...record, missing: ['stop', 'target'], reason: 'IBKR shows no working stop or target for it' }]);
});

test('a close that finds the stop already ended and then stops after cancelling the target names both legs', async () => {
  const t = await heldLot({ summary: SUMMARY });
  t.state.statuses.find(item => item.orderId === STOP)!.status = 'Cancelled';
  const refuseSale = (orderId?: number) => { if (orderId !== undefined) throw new NotSentError('Kill switch is on'); };
  await assert.rejects(() => t.broker.close(100, order.instrument, 'c', refuseSale), /Kill switch/);
  assert.deepEqual(t.cancelled, [TARGET]);
  assert.deepEqual(t.broker.unprotected().map(item => [item.missing, item.reason]), [[['stop', 'target'], 'A close cancelled its target, then sent no sale: Kill switch is on']]);
});

test('a reading that read IBKR before a close cancelled leaves the record that close made', async () => {
  const t = await heldLot({ summary: SUMMARY });
  const executions = t.gateway.executions;
  let reached!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { reached = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  let first = true;
  t.gateway.executions = async () => { if (first) { first = false; reached(); await held; } return executions(); };
  // The reading has read both legs working and waits; the close then cancels both and its sale is refused.
  const reading = t.broker.reading();
  await waiting;
  const refuseSale = (orderId?: number) => { if (orderId !== undefined) throw new NotSentError('Kill switch is on'); };
  await assert.rejects(() => t.broker.close(100, order.instrument, 'c', refuseSale), /Kill switch/);
  assert.deepEqual(t.cancelled, [TARGET, STOP]);
  const records = t.broker.unprotected();
  assert.deepEqual(records.map(item => item.missing), [['stop', 'target']]);
  release();
  await reading;
  assert.deepEqual(t.broker.unprotected(), records);
});

test('a second close of a lot while the first is cancelling is refused, and the lot stays in the first close\'s care', async () => {
  const t = await heldLot({ summary: SUMMARY });
  const cancel = t.gateway.cancel;
  let reached!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { reached = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  t.gateway.cancel = async (...args) => { if (args[0] === STOP) { reached(); await held; } return cancel(...args); };
  const first = t.broker.close(100, order.instrument, 'c1');
  await waiting;
  await assert.rejects(() => t.broker.close(100, order.instrument, 'c2'), (error: unknown) => error instanceof NotSentError && /close of this lot is already in progress/.test(error.message));
  // The target is gone and the stop's cancel is under way: a reading and a stop edit both leave the lot to the close.
  await t.broker.reading();
  assert.deepEqual(t.broker.unprotected(), []);
  await assert.rejects(() => t.broker.editStops(100, { stopLossRate: 230 }, 'e'), /already in progress/);
  release();
  await first;
  assert.equal(sales(t).length, 1);
  assert.deepEqual(t.broker.unprotected(), []);
});

test('a close whose stop sells the whole lot while it runs records nothing, and clears the record it found', async () => {
  let t: Awaited<ReturnType<typeof heldLot>>;
  t = await heldLot({ summary: SUMMARY, afterCall: call => {
    if (call !== 'cancel' || t.cancelled.at(-1) !== STOP) return;
    // The stop filled at IBKR before its cancel arrived.
    Object.assign(t.state.statuses.find(item => item.orderId === STOP)!, { status: 'Filled', filled: 4, remaining: 0, avgFillPrice: 233.74 });
    t.state.executions.push(exec({ orderId: STOP, permId: 7101, execId: '0000e0d5.65a12401.01.01', side: 'SLD', price: 233.74 }));
  } });
  t.state.statuses.find(item => item.orderId === TARGET)!.status = 'Cancelled';
  await t.broker.reading();
  assert.deepEqual(t.broker.unprotected().map(item => item.missing), [['target']]);
  await assert.rejects(() => t.broker.close(100, order.instrument, 'c'), (error: unknown) => error instanceof NotSentError && /nothing left to sell/.test(error.message));
  assert.deepEqual(t.cancelled, [STOP]);
  assert.deepEqual(t.broker.unprotected(), []);
});

test('a close whose sale is refused after both cancels records the lot, and the record outlives the outage and a restart', async t0 => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-close-protection-'));
  t0.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'lots.sqlite');
  let t: Awaited<ReturnType<typeof heldLot>>;
  t = await heldLot({ summary: SUMMARY, afterCall: call => { if (call === 'cancel' && t.cancelled.length === 2) t.disconnect(); } }, path);
  await assert.rejects(() => t.broker.close(100, order.instrument, 'c'), (error: unknown) => error instanceof NotSentError && /connection changed/.test(error.message));
  assert.deepEqual(t.cancelled, [TARGET, STOP]);
  assert.deepEqual(working(t), []);
  assert.equal(sales(t).length, 0);
  // While the connection is down the record still answers, from the lot journal alone.
  const callsBefore = t.calls.length;
  assert.deepEqual(t.broker.unprotected().map(item => [item.positionId, item.reason]), [[100, 'A close cancelled its target and stop, then sent no sale: IBKR connection changed during the request']]);
  assert.equal(t.calls.length, callsBefore);
  t.lots.close();
  const reopened = openRecordedJournal(path);
  assert.deepEqual(asLotLedger(reopened).unprotected().map(item => item.lotId), ['lot-100']);
  reopened.close();
});

test('a sale IBKR may have received with no answer records the lot until IBKR lists the sale working', async () => {
  const t = await heldLot({ summary: SUMMARY });
  t.gateway.place = async () => { t.calls.push('place'); throw new Error('socket closed'); };
  await assert.rejects(() => t.broker.close(100, order.instrument, 'c'), BrokerUnconfirmedError);
  assert.match(t.broker.unprotected()[0].reason, /its sale may not have reached IBKR: .*socket closed/);
  const saleId = t.ledger.intents().find(item => item.role === 'sale')!.orderId;
  t.state.statuses.push(status({ orderId: saleId, permId: 7200, status: 'Submitted', filled: 0, remaining: 4 }));
  await t.broker.reading();
  assert.deepEqual(t.broker.unprotected(), []);
});

test('a reading records a lot whose stop IBKR no longer works, and a close that sells it clears the record', async () => {
  const t = await heldLot({ summary: SUMMARY });
  t.state.statuses.find(item => item.orderId === STOP)!.status = 'Cancelled';
  await t.broker.reading();
  assert.deepEqual(t.broker.unprotected().map(item => [item.positionId, item.reason]), [[100, 'IBKR shows no working stop for it']]);
  const sale = await t.broker.close(100, order.instrument, 'c');
  t.state.statuses.push(status({ orderId: sale.orderId, permId: 7200, status: 'Submitted', filled: 0, remaining: 4 }));
  await t.broker.reading();
  assert.deepEqual(t.broker.unprotected(), []);
});

test('a close that sends its sale records nothing, before or after the sale fills', async () => {
  const t = await heldLot({ summary: SUMMARY });
  await t.broker.reading();
  assert.deepEqual(t.broker.unprotected(), []);
  const sale = await t.broker.close(100, order.instrument, 'c');
  assert.deepEqual(t.broker.unprotected(), []);
  t.state.statuses.push(status({ orderId: sale.orderId, permId: 7200, status: 'Submitted', filled: 0, remaining: 4 }));
  await t.broker.reading();
  assert.deepEqual(t.broker.unprotected(), []);
  Object.assign(t.state.statuses.at(-1)!, { status: 'Filled', filled: 4, remaining: 0 });
  t.state.executions.push(exec({ orderId: sale.orderId, permId: 7200, execId: '0000e0d5.65a12400.01.01', side: 'SLD' }));
  t.reconcile();
  await t.broker.reading();
  assert.deepEqual(t.broker.unprotected(), []);
});

test('the trading loop logs one error for a lot its close left unprotected, and the runtime status lists it while the connection is down', async t0 => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-close-loop-'));
  t0.after(() => rmSync(dir, { recursive: true, force: true }));
  let cancels = 0;
  const standIn = createGatewayStandIn({ contracts: [AAPL], summary: SUMMARY, accountValues: [{ tag: 'TradingType-S', value: 'STKNOPT', currency: '' }],
    afterCall: call => { if (call === 'cancel' && (cancels += 1) === 2) standIn.disconnect(); } });
  const loopClock = pacedClock();
  const loop = createIbkrPaperLoop({ dataDir: join(dir, 'loop'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, protection: 'verified', clock: loopClock,
    stocks: [{ symbol: 'AAPL', market: 'US' }], riskConfig: loadRiskConfig(), plannerConfig: loadPlannerConfig() });
  t0.after(() => loop.close());
  standIn.managedAccounts(ACCOUNT);
  await loop.broker.open(order, 'a');
  standIn.state.statuses = HELD();
  standIn.state.executions = [exec({})];
  await loop.broker.portfolio();
  const errors = () => loop.loopStore.events(50).filter(event => event.kind === 'error').map(event => [event.summary, event.detail]);
  assert.deepEqual(errors(), []);
  const intent = await loop.journal.submitClose(loop.broker, 100, order.instrument, 'AAPL');
  assert.equal(intent.state, 'refused');
  const since = loop.broker.unprotected()[0].since;
  assert.ok(within(since, loopClock));
  const logged = [['IBKR position 100 has no working stop or target', `A close cancelled its target and stop, then sent no sale: IBKR connection changed during the request (since ${since})`]];
  assert.deepEqual(errors(), logged);
  // Another read, refused while the connection is down, logs nothing new.
  await assert.rejects(() => loop.broker.portfolio());
  standIn.managedAccounts(ACCOUNT);
  await loop.broker.portfolio();
  assert.deepEqual(errors(), logged);

  const lines: string[] = [];
  let runCancels = 0;
  const runStandIn = createGatewayStandIn({ contracts: [AAPL], summary: SUMMARY, afterCall: call => { if (call === 'cancel' && (runCancels += 1) === 2) runStandIn.disconnect(); } });
  const runtime = createIbkrPaperRuntime({ dataDir: join(dir, 'runtime'), gateway: runStandIn.gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', now: () => new Date(NOW), clock: pacedClock(), protection: 'verified', log: line => lines.push(line) });
  t0.after(() => runtime.stop());
  runStandIn.managedAccounts(ACCOUNT);
  const { broker } = runtime.engine.standIn!;
  await broker.open(order, 'a');
  runStandIn.state.statuses = HELD();
  runStandIn.state.executions = [exec({})];
  await runtime.tick();
  assert.deepEqual([runtime.status().unprotected, lines], [[], []]);
  await assert.rejects(() => broker.close(100, order.instrument, 'c'), /connection changed/);
  assert.equal(runtime.status().connection, 'unconfirmed');
  assert.deepEqual(runtime.status().unprotected.map(item => item.positionId), [100]);
  await runtime.tick();
  await runtime.tick();
  assert.deepEqual(lines, ['IBKR position 100 has no working stop or target: A close cancelled its target and stop, then sent no sale: IBKR connection changed during the request']);
});

test('the trading loop logs a lot again once its record names a further missing leg', async t0 => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-close-loop-'));
  t0.after(() => rmSync(dir, { recursive: true, force: true }));
  const standIn = createGatewayStandIn({ contracts: [AAPL], summary: SUMMARY, accountValues: [{ tag: 'TradingType-S', value: 'STKNOPT', currency: '' }] });
  const loop = createIbkrPaperLoop({ dataDir: join(dir, 'loop'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, protection: 'verified', clock: pacedClock(),
    stocks: [{ symbol: 'AAPL', market: 'US' }], riskConfig: loadRiskConfig(), plannerConfig: loadPlannerConfig() });
  t0.after(() => loop.close());
  standIn.managedAccounts(ACCOUNT);
  await loop.broker.open(order, 'a');
  standIn.state.statuses = HELD();
  standIn.state.executions = [exec({})];
  await loop.broker.portfolio();
  standIn.state.statuses.find(item => item.orderId === TARGET)!.status = 'Cancelled';
  await loop.broker.portfolio();
  await loop.broker.portfolio();
  standIn.state.statuses.find(item => item.orderId === STOP)!.status = 'Cancelled';
  await loop.broker.portfolio();
  await loop.broker.portfolio();
  const summaries = loop.loopStore.events(50).filter(event => event.kind === 'error').map(event => event.summary);
  assert.deepEqual(summaries.sort(), ['IBKR position 100 has no working stop or target', 'IBKR position 100 has no working target']);
});

test('the runtime logs what a tick still running at its stop found, and its status after the stop lists it', async t0 => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-close-runtime-'));
  t0.after(() => rmSync(dir, { recursive: true, force: true }));
  const lines: string[] = [];
  const standIn = createGatewayStandIn({ contracts: [AAPL], summary: SUMMARY });
  const runtime = createIbkrPaperRuntime({ dataDir: join(dir, 'runtime'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', now: () => new Date(NOW), clock: pacedClock(), protection: 'verified', log: line => lines.push(line) });
  standIn.managedAccounts(ACCOUNT);
  await runtime.engine.standIn!.broker.open(order, 'a');
  standIn.state.statuses = HELD();
  standIn.state.executions = [exec({})];
  standIn.state.statuses.find(item => item.orderId === TARGET)!.status = 'Cancelled';
  await runtime.tick();
  standIn.state.statuses.find(item => item.orderId === STOP)!.status = 'Cancelled';
  const last = runtime.tick();
  await runtime.stop();
  await last;
  assert.deepEqual(lines, ['IBKR position 100 has no working target: IBKR shows no working target for it', 'IBKR position 100 has no working stop or target: IBKR shows no working stop or target for it']);
  assert.deepEqual(runtime.status().unprotected.map(item => item.missing), [['stop', 'target']]);
});
