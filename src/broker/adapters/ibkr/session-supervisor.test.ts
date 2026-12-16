import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGatewayStandIn } from './gateway-stand-in.ts';
import { createIbkrPaperEngine } from './paper-engine.ts';
import { createIbkrPaperLoop } from './paper-loop.ts';
import { createIbkrPaperRuntime } from './paper-runtime.ts';
import { DatabaseSync } from 'node:sqlite';
import { createOrderFlowMonitor } from './order-flow.ts';
import { openRecordedJournal } from './recorded-stores.ts';
import { createSessionSupervisor, SIGN_IN_NOTICE } from './session-supervisor.ts';
import { createFakeScheduler } from './session-test-kit.ts';
import type { OpenOrder } from '../../adapter.ts';
import { ibkrKey } from './venue.ts';
import { NotSentError } from '../../errors.ts';

// Source: the approved session rules (docs/ibkr-gateway-session.md): reconnect with backoff, survive the daily auto-restart, detect the weekly Monday
// re-authentication; while Gateway needs the operator's sign-in or the session is down every new buy is refused
// and the desktop shows 'Sign in to IB Gateway'; buys resume only after the account is reconfirmed.
const ACCOUNT = 'DU1234567';
const MINUTE = 60_000;
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
// The engine's reconfirmation takes several turns of the event loop, so its result is awaited, not assumed after one.
async function until(check: () => boolean) {
  for (const end = Date.now() + 5000; !check(); await flush()) assert.ok(Date.now() < end, `timed out; ${logs.slice(-6).join(' | ')}`);
}

// refusing: Gateway's port is closed, so each attempt fails the moment it is made, as a refused TCP connect does.
// The reconfirmation is explicit in every harness: a session with none bound never reaches ready.
function harness(start: string, extra: { reconfirm?: () => Promise<void>; handshakeTimeoutMs?: number } = {}) {
  const fake = createFakeScheduler(Date.parse(start));
  const connects: number[] = [];
  const disconnects: number[] = [];
  const accountRequests: number[] = [];
  const gateway = { refusing: false };
  const supervisor = createSessionSupervisor({
    transport: { connect: () => { connects.push(fake.now()); if (gateway.refusing) supervisor.onConnectFailed(); }, disconnect() { disconnects.push(fake.now()); }, requestAccounts() { accountRequests.push(fake.now()); } },
    expectedAccount: ACCOUNT, scheduler: fake.scheduler, log: line => logs.push(line), reconfirm: async () => {}, ...extra,
  });
  return { fake, connects, disconnects, accountRequests, supervisor, gateway };
}
const logs: string[] = [];

test('daily restart: the session is down for a few minutes, retries back off, no sign-in notice, buys wait for reconfirmation', async () => {
  const { fake, connects, supervisor, gateway } = harness('2026-12-09T10:00:00');
  supervisor.start();
  supervisor.onManagedAccounts(ACCOUNT); await flush();
  assert.equal(supervisor.status().state, 'ready');
  assert.equal(supervisor.buyRefusal(), null);
  const droppedAt = fake.now();
  gateway.refusing = true;
  supervisor.onDisconnected();
  assert.match(supervisor.buyRefusal()!, /not confirmed \(restarting\)/);
  // Gateway's port stays closed while it restarts: every attempt is refused, each wait twice the last.
  fake.advance(5 * MINUTE);
  const gaps = connects.slice(1).map((at, index) => at - (index === 0 ? droppedAt : connects[index]));
  assert.deepEqual(gaps.slice(0, 5), [1000, 2000, 4000, 8000, 16000]);
  gateway.refusing = false;
  const seen = connects.length;
  while (connects.length === seen) fake.advance(1000);
  assert.equal(supervisor.status().notice, null);
  assert.equal(supervisor.status().state, 'restarting');
  // Gateway is back and names the account; buys still wait until the reconfirmation has run.
  supervisor.onManagedAccounts(ACCOUNT);
  assert.equal(supervisor.status().state, 'reconfirming');
  assert.match(supervisor.buyRefusal()!, /reconfirming/);
  await flush();
  assert.equal(supervisor.buyRefusal(), null);
});

test('the delay between attempts stops growing at its cap', () => {
  const { fake, connects, supervisor, gateway } = harness('2026-12-09T10:00:00');
  gateway.refusing = true;
  supervisor.start();
  fake.advance(30 * MINUTE);
  const gaps = connects.slice(1).map((at, index) => at - connects[index]);
  assert.equal(Math.max(...gaps), 60_000);
  assert.deepEqual(gaps.slice(-3), [60_000, 60_000, 60_000]);
});

test('Gateway not signed in at start: the notice shows at once and stays through reconfirmation until buys resume', async () => {
  let release!: () => void;
  const { fake, supervisor } = harness('2026-12-09T10:00:00', { reconfirm: () => new Promise<void>(resolve => { release = resolve; }) });
  supervisor.start();
  supervisor.onConnectFailed();
  assert.deepEqual({ state: supervisor.status().state, notice: supervisor.status().notice, reason: supervisor.status().reason }, { state: 'sign-in-required', notice: SIGN_IN_NOTICE, reason: 'not-signed-in' });
  assert.equal(supervisor.buyRefusal(), SIGN_IN_NOTICE);
  fake.advance(2000); supervisor.onConnectFailed(); fake.advance(5000);
  assert.equal(supervisor.status().state, 'sign-in-required', 'it keeps knocking until the operator has signed in by hand');
  supervisor.onManagedAccounts(ACCOUNT);
  assert.equal(supervisor.status().state, 'reconfirming');
  assert.deepEqual({ notice: supervisor.status().notice, reason: supervisor.status().reason, refusal: supervisor.buyRefusal() }, { notice: SIGN_IN_NOTICE, reason: 'not-signed-in', refusal: SIGN_IN_NOTICE }, 'the sign-in is not over until buys may resume');
  release(); await flush();
  assert.equal(supervisor.status().state, 'ready');
  assert.deepEqual({ notice: supervisor.status().notice, reason: supervisor.status().reason }, { notice: null, reason: null });
});

// 14 December 2026 is a Monday; 9 December is a Wednesday.
for (const [start, reason] of [['2026-12-14T00:30:00', 'weekly-reauthentication'], ['2026-12-09T00:30:00', 'session-lost']] as const) {
  test(`an outage that began on ${reason === 'weekly-reauthentication' ? 'Monday' : 'Wednesday'} and outlasts a restart is labelled ${reason}`, async () => {
    const { fake, supervisor } = harness(start);
    supervisor.start(); supervisor.onManagedAccounts(ACCOUNT);
    await flush();
    supervisor.onDisconnected();
    for (let i = 0; i < 10; i++) { fake.advance(MINUTE); supervisor.onConnectFailed(); }
    assert.equal(supervisor.status().notice, null, 'ten minutes is still a restart');
    for (let i = 0; i < 10; i++) { fake.advance(MINUTE); supervisor.onConnectFailed(); }
    assert.deepEqual({ state: supervisor.status().state, notice: supervisor.status().notice, reason: supervisor.status().reason }, { state: 'sign-in-required', notice: SIGN_IN_NOTICE, reason });
  });
}

