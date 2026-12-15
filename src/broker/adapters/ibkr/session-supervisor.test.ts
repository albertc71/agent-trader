import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGatewayStandIn } from './gateway-stand-in.ts';
import { createIbkrPaperEngine } from './paper-engine.ts';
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
function harness(start: string, extra: { reconfirm?: () => Promise<void> } = {}) {
  const fake = createFakeScheduler(Date.parse(start));
  const connects: number[] = [];
  const gateway = { refusing: false };
  const supervisor = createSessionSupervisor({ transport: { connect: () => { connects.push(fake.now()); if (gateway.refusing) supervisor.onConnectFailed(); }, disconnect() {}, }, expectedAccount: ACCOUNT, scheduler: fake.scheduler, log: line => logs.push(line), ...extra });
  return { fake, connects, supervisor, gateway };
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

test('Gateway not signed in at start: the notice shows at once, retries go on, and signing in clears it after reconfirmation', async () => {
  const { fake, supervisor } = harness('2026-12-09T10:00:00');
  supervisor.start();
  supervisor.onConnectFailed();
  assert.deepEqual({ state: supervisor.status().state, notice: supervisor.status().notice, reason: supervisor.status().reason }, { state: 'sign-in-required', notice: SIGN_IN_NOTICE, reason: 'not-signed-in' });
  assert.equal(supervisor.buyRefusal(), SIGN_IN_NOTICE);
  fake.advance(2000); supervisor.onConnectFailed(); fake.advance(5000);
  assert.equal(supervisor.status().state, 'sign-in-required', 'it keeps knocking until the operator has signed in by hand');
  supervisor.onManagedAccounts(ACCOUNT);
  assert.equal(supervisor.status().notice, null);
  await flush();
  assert.equal(supervisor.status().state, 'ready');
});

test('weekly re-authentication: an outage that began on Monday and outlasts a restart is labelled as the weekly sign-in', () => {
  // 14 December 2026 is a Monday; 9 December is a Wednesday.
  for (const [start, reason] of [['2026-12-14T00:30:00', 'weekly-reauthentication'], ['2026-12-09T00:30:00', 'session-lost']] as const) {
    const { fake, supervisor } = harness(start);
    supervisor.start(); supervisor.onManagedAccounts(ACCOUNT);
    return (async () => {
      await flush();
      supervisor.onDisconnected();
      for (let i = 0; i < 10; i++) { fake.advance(MINUTE); supervisor.onConnectFailed(); }
      assert.equal(supervisor.status().notice, null, 'ten minutes is still a restart');
      for (let i = 0; i < 10; i++) { fake.advance(MINUTE); supervisor.onConnectFailed(); }
      assert.deepEqual({ state: supervisor.status().state, notice: supervisor.status().notice, reason: supervisor.status().reason }, { state: 'sign-in-required', notice: SIGN_IN_NOTICE, reason });
    })();
  }
});

test('the notice appears at the end of the grace even when no attempt happens to fail then', async () => {
  const { fake, supervisor } = harness('2026-12-14T09:00:00');
  supervisor.start(); supervisor.onManagedAccounts(ACCOUNT); await flush();
  supervisor.onDisconnected();
  supervisor.onApiError(1100);
  fake.advance(16 * MINUTE);
  assert.equal(supervisor.status().reason, 'weekly-reauthentication');
  assert.equal(supervisor.buyRefusal(), SIGN_IN_NOTICE);
});

test('a connection that never names its account is dropped and retried', () => {
  const { fake, connects, supervisor } = harness('2026-12-09T10:00:00');
  supervisor.start(); supervisor.onManagedAccounts('x'.repeat(0) + ACCOUNT);
  supervisor.onDisconnected();
  const attemptsBefore = connects.length;
  fake.advance(1000);
  assert.equal(connects.length, attemptsBefore + 1);
  fake.advance(15_000);
  assert.equal(supervisor.status().state === 'restarting' || supervisor.status().state === 'connecting', true);
  assert.ok(supervisor.buyRefusal());
  fake.advance(2000);
  assert.equal(connects.length >= attemptsBefore + 2, true, 'the silent attempt timed out and the next one started');
});

test('another account on the connection needs a sign-in with the bot\'s own username', () => {
  const { supervisor } = harness('2026-12-09T10:00:00');
  supervisor.start();
  supervisor.onManagedAccounts('DU7654321');
  assert.deepEqual({ notice: supervisor.status().notice, reason: supervisor.status().reason }, { notice: SIGN_IN_NOTICE, reason: 'wrong-account' });
  supervisor.onManagedAccounts('DU1234567,DU7654321');
  assert.equal(supervisor.status().state, 'sign-in-required');
});

test('when reconfirmation cannot finish, buys stay refused and it is tried again after a wait', async () => {
  let attempts = 0;
  const { fake, supervisor } = harness('2026-12-09T10:00:00', { reconfirm: async () => { attempts += 1; if (attempts < 3) throw new Error('lookup failed'); } });
  supervisor.start(); supervisor.onManagedAccounts(ACCOUNT); await flush();
  assert.equal(supervisor.status().state, 'reconfirming');
  assert.ok(supervisor.buyRefusal());
  fake.advance(5000); await flush(); fake.advance(20_000); await flush();
  assert.equal(attempts, 3);
  assert.equal(supervisor.buyRefusal(), null);
});

test('a link lost between Gateway and IBKR holds buys until it is restored and reconfirmed, then resumes', async () => {
  const { supervisor } = harness('2026-12-09T10:00:00');
  supervisor.start(); supervisor.onManagedAccounts(ACCOUNT); await flush();
  supervisor.onApiError(1100);
  assert.ok(supervisor.buyRefusal());
  supervisor.onApiError(1102);
  assert.match(supervisor.buyRefusal()!, /reconfirming/);
  await flush();
  assert.equal(supervisor.buyRefusal(), null);
});

test('a stopped supervisor refuses buys', async () => {
  const { supervisor } = harness('2026-12-09T10:00:00');
  supervisor.start(); supervisor.onManagedAccounts(ACCOUNT); await flush();
  supervisor.stop();
  assert.ok(supervisor.buyRefusal());
});

const OPEN: OpenOrder = { symbol: 'AAPL', instrument: ibkrKey(265598), units: 4, limitRate: 238.5, stopLossRate: 233.74, takeProfitRate: 248.05 };

test('through a drop: resting stops are neither cancelled nor resent, the journal is settled by lookup, and buys resume only after that', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-session-'));
  const standIn = createGatewayStandIn({ contracts: [{ conId: 265598, symbol: 'AAPL', currency: 'USD', exchange: 'SMART' }], accountValues: [{ tag: 'TradingType-S', value: 'STKNOPT', currency: '' }], summary: [{ tag: 'TotalCashValue', value: '90000.00', currency: 'USD' }, { tag: 'NetLiquidation', value: '100000.00', currency: 'USD' }] });
  const { fake, supervisor } = harness('2026-12-09T10:00:00');
  // The engine's request pacing runs on this clock, so no wait depends on real timers.
  let paced = 0;
  const clock = { now: () => paced, sleep: async (ms: number) => { paced += ms; } };
  let released: (() => void) | null = null;
  supervisor.bind({ reconfirm: async () => { await new Promise<void>(resolve => { released = resolve; }); await engine.tick(); } });
  const engine = createIbkrPaperEngine({ dataDir: join(dir, 'data-ibkr'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', protection: 'verified', clock, buyGates: [() => supervisor.buyRefusal()] });
  t.after(() => { engine.close(); rmSync(dir, { recursive: true, force: true }); });
  const broker = engine.standIn!.broker;
  supervisor.start();
  standIn.managedAccounts(ACCOUNT); supervisor.onManagedAccounts(ACCOUNT);
  await flush(); released!();
  await until(() => supervisor.status().state === 'ready');
  const first = await broker.open(OPEN, 'one');
  assert.equal(standIn.placed.length, 1);
  assert.equal(standIn.placed[0].orders.length, 3, 'the buy went out with its stop and target resting at the broker');

  standIn.disconnect(); supervisor.onDisconnected();
  await assert.rejects(() => broker.open(OPEN, 'two'), /not confirmed|not confirmed on this connection/);
  fake.advance(2000);
  standIn.managedAccounts(ACCOUNT); supervisor.onManagedAccounts(ACCOUNT);
  await flush();
  assert.equal(supervisor.status().state, 'reconfirming');
  await assert.rejects(() => broker.open(OPEN, 'three'), /reconfirming/);
  const callsBefore = standIn.calls.length;
  released!();
  await until(() => supervisor.status().state === 'ready');
  assert.ok(standIn.calls.slice(callsBefore).includes('openOrderStatuses'), 'the unresolved order was looked up');
  assert.equal(standIn.placed.length, 1, 'nothing was sent again');
  assert.deepEqual(standIn.cancelled, [], 'the protective orders were not touched');
  await broker.open(OPEN, 'four');
  assert.equal(standIn.placed.length, 2);
  assert.equal(first.orderId, 100);
});

test('eligibility reports no buy while a gate holds it, and closes are unaffected', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-session-gate-'));
  const standIn = createGatewayStandIn({ contracts: [{ conId: 265598, symbol: 'AAPL', currency: 'USD', exchange: 'SMART' }], accountValues: [{ tag: 'TradingType-S', value: 'STKNOPT', currency: '' }] });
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
});
