import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGatewayStandIn } from './gateway-stand-in.ts';
import { createIbkrPaperEngine } from './paper-engine.ts';
import { createIbkrPaperLoop } from './paper-loop.ts';
import { createSessionSupervisor, SIGN_IN_NOTICE } from './session-supervisor.ts';
import { createFakeScheduler } from './session-test-kit.ts';
import type { OpenOrder } from '../../adapter.ts';
import { ibkrKey } from './venue.ts';

// Source: the AGT-260 brief: reconnect with backoff, survive the daily auto-restart, detect the weekly Monday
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
  supervisor.onLinkLost(() => { revoked += 1; });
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
  const { fake, supervisor } = harness('2026-12-09T10:00:00');
  const engine = createIbkrPaperEngine({ dataDir: join(dir, 'data-ibkr'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', protection: 'verified', clock: pacedClock(), supervisor, ...extra });
  t.after(() => { engine.close(); rmSync(dir, { recursive: true, force: true }); });
  const signIn = async () => { standIn.managedAccounts(ACCOUNT); supervisor.onManagedAccounts(ACCOUNT); await until(() => supervisor.status().state === 'ready'); };
  return { standIn, fake, supervisor, engine, signIn };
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
  await assert.rejects(() => engine.settle(), /open orders could not be read/);
  unreadable = false;
  fake.advance(5000);
  standIn.managedAccounts(ACCOUNT); supervisor.onManagedAccounts(ACCOUNT);
  await until(() => supervisor.status().state === 'ready');
  assert.equal(standIn.placed.length, 1, 'nothing was sent again');
});

test('a buy is refused when a link-loss message arrives after admission and before the paced write, and nothing is placed', async t => {
  let lapse: (() => void) | null = null;
  const { standIn, supervisor, engine, signIn } = engineHarness(t, {}, { ...SCRIPT, afterCall: call => { if (call === 'nextOrderId') lapse?.(); } });
  const { broker, journal } = engine.standIn!;
  supervisor.start();
  await signIn();
  lapse = () => { lapse = null; supervisor.onApiError(1100); };
  const result = await journal.submitOpen(broker, OPEN);
  assert.deepEqual([result.state, standIn.placed.length], ['refused', 0], JSON.stringify(result));
  assert.ok(supervisor.buyRefusal());
  assert.equal(engine.session.isConfirmed(), false, 'the link loss also revoked the account this engine had confirmed');
});

test('a buy is refused when the order-to-fill ratio crosses ten after admission and before the paced write', async t => {
  let lapse: (() => void) | null = null;
  const { standIn, supervisor, engine, signIn } = engineHarness(t, {}, { ...SCRIPT, afterCall: call => { if (call === 'nextOrderId') lapse?.(); } });
  const { broker, journal } = engine.standIn!;
  supervisor.start();
  await signIn();
  lapse = () => { lapse = null; engine.orderFlow.recordOrders(11); };
  const result = await journal.submitOpen(broker, OPEN);
  assert.deepEqual([result.state, standIn.placed.length], ['refused', 0], JSON.stringify(result));
});

test('real buys and closes drive the order-to-fill ratio: the fifth buy is refused above ten orders per fill and a close still goes out', async t => {
  const { standIn, supervisor, engine, signIn } = engineHarness(t);
  const { broker } = engine.standIn!;
  supervisor.start();
  await signIn();
  // Each bracket is three orders; one fill is on record.
  engine.orderFlow.recordFill('seen-fill');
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
  await assert.rejects(() => loop.broker.open(OPEN, 'three'), /buys are paused/);
  assert.equal(standIn.placed.length, 1);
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