test('the notice appears at the end of the grace even when no attempt happens to fail then', async () => {
  // The reconnect attempt is open and silent for longer than the grace, so no failed attempt can raise the notice.
  const { fake, supervisor } = harness('2026-12-14T09:00:00', { handshakeTimeoutMs: 10 ** 12 });
  supervisor.start(); supervisor.onManagedAccounts(ACCOUNT); await flush();
  supervisor.onDisconnected();
  supervisor.onApiError(1100);
  fake.advance(16 * MINUTE);
  assert.equal(supervisor.status().reason, 'weekly-reauthentication');
  assert.equal(supervisor.buyRefusal(), SIGN_IN_NOTICE);
});

test('a connection that never names its account is dropped and retried', () => {
  const { fake, connects, disconnects, supervisor } = harness('2026-12-09T10:00:00');
  supervisor.start();
  assert.equal(connects.length, 1);
  fake.advance(14_999);
  assert.equal(disconnects.length, 0);
  fake.advance(1);
  assert.equal(disconnects.length, 1, 'the silent connection was dropped at the handshake timeout');
  assert.ok(supervisor.buyRefusal());
  fake.advance(1000);
  assert.equal(connects.length, 2, 'and the next attempt followed its backoff');
});

test('another account on the connection needs a sign-in with the bot\'s own username, whether it is alone or among several', () => {
  for (const accounts of ['DU7654321', 'DU1234567,DU7654321']) {
    const { supervisor, disconnects } = harness('2026-12-09T10:00:00');
    supervisor.start();
    supervisor.onManagedAccounts(accounts);
    assert.deepEqual({ notice: supervisor.status().notice, reason: supervisor.status().reason, state: supervisor.status().state }, { notice: SIGN_IN_NOTICE, reason: 'wrong-account', state: 'sign-in-required' }, accounts);
    assert.equal(disconnects.length, 1);
  }
});

test('a supervisor with no reconfirmation bound never reaches ready', async () => {
  const fake = createFakeScheduler();
  const supervisor = createSessionSupervisor({ transport: { connect() {}, disconnect() {} }, expectedAccount: ACCOUNT, scheduler: fake.scheduler });
  supervisor.start(); supervisor.onManagedAccounts(ACCOUNT); await flush();
  assert.notEqual(supervisor.status().state, 'ready');
  assert.ok(supervisor.buyRefusal());
});

test('when reconfirmation cannot finish, buys stay refused and the next try starts on a new connection after a wait', async () => {
  let tries = 0;
  const { fake, connects, disconnects, supervisor } = harness('2026-12-09T10:00:00', { reconfirm: async () => { tries += 1; if (tries < 3) throw new Error('lookup failed'); } });
  supervisor.start(); supervisor.onManagedAccounts(ACCOUNT); await flush();
  assert.notEqual(supervisor.status().state, 'ready');
  assert.equal(disconnects.length, 1, 'a failed read may have left the connection out of step, so it is dropped');
  assert.ok(supervisor.buyRefusal());
  fake.advance(1000);
  assert.equal(connects.length, 2);
  supervisor.onManagedAccounts(ACCOUNT); await flush();
  assert.equal(disconnects.length, 2);
  fake.advance(2000);
  assert.equal(connects.length, 3);
  supervisor.onManagedAccounts(ACCOUNT); await flush();
  assert.equal(tries, 3);
  assert.equal(supervisor.buyRefusal(), null);
});

test('a link lost between Gateway and IBKR revokes the account, and buys wait for Gateway to name it again after the link returns', async () => {
  const { supervisor, accountRequests } = harness('2026-12-09T10:00:00');
  let revoked = 0;
  supervisor.onRevoked(() => { revoked += 1; });
  supervisor.start(); supervisor.onManagedAccounts(ACCOUNT); await flush();
  supervisor.onApiError(1102);
  assert.equal(supervisor.buyRefusal(), null, 'a restored message with no loss before it changes nothing');
  supervisor.onApiError(1100);
  assert.equal(revoked, 1);
  assert.ok(supervisor.buyRefusal());
  supervisor.onManagedAccounts(ACCOUNT); await flush();
  assert.match(supervisor.buyRefusal()!, /restarting/, 'an account answer that arrives while the link is down is not a confirmation and starts no reconfirmation');
  supervisor.onApiError(1102);
  assert.equal(accountRequests.length, 1, 'the account is asked for again');
  assert.match(supervisor.buyRefusal()!, /confirming/);
  await flush();
  assert.match(supervisor.buyRefusal()!, /confirming/, 'the restored message alone does not resume buys');
  supervisor.onManagedAccounts(ACCOUNT); await flush();
  assert.equal(supervisor.buyRefusal(), null);
});

test('a stopped supervisor refuses buys', async () => {
  const { supervisor } = harness('2026-12-09T10:00:00');
  supervisor.start(); supervisor.onManagedAccounts(ACCOUNT); await flush();
  supervisor.stop();
  assert.ok(supervisor.buyRefusal());
});

const OPEN: OpenOrder = { symbol: 'AAPL', instrument: ibkrKey(265598), units: 4, limitRate: 238.5, stopLossRate: 233.74, takeProfitRate: 248.05 };
const AAPL = { conId: 265598, symbol: 'AAPL', currency: 'USD', exchange: 'SMART' };
const SCRIPT = { contracts: [AAPL], accountValues: [{ tag: 'TradingType-S', value: 'STKNOPT', currency: '' }], summary: [{ tag: 'TotalCashValue', value: '90000.00', currency: 'USD' }, { tag: 'NetLiquidation', value: '100000.00', currency: 'USD' }] };
// The engine's request pacing runs on this clock, so no wait depends on real timers.
const pacedClock = () => { let paced = 0; return { now: () => paced, sleep: async (ms: number) => { paced += ms; } }; };

function engineHarness(t: { after(fn: () => unknown): void }, extra: Partial<Parameters<typeof createIbkrPaperEngine>[0]> = {}, script: Parameters<typeof createGatewayStandIn>[0] = SCRIPT, prepare: (standIn: ReturnType<typeof createGatewayStandIn>) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-session-'));
  const standIn = createGatewayStandIn(script);
  // The engine copies the gateway's methods when it is built, so a read is made to fail before that.
  prepare(standIn);
  const { fake, supervisor, connects } = harness('2026-12-09T10:00:00');
  const engine = createIbkrPaperEngine({ dataDir: join(dir, 'data-ibkr'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', protection: 'verified', clock: pacedClock(), supervisor, ...extra });
  t.after(async () => { await engine.close(); rmSync(dir, { recursive: true, force: true }); });
  const signIn = async () => { standIn.managedAccounts(ACCOUNT); supervisor.onManagedAccounts(ACCOUNT); await until(() => supervisor.status().state === 'ready'); };
  return { standIn, fake, supervisor, engine, signIn, connects, dir };
}

test('through a drop with a lost acknowledgement: the same intent settles by lookup, resting stops are untouched, nothing is resent, and buys resume only after that', async t => {
  const { standIn, fake, supervisor, engine, signIn } = engineHarness(t);
  const { broker, journal } = engine.standIn!;
  supervisor.start();
  await signIn();
  // Gateway takes the bracket and the acknowledgement is lost with the connection.
  const place = standIn.gateway.place;
  standIn.gateway.place = async (contract, orders, expect) => { await place(contract, orders, expect); throw new Error('socket reset after the write'); };
  const sent = await journal.submitOpen(broker, OPEN);
  standIn.gateway.place = place;
  assert.equal(sent.state, 'unknown');
  assert.equal(standIn.placed.length, 1);
  assert.equal(sent.orderId, 100, 'the intent kept the order number that was sent, so it can be looked up');

  standIn.disconnect(); supervisor.onDisconnected();
  await assert.rejects(() => broker.open(OPEN, 'two'), /not confirmed/);
  // While it was away the order filled and its stop and target are resting.
  const row = (orderId: number, permId: number, action: 'BUY' | 'SELL', status: 'Filled' | 'Submitted', filled: number) => ({ orderId, permId, status, filled, remaining: 4 - filled, avgFillPrice: filled ? 238.5 : 0, clientId: 3, conId: AAPL.conId, account: ACCOUNT, action });
  standIn.state.statuses.push(row(100, 7100, 'BUY', 'Filled', 4), row(101, 7101, 'SELL', 'Submitted', 0), row(102, 7102, 'SELL', 'Submitted', 0));
  standIn.state.executions.push({ execId: '0000e0d5.65a100.01.01', orderId: 100, permId: 7100, clientId: 3, conId: AAPL.conId, account: ACCOUNT, side: 'BOT', shares: 4, price: 238.5, at: new Date(fake.now()).toISOString(), commission: 1.25, commissionCurrency: 'USD' });
  fake.advance(2000);
  standIn.managedAccounts(ACCOUNT); supervisor.onManagedAccounts(ACCOUNT);
  await until(() => supervisor.status().state === 'ready');
  assert.notEqual(journal.get(sent.id)!.state, 'unknown', 'the unknown order was settled by lookup');
  assert.equal(journal.get(sent.id)!.id, sent.id, 'the same intent, not a new one');
  assert.equal(standIn.placed.length, 1, 'nothing was sent again');
  assert.deepEqual(standIn.cancelled, [], 'the protective orders were not touched');
});

test('a lookup that cannot be read keeps buys refused and the reconfirmation failed; it is tried again on a new connection', async t => {
  let unreadable = false;
  const { standIn, fake, supervisor, engine, signIn } = engineHarness(t, {}, SCRIPT, made => {
    const read = made.gateway.openOrderStatuses;
    made.gateway.openOrderStatuses = async () => { if (unreadable) throw new Error('open orders could not be read'); return read(); };
  });
  const { broker, journal } = engine.standIn!;
  supervisor.start();
  await signIn();
  const place = standIn.gateway.place;
  standIn.gateway.place = async (contract, orders, expect) => { await place(contract, orders, expect); throw new Error('socket reset after the write'); };
  const sent = await journal.submitOpen(broker, OPEN);
  standIn.gateway.place = place;
  assert.equal(sent.state, 'unknown');
  standIn.disconnect(); supervisor.onDisconnected();
  // Gateway is back, but the read that would settle the unknown order fails.
  unreadable = true;
  fake.advance(2000);
  standIn.managedAccounts(ACCOUNT); supervisor.onManagedAccounts(ACCOUNT);
  await flush(); await flush();
  assert.notEqual(supervisor.status().state, 'ready');
  assert.ok(supervisor.buyRefusal());
  assert.equal(journal.get(sent.id)!.state, 'unknown');
  assert.equal(engine.session.isConfirmed(), false, 'the failed reconfirmation gave up the account it had');
  unreadable = false;
  fake.advance(5000);
  standIn.managedAccounts(ACCOUNT); supervisor.onManagedAccounts(ACCOUNT);
  await until(() => supervisor.status().state === 'ready');
  assert.equal(standIn.placed.length, 1, 'nothing was sent again');
});

test('real buys and closes drive the order-to-fill ratio: the fifth buy is refused above ten orders per fill and a close still goes out', async t => {
  const { standIn, supervisor, engine, signIn } = engineHarness(t);
  const { broker } = engine.standIn!;
  supervisor.start();
  await signIn();
  // Each bracket is three orders; one fill is on record.
  engine.orderFlow.recordFill('seen-fill', Date.now());
  for (const note of ['one', 'two', 'three']) await broker.open(OPEN, note);
  assert.equal(engine.orderFlow.counts().orders, 9);
  await broker.open(OPEN, 'four');
  assert.equal(standIn.placed.length, 4);
  assert.equal(engine.orderFlow.counts().orders, 12);
  await assert.rejects(() => broker.open(OPEN, 'five'), /order-to-fill ratio is 12\.0, above 10; buys are paused/);
  assert.equal(standIn.placed.length, 4);
  assert.ok(engine.session.buyRefusal(), 'the session itself reports the pause');
});

test('eligibility reports no buy while a gate holds it, and closes are unaffected', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-session-gate-'));
  const standIn = createGatewayStandIn({ contracts: [AAPL], accountValues: [{ tag: 'TradingType-S', value: 'STKNOPT', currency: '' }] });
  let hold: string | null = null;
  const engine = createIbkrPaperEngine({ dataDir: join(dir, 'data-ibkr'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', protection: 'verified', clock: { now: () => 0, sleep: async () => {} }, buyGates: [() => hold] });
  t.after(() => { engine.close(); rmSync(dir, { recursive: true, force: true }); });
  standIn.managedAccounts(ACCOUNT);
  const broker = engine.standIn!.broker;
  assert.deepEqual((await broker.eligibility(['AAPL'])).map(item => [item.canOpen, item.canClose]), [[true, true]]);
  hold = 'IBKR order-to-fill ratio is 11.0, above 10; buys are paused';
  assert.deepEqual((await broker.eligibility(['AAPL'])).map(item => [item.canOpen, item.allowOpenPosition, item.canClose]), [[false, false, true]]);
  await assert.rejects(() => broker.open(OPEN, 'held'), /buys are paused/);
  assert.equal(standIn.placed.length, 0);
  assert.equal(standIn.calls.includes('nextOrderId'), false, 'a held buy is refused before an order number is reserved');
});

test('the trading loop is held by the same supervisor and order-to-fill monitor as the engine', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-session-loop-'));
  const standIn = createGatewayStandIn(SCRIPT);
  const { supervisor } = harness('2026-12-09T10:00:00');
  const loop = createIbkrPaperLoop({ dataDir: join(dir, 'data-ibkr'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, protection: 'verified', clock: pacedClock(), stocks: [{ symbol: 'AAPL', market: 'US' }], supervisor });
  t.after(async () => { await loop.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.ok(supervisor.buyRefusal(), 'a supervisor bound to a loop starts with buys refused');
  supervisor.start();
  standIn.managedAccounts(ACCOUNT); supervisor.onManagedAccounts(ACCOUNT);
  await until(() => supervisor.status().state === 'ready');
  await loop.broker.open(OPEN, 'one');
  assert.equal(standIn.placed.length, 1);
  supervisor.onApiError(1100);
  assert.equal(loop.session.isConfirmed(), false, 'a lost link revokes the account the loop had confirmed');
  await assert.rejects(() => loop.broker.open(OPEN, 'two'), /not confirmed/);
  supervisor.onApiError(1102);
  standIn.managedAccounts(ACCOUNT); supervisor.onManagedAccounts(ACCOUNT);
  await until(() => supervisor.status().state === 'ready');
  loop.orderFlow.recordOrders(11);
  const numbered = standIn.calls.filter(call => call === 'nextOrderId').length;
  await assert.rejects(() => loop.broker.open(OPEN, 'three'), /buys are paused/);
  assert.equal(standIn.placed.length, 1);
  assert.equal(standIn.calls.filter(call => call === 'nextOrderId').length, numbered, 'a paused buy is refused before an order number is reserved');
});

test('the loop\'s reconfirmation fails when a lookup of an unknown order cannot be read', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-session-loop-lookup-'));
  const standIn = createGatewayStandIn(SCRIPT);
  let unreadable = false;
  // The loop's own trust read passes; the lookup of the unknown order, which falls back to completed orders, is the second read and fails.
  let reads = 0;
  const read = standIn.gateway.completedOrders;
  standIn.gateway.completedOrders = async () => { if (unreadable && ++reads > 1) throw new Error('completed orders could not be read'); return read(); };
  const loop = createIbkrPaperLoop({ dataDir: join(dir, 'data-ibkr'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, protection: 'verified', clock: pacedClock(), stocks: [{ symbol: 'AAPL', market: 'US' }] });
  t.after(async () => { await loop.close(); rmSync(dir, { recursive: true, force: true }); });
  standIn.managedAccounts(ACCOUNT);
  const place = standIn.gateway.place;
  standIn.gateway.place = async (contract, orders, expect) => { await place(contract, orders, expect); throw new Error('socket reset after the write'); };
  const sent = await loop.journal.submitOpen(loop.broker, OPEN);
  standIn.gateway.place = place;
  assert.equal(sent.state, 'unknown');
  unreadable = true;
  reads = 0;
  await assert.rejects(() => loop.reconfirm(), /completed orders could not be read/);
  assert.equal(loop.journal.get(sent.id)!.state, 'unknown');
  unreadable = false;
  await loop.reconfirm();
});

// Source for the tests below: the brief's rules that while the session is unconfirmed or the ratio is above ten no new buy goes out,
// that stops and targets are left at IBKR, that an unknown order is settled by lookup and never resent, and that the order-to-fill
// ratio is watched from what is really sent and really filled.
const BUY_ROW = { clientId: 3, conId: AAPL.conId, account: ACCOUNT, action: 'BUY' as const };
const SELL_ROW = { clientId: 3, conId: AAPL.conId, account: ACCOUNT, action: 'SELL' as const };
const execution = (orderId: number, permId: number, side: 'BOT' | 'SLD', shares: number, at: string, serial: string) => ({ execId: `0000e0d5.65a13${serial}.01.01`, orderId, permId, clientId: 3, conId: AAPL.conId, account: ACCOUNT, side, shares, price: 238.5, at, commission: 1, commissionCurrency: 'USD' });

// A lot the journal really owns: the bracket went out, the buy filled and the stop and target rest at IBKR.
async function ownedLot(standIn: ReturnType<typeof createGatewayStandIn>, engine: ReturnType<typeof createIbkrPaperEngine>) {
  const { broker, journal } = engine.standIn!;
  const opened = await journal.submitOpen(broker, OPEN);
  const parent = standIn.placed[0].orders[0].orderId;
  standIn.state.statuses = [
    { orderId: parent, permId: 7100, status: 'Filled', filled: 4, remaining: 0, avgFillPrice: 238.5, ...BUY_ROW },
    { orderId: parent + 1, permId: 7101, status: 'Submitted', filled: 0, remaining: 4, avgFillPrice: 0, ...SELL_ROW },
    { orderId: parent + 2, permId: 7102, status: 'Submitted', filled: 0, remaining: 4, avgFillPrice: 0, ...SELL_ROW },
  ];
  standIn.state.executions = [execution(parent, 7100, 'BOT', 4, new Date().toISOString(), '01')];
  await engine.tick();
  return { opened, parent };
}

test('a restored link whose account Gateway never names again is dropped at the handshake timeout, not waited on', async () => {
  const { fake, connects, disconnects, accountRequests, supervisor } = harness('2026-12-09T10:00:00');
  supervisor.start(); supervisor.onManagedAccounts(ACCOUNT); await flush();
  supervisor.onApiError(1100); supervisor.onApiError(1102);
  assert.equal(accountRequests.length, 1);
  const before = disconnects.length;
  fake.advance(14_999);
  assert.equal(disconnects.length, before);
  fake.advance(1);
  assert.equal(disconnects.length, before + 1, 'no answer within the timeout drops the connection for a new one');
  assert.ok(supervisor.buyRefusal());
  const attempts = connects.length;
  fake.advance(1000);
  assert.equal(connects.length, attempts + 1);
  assert.ok(supervisor.buyRefusal(), 'a new connection alone does not resume buys');
  supervisor.onManagedAccounts(ACCOUNT);
  assert.ok(supervisor.buyRefusal(), 'nor does the account before its reconfirmation ends');
  await flush();
  assert.equal(supervisor.buyRefusal(), null);
});

test('an account list that arrives while the link is down does not authorize the engine, a buy or a close', async t => {
  const { standIn, supervisor, engine, signIn } = engineHarness(t);
  supervisor.start();
  await signIn();
  const { broker, journal } = engine.standIn!;
  const { parent } = await ownedLot(standIn, engine);
  supervisor.onApiError(1100);
  standIn.managedAccounts(ACCOUNT);
  assert.equal(engine.session.isConfirmed(), false, 'Gateway naming the account says nothing about the link to IBKR');
  await assert.rejects(() => broker.open(OPEN, 'during'), /not confirmed/);
  const placed = standIn.placed.length;
  assert.equal((await journal.submitClose(broker, parent, OPEN.instrument, 'AAPL')).state, 'refused');
  await assert.rejects(() => broker.cancel!(parent + 1, 'cancel-during'), /not confirmed/);
  await assert.rejects(() => broker.editStops!(parent, { stopLossRate: 235 }, 'edit-during'), /not confirmed/);
  assert.equal(standIn.placed.length, placed, 'no sale or changed stop went out');
  assert.deepEqual(standIn.cancelled, [], 'the stop and target were left alone');
});

for (const [name, giveUp] of [
  ['Gateway says it lost its socket port', (supervisor: ReturnType<typeof harness>['supervisor']) => supervisor.onApiError(1300)],
  ['a read poisons the connection', (supervisor: ReturnType<typeof harness>['supervisor']) => supervisor.reportReadFailure()],
  ['the supervisor is stopped', (supervisor: ReturnType<typeof harness>['supervisor']) => supervisor.stop()],
] as const) {
  test(`when ${name}, the account is revoked at once, before any disconnect event, and a late account list confirms nothing`, async t => {
    const { standIn, supervisor, engine, signIn } = engineHarness(t);
    supervisor.start();
    await signIn();
    const { broker, journal } = engine.standIn!;
    const { parent } = await ownedLot(standIn, engine);
    const placed = standIn.placed.length;
    giveUp(supervisor);
    assert.equal(engine.session.isConfirmed(), false);
    standIn.managedAccounts(ACCOUNT);
    assert.equal(engine.session.isConfirmed(), false);
    assert.equal((await journal.submitClose(broker, parent, OPEN.instrument, 'AAPL')).state, 'refused');
    await assert.rejects(() => broker.cancel!(parent + 1, 'cancel-after'), /not confirmed/);
    await assert.rejects(() => broker.editStops!(parent, { stopLossRate: 235 }, 'edit-after'), /not confirmed/);
    assert.equal(standIn.placed.length, placed);
    assert.deepEqual(standIn.cancelled, []);
  });
}

test('closing an engine during a reconfirmation stops the supervisor and keeps the stores open until the read ends', async t => {
  let release: (() => void) | null = null;
  let hang = false;
  const { standIn, fake, supervisor, engine, connects } = engineHarness(t, {}, SCRIPT, made => {
    const read = made.gateway.executions;
    made.gateway.executions = async () => { if (hang) await new Promise<void>(resolve => { release = resolve; }); return read(); };
  });
  hang = true;
  supervisor.start();
  standIn.managedAccounts(ACCOUNT); supervisor.onManagedAccounts(ACCOUNT);
  await until(() => release !== null);
  let closed = false;
  const closing = engine.close().then(() => { closed = true; });
  assert.equal(supervisor.status().state, 'stopped');
  for (let i = 0; i < 5; i += 1) await flush();
  assert.equal(closed, false, 'the read it started is still out');
  assert.equal(engine.standIn!.journal.unresolved().length, 0, 'the stores are still open');
  hang = false;
  release!();
  await closing;
  assert.throws(() => engine.standIn!.journal.unresolved(), /not open/);
  const attempts = connects.length;
  fake.advance(10 * MINUTE);
  assert.equal(connects.length, attempts, 'no reconnect runs against the closed engine');
});

test('closing the loop stops its supervisor', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-session-loop-close-'));
  const { supervisor } = harness('2026-12-09T10:00:00');
  const loop = createIbkrPaperLoop({ dataDir: join(dir, 'data-ibkr'), gateway: createGatewayStandIn(SCRIPT).gateway, account: ACCOUNT, clientId: 3, protection: 'verified', clock: pacedClock(), stocks: [{ symbol: 'AAPL', market: 'US' }], supervisor });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  supervisor.start();
  await loop.close();
  assert.equal(supervisor.status().state, 'stopped');
});

for (const [name, change] of [
  ['another permanent id', { permId: 7999 }],
  ['another contract', { conId: 4082345 }],
  ['the other side', { side: 'SLD' as const }],
  ['more shares than ordered', { shares: 5 }],
]) {
  test(`an execution of our own order number with ${name as string} credits no fill`, async t => {
    const { standIn, supervisor, engine, signIn } = engineHarness(t);
    supervisor.start();
    await signIn();
    await engine.standIn!.broker.open(OPEN, 'one');
    const parent = standIn.placed[0].orders[0].orderId;
    const now = new Date().toISOString();
    standIn.state.statuses = [{ orderId: parent, permId: 7100, status: 'Filled', filled: 4, remaining: 0, avgFillPrice: 238.5, ...BUY_ROW }];
    standIn.state.executions = [{ ...execution(parent, 7100, 'BOT', 1, now, '01'), ...(change as object) }, { ...execution(parent, 7100, 'BOT', 1, now, '02'), ...(change as object) }];
    await assert.rejects(() => engine.tick());
    assert.equal(engine.orderFlow.counts().fills, 0);
  });
}

test('a read that times out in an ordinary tick drops the connection; other failures leave it', async t => {
  let failure: Error | null = null;
  const { standIn, fake, supervisor, engine, signIn, connects } = engineHarness(t, {}, SCRIPT, made => {
    const read = made.gateway.executions;
    made.gateway.executions = async (...args: Parameters<typeof read>) => { if (failure) throw failure; return read(...args); };
  });
  supervisor.start();
  await signIn();
  failure = new Error('an unrelated read failure');
  await assert.rejects(() => engine.tick(), /unrelated/);
  assert.equal(supervisor.status().state, 'ready');
  failure = new Error('request timed out');
  await assert.rejects(() => engine.tick(), /timed out/);
  assert.notEqual(supervisor.status().state, 'ready');
  assert.ok(supervisor.buyRefusal());
  const attempts = connects.length;
  fake.advance(1000);
  assert.equal(connects.length, attempts + 1);
  assert.ok(supervisor.buyRefusal());
  // The read still fails on the new connection, so the account naming itself resumes nothing.
  standIn.managedAccounts(ACCOUNT); supervisor.onManagedAccounts(ACCOUNT);
  await flush(); await flush();
  assert.ok(supervisor.buyRefusal());
  failure = null;
  fake.advance(2000);
  await signIn();
  assert.equal(supervisor.buyRefusal(), null);
});

test('once an engine is closed a returning Gateway starts no reconfirmation on it', async t => {
  const { standIn, supervisor, engine, signIn } = engineHarness(t);
  supervisor.start();
  await signIn();
  engine.close();
  const calls = standIn.calls.length;
  supervisor.onApiError(1100); supervisor.onApiError(1102);
  standIn.managedAccounts(ACCOUNT); supervisor.onManagedAccounts(ACCOUNT);
  for (let i = 0; i < 5; i += 1) await flush();
  assert.equal(standIn.calls.length, calls, 'nothing was read through the closed engine');
  assert.notEqual(supervisor.status().state, 'ready');
});

test('stopping the runtime stops its supervisor, so no reconnect runs against closed stores', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-session-runtime-'));
  const standIn = createGatewayStandIn(SCRIPT);
  const { supervisor } = harness('2026-12-09T10:00:00');
  const runtime = createIbkrPaperRuntime({ dataDir: join(dir, 'data-ibkr'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', clock: pacedClock(), supervisor });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  supervisor.start();
  await runtime.stop();
  assert.equal(supervisor.status().state, 'stopped');
});

test('the order number is saved with the intent before the order is dispatched', async t => {
  const { standIn, supervisor, engine, signIn } = engineHarness(t);
  const { broker, journal } = engine.standIn!;
  supervisor.start();
  await signIn();
  let saved: (number | null)[] = [];
  const place = standIn.gateway.place;
  standIn.gateway.place = async () => { saved = journal.unresolved().map(item => item.orderId); throw new Error('process died during the write'); };
  const sent = await journal.submitOpen(broker, OPEN);
  standIn.gateway.place = place;
  assert.deepEqual(saved, [100], 'the row already named its order when the write began');
  assert.equal(sent.state, 'unknown');
});

test('an order that only the completed list shows settles when the journal bound its permanent id, and stays held when it did not', async t => {
  for (const bound of [true, false]) {
    const { standIn, supervisor, engine, signIn } = engineHarness(t);
    const { broker, journal, lots } = engine.standIn!;
    supervisor.start();
    await signIn();
    const place = standIn.gateway.place;
    standIn.gateway.place = async (contract, orders, expect) => { await place(contract, orders, expect); throw new Error('socket reset after the write'); };
    const sent = await journal.submitOpen(broker, OPEN);
    standIn.gateway.place = place;
    assert.equal(sent.state, 'unknown');
    if (bound) lots.addBinding({ account: ACCOUNT, lotId: lots.intents()[0].lotId, clientId: 3, orderId: 100, permId: 7100, contractId: AAPL.conId, side: 'BOT' });
    standIn.state.completed = [{ orderId: 0, completed: true, permId: 7100, status: 'Filled', filled: 4, remaining: 0, avgFillPrice: 238.5, conId: AAPL.conId, account: ACCOUNT, action: 'BUY' }];
    standIn.state.executions = [execution(100, 7100, 'BOT', 4, new Date().toISOString(), '01')];
    if (bound) await engine.tick();
    else await assert.rejects(() => engine.tick(), /not reconciled yet/);
    assert.equal(journal.get(sent.id)!.state, bound ? 'filled' : 'unknown');
    assert.equal(standIn.placed.length, 1, 'nothing was sent again');
  }
});

test('a close whose order only the completed list shows settles when the permanent id was bound, and stays held when it was not', async t => {
  for (const bound of [true, false]) {
    const { standIn, supervisor, engine, signIn } = engineHarness(t);
    const { broker, journal, lots } = engine.standIn!;
    supervisor.start();
    await signIn();
    const { parent } = await ownedLot(standIn, engine);
    const place = standIn.gateway.place;
    standIn.gateway.place = async (contract, orders, expect) => { await place(contract, orders, expect); throw new Error('socket reset after the write'); };
    const closing = await journal.submitClose(broker, parent, OPEN.instrument, 'AAPL');
    standIn.gateway.place = place;
    assert.equal(closing.state, 'unknown');
    const sale = standIn.placed.at(-1)!.orders[0].orderId;
    const sales = lots.intents().find(item => item.side === 'SLD')!;
    if (bound) lots.addBinding({ account: ACCOUNT, lotId: sales.lotId, clientId: 3, orderId: sale, permId: 7200, contractId: AAPL.conId, side: 'SLD' });
    standIn.state.completed = [{ orderId: 0, completed: true, permId: 7200, status: 'Filled', filled: 4, remaining: 0, avgFillPrice: 238.7, conId: AAPL.conId, account: ACCOUNT, action: 'SELL' }];
    standIn.state.executions = [...standIn.state.executions, execution(sale, 7200, 'SLD', 4, new Date().toISOString(), '02')];
    const placed = standIn.placed.length;
    if (bound) await engine.tick();
    else await assert.rejects(() => engine.tick(), /not reconciled yet/);
    assert.equal(journal.get(closing.id)!.state, bound ? 'closed' : 'unknown');
    assert.equal(standIn.placed.length, placed, 'no second sale was sent');
  }
});

test('orders are counted when they are dispatched: a bracket still waiting for its acknowledgement already stops the next buy', async t => {
  const { standIn, supervisor, engine, signIn } = engineHarness(t);
  const { broker } = engine.standIn!;
  supervisor.start();
  await signIn();
  engine.orderFlow.recordFill('seen-fill', Date.now());
  engine.orderFlow.recordOrders(9);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered = 0;
  const place = standIn.gateway.place;
  standIn.gateway.place = async (contract, orders, expect) => { entered += 1; await gate; return place(contract, orders, expect); };
  const first = broker.open(OPEN, 'first');
  await until(() => entered === 1);
  assert.equal(engine.orderFlow.counts().orders, 12, 'counted at dispatch, before the acknowledgement');
  await assert.rejects(() => broker.open(OPEN, 'second'), /order-to-fill ratio is 12\.0/);
  release();
  await first;
  assert.equal(standIn.placed.length, 1);
});

test('executions with an unusable time, a foreign order or no shares credit no fill; a valid one credits exactly one', async t => {
  const { standIn, supervisor, engine, signIn } = engineHarness(t);
  const { broker } = engine.standIn!;
  supervisor.start();
  await signIn();
  await broker.open(OPEN, 'one');
  const parent = standIn.placed[0].orders[0].orderId;
  const now = new Date().toISOString();
  standIn.state.statuses = [{ orderId: parent, permId: 7100, status: 'Filled', filled: 4, remaining: 0, avgFillPrice: 238.5, ...BUY_ROW }];
  const conflicting = [execution(parent, 7100, 'BOT', 4, now, '05'), execution(parent, 7100, 'BOT', 3, now, '05')];
  standIn.state.executions = conflicting;
  await assert.rejects(() => engine.tick(), /different content/);
  assert.equal(engine.orderFlow.counts().fills, 0, 'two reports under one execution id that disagree credit nothing');
  standIn.state.executions = [execution(parent, 7100, 'BOT', 4, 'not a time', '01'), execution(parent, 7100, 'BOT', 0, now, '02'), execution(parent + 50, 7150, 'BOT', 4, now, '03')];
  await assert.rejects(() => engine.tick(), /Invalid recorded execution/);
  assert.equal(engine.orderFlow.counts().fills, 0);
  standIn.state.executions = [execution(parent, 7100, 'BOT', 4, now, '04')];
  await engine.tick();
  assert.equal(engine.orderFlow.counts().fills, 1);
});

test('a close of a real lot still goes out while the ratio holds buys', async t => {
  const { standIn, supervisor, engine, signIn } = engineHarness(t);
  const { broker, journal } = engine.standIn!;
  supervisor.start();
  await signIn();
  const { parent } = await ownedLot(standIn, engine);
  engine.orderFlow.recordOrders(40);
  await assert.rejects(() => broker.open(OPEN, 'more'), /buys are paused/);
  const closing = await journal.submitClose(broker, parent, OPEN.instrument, 'AAPL');
  assert.equal(closing.state, 'accepted');
  assert.equal(standIn.placed.at(-1)!.orders[0].action, 'SELL');
});

for (const [name, begin, refusal] of [
  ['the link to IBKR is lost', (supervisor: ReturnType<typeof harness>['supervisor']) => supervisor.onApiError(1100), /not confirmed|connection changed/],
  ['the order-to-fill ratio crosses ten', (_: unknown, engine: ReturnType<typeof createIbkrPaperEngine>) => { engine.orderFlow.recordOrders(11); }, /buys are paused/],
] as const) {
  test(`a buy is refused when ${name} at the queued write itself, after the order number is taken, and no half-saved intent is left`, async t => {
    const { standIn, supervisor, engine, signIn } = engineHarness(t);
    const { broker, lots } = engine.standIn!;
    supervisor.start();
    await signIn();
    // The broker calls this inside the paced request, after the lot intents are saved and immediately before the write.
    const atWrite = (orderId?: number) => { assert.equal(orderId, 100); assert.equal(lots.intents().length, 3); begin(supervisor, engine); };
    await assert.rejects(() => broker.open(OPEN, 'late', atWrite), (error: unknown) => error instanceof NotSentError && refusal.test(error.message));
    assert.equal(standIn.placed.length, 0);
    assert.deepEqual(lots.intents(), []);
  });
}

for (const name of ['buy', 'sale', 'cancel'] as const) {
  test(`the caller's last check runs again after the order count is saved, so a ${name} it then refuses is not sent`, async t => {
    let halted = false;
    let armed = false;
    const monitor = createOrderFlowMonitor();
    // The halt arrives while the count is being written to disk, after the first check passed.
    const orderFlow = { ...monitor, recordOrders: (count: number, ids?: readonly number[]) => { const release = monitor.recordOrders(count, ids); if (armed && (name === 'cancel' || ids !== undefined)) halted = true; return release; } };
    const { standIn, supervisor, engine, signIn } = engineHarness(t, { orderFlow });
    supervisor.start();
    await signIn();
    const { broker, lots } = engine.standIn!;
    const { parent } = name === 'buy' ? { parent: 0 } : await ownedLot(standIn, engine);
    const check = () => { if (halted) throw new NotSentError('halted'); };
    const placed = standIn.placed.length;
    const intents = lots.intents();
    armed = true;
    const send = name === 'buy' ? () => broker.open(OPEN, 'late', check) : name === 'sale' ? () => broker.close(parent, OPEN.instrument, 'late', check) : () => broker.cancel!(parent + 1, 'late', check);
    await assert.rejects(send, /halted/);
    assert.equal(standIn.placed.length, placed);
    if (name === 'cancel') assert.deepEqual(standIn.cancelled, []);
    if (name === 'buy') assert.deepEqual(lots.intents(), intents);
    if (name === 'sale') assert.equal(lots.intents().filter(item => item.role === 'sale').length, 0);
  });
}

test('an order number that cannot be saved refuses the order: nothing is sent and nothing is left unknown', async t => {
  const { standIn, supervisor, engine, signIn, dir } = engineHarness(t);
  const { broker, journal } = engine.standIn!;
  supervisor.start();
  await signIn();
  const db = new DatabaseSync(join(dir, 'data-ibkr', 'orders.sqlite'));
  db.exec("CREATE TRIGGER no_number BEFORE UPDATE ON intents WHEN NEW.state = 'saved' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  db.close();
  const sent = await journal.submitOpen(broker, OPEN);
  assert.deepEqual([sent.state, standIn.placed.length, journal.unresolved().length], ['refused', 0, 0]);
});

test('a close whose link is lost at the queued write is not sent', async t => {
  const { standIn, supervisor, engine, signIn } = engineHarness(t);
  const { broker } = engine.standIn!;
  supervisor.start();
  await signIn();
  const { parent } = await ownedLot(standIn, engine);
  const placed = standIn.placed.length;
  await assert.rejects(() => broker.close(parent, OPEN.instrument, 'late', () => { supervisor.onApiError(1100); }), /not confirmed|stale|connection/i);
  assert.equal(standIn.placed.length, placed);
});

test('a restarted engine keeps the rolling window: the pause stands, and a later fill of an earlier order is still credited', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-session-restart-'));
  const standIn = createGatewayStandIn(SCRIPT);
  const open = () => createIbkrPaperEngine({ dataDir: join(dir, 'data-ibkr'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', protection: 'verified', clock: pacedClock() });
  let engine = open();
  t.after(() => { engine.close(); rmSync(dir, { recursive: true, force: true }); });
  standIn.managedAccounts(ACCOUNT);
  for (const note of ['one', 'two', 'three', 'four']) await engine.standIn!.broker.open(OPEN, note);
  assert.ok(engine.orderFlow.buyRefusal(), 'twelve messages and no fill');
  engine.close();
  engine = open();
  standIn.managedAccounts(ACCOUNT);
  assert.equal(engine.orderFlow.counts().orders, 12);
  await assert.rejects(() => engine.standIn!.broker.open(OPEN, 'five'), /buys are paused/);
  const parent = standIn.placed[0].orders[0].orderId;
  standIn.state.statuses = [{ orderId: parent, permId: 7100, status: 'Filled', filled: 4, remaining: 0, avgFillPrice: 238.5, ...BUY_ROW }];
  standIn.state.executions = [execution(parent, 7100, 'BOT', 4, new Date().toISOString(), '06')];
  await engine.tick();
  assert.equal(engine.orderFlow.counts().fills, 1);
});

for (const owner of ['engine', 'loop'] as const) {
  for (const [change, alter] of [
    ['another fill identity', ([id, at]: [string, number]): [string, number] => [id.replace(/\.01$/, '.02'), at]],
    ['another fill time', ([id, at]: [string, number]): [string, number] => [id, at - 1000]],
  ] as const) {
    test(`a restarted ${owner} whose window names ${change} than its ledger holds buys instead of counting the fill twice`, async t => {
      const dir = mkdtempSync(join(tmpdir(), 'ibkr-session-replay-'));
      const standIn = createGatewayStandIn(SCRIPT);
      const open = () => {
        const options = { dataDir: join(dir, 'data-ibkr'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, protection: 'verified' as const, clock: pacedClock() };
        if (owner === 'engine') {
          const engine = createIbkrPaperEngine({ ...options, baseCurrency: 'USD' });
          return { orderFlow: engine.orderFlow, broker: engine.standIn!.broker, read: () => engine.tick(), close: () => engine.close() };
        }
        const loop = createIbkrPaperLoop({ ...options, stocks: [{ symbol: 'AAPL', market: 'US' }] });
        return { orderFlow: loop.orderFlow, broker: loop.broker, read: () => loop.reconfirm(), close: () => loop.close() };
      };
      let running = open();
      t.after(async () => { await running.close(); rmSync(dir, { recursive: true, force: true }); });
      standIn.managedAccounts(ACCOUNT);
      await running.broker.open(OPEN, 'one');
      const parent = standIn.placed[0].orders[0].orderId;
      standIn.state.statuses = [{ orderId: parent, permId: 7100, status: 'Filled', filled: 4, remaining: 0, avgFillPrice: 238.5, ...BUY_ROW }];
      standIn.state.executions = [execution(parent, 7100, 'BOT', 4, new Date().toISOString(), '06')];
      await running.read();
      assert.equal(running.orderFlow.counts().fills, 1);
      await running.close();
      // An untouched window restores as it was, so only the alteration can be what is refused.
      running = open();
      assert.equal(running.orderFlow.buyRefusal(), null);
      assert.equal(running.orderFlow.counts().fills, 1);
      await running.close();
      const file = join(dir, 'data-ibkr', `order-flow-${ACCOUNT}-3.json`);
      const window = JSON.parse(readFileSync(file, 'utf8'));
      writeFileSync(file, JSON.stringify({ ...window, fills: window.fills.map(alter) }));
      running = open();
      assert.match(running.orderFlow.buyRefusal() ?? '', /could not be read or saved/);
      standIn.managedAccounts(ACCOUNT);
      await running.read();
      // The placements went with the unreadable window, so the real fill reported again earns nothing either.
      assert.equal(running.orderFlow.counts().fills, 0);
      assert.match(running.orderFlow.buyRefusal() ?? '', /could not be read or saved/);
    });
  }
}

test('a window file that cannot be read holds buys instead of starting an empty window', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-session-window-'));
  writeFileSync(join(dir, `order-flow-${ACCOUNT}-3.json`), '{"orders":[');
  const engine = createIbkrPaperEngine({ dataDir: dir, gateway: createGatewayStandIn(SCRIPT).gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD' });
  t.after(() => { engine.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.match(engine.orderFlow.buyRefusal() ?? '', /buys are paused/);
});

// The count is saved to disk between the first check and the send; each case moves something in that gap.
for (const owner of ['engine', 'loop'] as const) {
  for (const moved of ['a fill ages out of the window', 'the caller\'s last check loses the link'] as const) {
    test(`an ${owner} buy is refused when ${moved} while its order count is saved, and nothing of it is kept`, async t => {
      let now = Date.parse('2026-12-09T15:00:00Z');
      let armed = false;
      let saved = false;
      const monitor = createOrderFlowMonitor({ now: () => now });
      const orderFlow = { ...monitor, recordOrders: (count: number, ids?: readonly number[]) => {
        const release = monitor.recordOrders(count, ids);
        if (armed && ids !== undefined) { saved = true; if (moved === 'a fill ages out of the window') now += 2_000; }
        return release;
      } };
      // Twelve messages over two fills is six per fill; with the older fill gone it is twelve.
      monitor.recordFill('older', now - 86_400_000 + 1_000);
      monitor.recordFill('newer', now);
      monitor.recordOrders(12);
      const dir = mkdtempSync(join(tmpdir(), 'ibkr-session-gap-'));
      const standIn = createGatewayStandIn(SCRIPT);
      const { supervisor } = harness('2026-12-09T10:00:00');
      const options = { dataDir: join(dir, 'data-ibkr'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, protection: 'verified' as const, clock: pacedClock(), supervisor, orderFlow };
      const engine = owner === 'engine' ? createIbkrPaperEngine({ ...options, baseCurrency: 'USD' }) : null;
      const loop = owner === 'loop' ? createIbkrPaperLoop({ ...options, stocks: [{ symbol: 'AAPL', market: 'US' }] }) : null;
      t.after(async () => { await (engine ?? loop)!.close(); rmSync(dir, { recursive: true, force: true }); });
      supervisor.start();
      standIn.managedAccounts(ACCOUNT); supervisor.onManagedAccounts(ACCOUNT);
      await until(() => supervisor.status().state === 'ready');
      const broker = engine ? engine.standIn!.broker : loop!.broker;
      armed = true;
      const check = () => { if (saved && moved !== 'a fill ages out of the window') supervisor.onApiError(1100); };
      await assert.rejects(() => broker.open(OPEN, 'late', check), (error: unknown) => error instanceof NotSentError && (moved === 'a fill ages out of the window' ? /12\.0, above 10/ : /connection changed|not confirmed/).test(error.message));
      assert.equal(saved, true);
      assert.equal(standIn.placed.length, 0);
      assert.equal(monitor.counts().orders, 12);
      const lots = openRecordedJournal(join(dir, 'data-ibkr', 'lots.sqlite'));
      assert.deepEqual(lots.intents(), []);
      lots.close();
    });
  }
}

for (const name of ['sale', 'cancel'] as const) {
  test(`a ${name} is not sent when the caller's last check loses the link while its order count is saved`, async t => {
    let armed = false;
    let saved = false;
    const monitor = createOrderFlowMonitor();
    const orderFlow = { ...monitor, recordOrders: (count: number, ids?: readonly number[]) => { const release = monitor.recordOrders(count, ids); if (armed && (name === 'cancel' || ids !== undefined)) saved = true; return release; } };
    const { standIn, supervisor, engine, signIn } = engineHarness(t, { orderFlow });
    supervisor.start();
    await signIn();
    const { broker } = engine.standIn!;
    const { parent } = await ownedLot(standIn, engine);
    const placed = standIn.placed.length;
    const check = () => { if (saved) supervisor.onApiError(1100); };
    armed = true;
    await assert.rejects(name === 'sale' ? () => broker.close(parent, OPEN.instrument, 'late', check) : () => broker.cancel!(parent + 1, 'late', check), (error: unknown) => error instanceof NotSentError && /connection changed|not confirmed/.test(error.message));
    assert.equal(saved, true);
    assert.equal(standIn.placed.length, placed);
    // A close ends the target and then the stop before it sizes the sale; the refused write is the sale alone, so
    // the lot is left with neither and is recorded as unprotected.
    assert.deepEqual(standIn.cancelled, name === 'sale' ? [parent + 2, parent + 1] : []);
    assert.equal(engine.standIn!.lots.intents().filter(item => item.role === 'sale').length, 0);
    assert.deepEqual(engine.unprotected().map(item => item.positionId), name === 'sale' ? [parent] : []);
    if (name === 'sale') assert.match(engine.unprotected()[0].reason, /sent no sale: .*connection changed/);
  });
}

for (const owner of ['engine', 'loop'] as const) {
  test(`an unsaved ${owner} count holds its own account only, and still does after another account used the folder`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'ibkr-session-hold-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const standIn = createGatewayStandIn(SCRIPT);
    const open = (account: string) => {
      const options = { dataDir: join(dir, 'data-ibkr'), gateway: standIn.gateway, account, clientId: 3, protection: 'verified' as const, clock: pacedClock() };
      return owner === 'engine' ? createIbkrPaperEngine({ ...options, baseCurrency: 'USD' }) : createIbkrPaperLoop({ ...options, stocks: [{ symbol: 'AAPL', market: 'US' }] });
    };
    let running = open(ACCOUNT);
    running.orderFlow.recordOrders(10);
    const tmp = join(dir, 'data-ibkr', `order-flow-${ACCOUNT}-3.json.tmp`);
    mkdirSync(tmp);
    running.orderFlow.recordOrders(1);
    await running.close();
    rmdirSync(tmp);
    running = open('DU7654321');
    assert.equal(running.orderFlow.buyRefusal(), null);
    await running.close();
    running = open(ACCOUNT);
    assert.match(running.orderFlow.buyRefusal() ?? '', /could not be read or saved/);
    await running.close();
  });
}

for (const [damage, saved] of [
  ['fill identities that are not text', { fills: [[null, 0], [false, 0]] }],
  ['an empty fill identity', { fills: [['', 0]] }],
  ['a fill entry with too many parts', { fills: [['a', 0, 0]] }],
  ['an order number that is not one', { placed: [[null, 0]] }],
] as const) {
  test(`a window file with ${damage} is treated as unreadable and holds buys`, t => {
    const dir = mkdtempSync(join(tmpdir(), 'ibkr-session-window-'));
    // The times are now's, so only the damaged identity can be what is refused.
    const now = Date.now();
    const timed = Object.fromEntries(Object.entries(saved).map(([key, entries]) => [key, entries.map(([id, , ...rest]) => [id, now, ...rest])]));
    writeFileSync(join(dir, `order-flow-${ACCOUNT}-3.json`), JSON.stringify({ orders: Array(12).fill(now), fills: [], placed: [], heldUntil: 0, ...timed }));
    const engine = createIbkrPaperEngine({ dataDir: dir, gateway: createGatewayStandIn(SCRIPT).gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD' });
    t.after(() => { engine.close(); rmSync(dir, { recursive: true, force: true }); });
    assert.match(engine.orderFlow.buyRefusal() ?? '', /could not be read or saved/);
  });
}

test('a restarted trading loop keeps the rolling window too', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-session-loop-restart-'));
  const standIn = createGatewayStandIn(SCRIPT);
  const open = () => createIbkrPaperLoop({ dataDir: join(dir, 'data-ibkr'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, protection: 'verified', clock: pacedClock(), stocks: [{ symbol: 'AAPL', market: 'US' }] });
  let loop = open();
  t.after(async () => { await loop.close(); rmSync(dir, { recursive: true, force: true }); });
  loop.orderFlow.recordOrders(11);
  await loop.close();
  loop = open();
  assert.equal(loop.orderFlow.counts().orders, 11);
  assert.ok(loop.orderFlow.buyRefusal());
});

test('a runtime whose reconfirming tick ends without current readings keeps buys refused', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-session-readings-'));
  const standIn = createGatewayStandIn({ ...SCRIPT, summary: [] });
  const { supervisor } = harness('2026-12-09T10:00:00');
  const runtime = createIbkrPaperRuntime({ dataDir: join(dir, 'data-ibkr'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', clock: pacedClock(), supervisor });
  t.after(async () => { await runtime.stop(); rmSync(dir, { recursive: true, force: true }); });
  supervisor.start();
  standIn.managedAccounts(ACCOUNT); supervisor.onManagedAccounts(ACCOUNT);
  await until(() => runtime.status().error !== null);
  for (let i = 0; i < 5; i += 1) await flush();
  assert.match(runtime.status().error ?? '', /cash is not readable/);
  assert.equal(runtime.status().connection, 'unconfirmed', 'the failed attempt gave up the account, so the status says so');
  assert.notEqual(supervisor.status().state, 'ready');
  assert.ok(supervisor.buyRefusal());
});
