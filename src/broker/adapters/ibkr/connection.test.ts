import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGatewayConnection } from './connection.ts';
import type { IbApiConstructor } from './connection.ts';
import type { SessionState } from './session-supervisor.ts';
import { createTwsStandInServer } from './tws-stand-in-server.ts';

// Source: the approved session rules (docs/ibkr-gateway-session.md): reconnect with backoff, survive IB Gateway's daily auto-restart, detect the weekly
// re-authentication, and test against a stand-in TCP server replaying documented TWS frames. The client below is
// the real @stoqey/ib SDK over a real loopback socket; only Gateway itself is scripted.
const ACCOUNT = 'DU1234567';
// The SDK's configuration module reads a .env file from the working folder and IB* variables at load, so it
// is loaded from an empty folder with those variables removed, then the working folder and variables return.
const sdk = await (async () => {
  const folder = mkdtempSync(join(tmpdir(), 'ibkr-sdk-load-'));
  const cwd = process.cwd();
  const saved = Object.entries(process.env).filter(([name]) => /^(IB|TWS)/i.test(name));
  for (const [name] of saved) delete process.env[name];
  process.chdir(folder);
  try { return await import('@stoqey/ib'); } finally {
    process.chdir(cwd);
    for (const [name, value] of saved) process.env[name] = value;
    rmSync(folder, { recursive: true, force: true });
  }
})();
// The connection is made for a paper port, as the engine does; the stand-in listens on an ordinary loopback
// port, so the SDK object is pointed there when it is built. Production code has no such redirect.
let standInPort = 0;
class RedirectedApi extends sdk.IBApi { constructor(options: { host: string; port: number; clientId: number }) { super({ ...options, port: standInPort }); } }
const Api = RedirectedApi as unknown as IbApiConstructor;

async function until(check: () => boolean, what: string, limitMs = 8000) {
  const end = Date.now() + limitMs;
  while (!check()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', () => resolve()));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  return port;
}

function connect(t: { after(fn: () => unknown): void }, port: number, extra: Partial<Parameters<typeof createGatewayConnection>[1]> = {}) {
  const states: SessionState[] = [];
  standInPort = port;
  const connection = createGatewayConnection(Api, { port: 4002, mode: { mode: 'paper' }, clientId: 7, account: ACCOUNT, baseDelayMs: 20, maxDelayMs: 80, handshakeTimeoutMs: 400, reconfirm: async () => {}, ...extra });
  connection.supervisor.onChange(() => { const state = connection.supervisor.status().state; if (states.at(-1) !== state) states.push(state); });
  t.after(() => connection.supervisor.stop());
  return { ...connection, states };
}

test('the real SDK connects to the stand-in, confirms the account and reads the order id Gateway announced', async t => {
  const server = createTwsStandInServer({ account: ACCOUNT, nextValidId: 4242 });
  const port = await server.listen();
  t.after(() => server.stop());
  const { gateway, supervisor } = connect(t, port);
  supervisor.start();
  await until(() => supervisor.status().state === 'ready', 'ready');
  assert.equal(await gateway.managedAccounts(), ACCOUNT);
  assert.equal(await gateway.nextOrderId(), 4242);
  assert.equal(supervisor.buyRefusal(), null);
  // startApi (71) carried this client's id; the greeting itself is not a framed message.
  assert.deepEqual(server.received.find(fields => fields[0] === '71')?.slice(0, 3), ['71', '2', '7']);
});

test('Gateway\'s daily restart: the socket is cut, attempts are refused while it is away, and the session comes back by itself', async t => {
  const server = createTwsStandInServer({ account: ACCOUNT });
  const port = await server.listen();
  t.after(() => server.stop());
  const { supervisor, states } = connect(t, port);
  supervisor.start();
  await until(() => supervisor.status().state === 'ready', 'first ready');
  await server.stop();
  await until(() => supervisor.status().state === 'restarting', 'restarting');
  assert.ok(supervisor.buyRefusal(), 'buys are refused while Gateway is away');
  await until(() => supervisor.status().attempts >= 3, 'three refused attempts');
  assert.equal(supervisor.status().notice, null, 'a restart inside the grace is not a sign-in');
  await server.listen(port);
  await until(() => supervisor.status().state === 'ready', 'ready again');
  assert.equal(supervisor.buyRefusal(), null);
  assert.deepEqual(states, ['connecting', 'reconfirming', 'ready', 'restarting', 'reconfirming', 'ready']);
});

test('Gateway needing its sign-in: nothing listens at start, the notice shows, and the session returns once the operator signs in', async t => {
  const port = await freePort();
  const { supervisor } = connect(t, port);
  supervisor.start();
  await until(() => supervisor.status().notice !== null, 'the notice');
  assert.deepEqual({ notice: supervisor.status().notice, reason: supervisor.status().reason }, { notice: 'Sign in to IB Gateway', reason: 'not-signed-in' });
  assert.equal(supervisor.buyRefusal(), 'Sign in to IB Gateway');
  // The operator signs in by hand: Gateway's API port opens. Nothing here sends a credential.
  const server = createTwsStandInServer({ account: ACCOUNT });
  await server.listen(port);
  t.after(() => server.stop());
  await until(() => supervisor.status().state === 'ready', 'ready after sign-in');
  assert.equal(supervisor.status().notice, null);
  assert.equal(server.received.some(fields => /password|user/i.test(fields.join(' '))), false);
});

test('an open port that never speaks is dropped after the handshake timeout and tried again', async t => {
  const server = createTwsStandInServer({ account: ACCOUNT, silent: true });
  const port = await server.listen();
  t.after(() => server.stop());
  const { supervisor } = connect(t, port, { handshakeTimeoutMs: 100 });
  supervisor.start();
  await until(() => supervisor.status().attempts >= 2, 'a second attempt');
  assert.notEqual(supervisor.status().state, 'ready');
  server.setSilent(false);
  await until(() => supervisor.status().state === 'ready', 'ready once it speaks');
});

test('a sign-in under another account is refused and asks for the bot\'s own username', async t => {
  const server = createTwsStandInServer({ account: 'DU7654321' });
  const port = await server.listen();
  t.after(() => server.stop());
  const { supervisor } = connect(t, port);
  supervisor.start();
  await until(() => supervisor.status().reason === 'wrong-account', 'wrong account');
  assert.equal(supervisor.buyRefusal(), 'Sign in to IB Gateway');
  server.setAccount(ACCOUNT);
  await until(() => supervisor.status().state === 'ready', 'ready with the right account');
});

test('Gateway\'s code 1100 holds buys and code 1102 lets them resume after reconfirmation', async t => {
  const server = createTwsStandInServer({ account: ACCOUNT });
  const port = await server.listen();
  t.after(() => server.stop());
  const { supervisor, states } = connect(t, port);
  supervisor.start();
  await until(() => supervisor.status().state === 'ready', 'ready');
  server.sendError(1100, 'Connectivity between IB and Trader Workstation has been lost.');
  await until(() => supervisor.buyRefusal() !== null, 'held');
  const seen = states.length;
  server.sendError(1102, 'Connectivity between IB and Trader Workstation has been restored - data maintained.');
  await until(() => supervisor.buyRefusal() === null, 'resumed');
  // The account is asked for again on the same socket; dropping it and reconnecting would also end in ready.
  assert.deepEqual(states.slice(seen), ['confirming', 'reconfirming', 'ready']);
});

test('the engine status carries the notice and the order-to-fill count while a real socket is down', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createIbkrPaperRuntime } = await import('./paper-runtime.ts');
  const { createOrderFlowMonitor } = await import('./order-flow.ts');
  const port = await freePort();
  const { gateway, supervisor } = connect(t, port);
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-gateway-status-'));
  const orderFlow = createOrderFlowMonitor();
  const runtime = createIbkrPaperRuntime({ dataDir: join(dir, 'data-ibkr'), gateway, account: ACCOUNT, clientId: 7, baseCurrency: 'USD', supervisor, orderFlow });
  t.after(async () => { await runtime.stop(); rmSync(dir, { recursive: true, force: true }); });
  assert.equal(runtime.status().notice, null);
  supervisor.start();
  await until(() => runtime.status().notice !== null, 'the notice');
  const status = runtime.status();
  assert.equal(status.notice, 'Sign in to IB Gateway');
  assert.equal(status.gateway?.state, 'sign-in-required');
  assert.deepEqual(status.orderFlow, { orders: 0, fills: 0, buysPaused: false });
});

test('a read that stalls during reconfirmation drops the connection, and buys resume only after a clean tick on a new one', async t => {
  const { mkdtempSync: makeDir, rmSync: removeDir } = await import('node:fs');
  const { createIbkrPaperRuntime } = await import('./paper-runtime.ts');
  const server = createTwsStandInServer({ account: ACCOUNT });
  const port = await server.listen();
  t.after(() => server.stop());
  // Gateway answers everything but the open-orders read, as a stalled one does.
  server.mute(['16']);
  const { gateway, supervisor } = connect(t, port, { timeoutMs: 150, reconfirm: undefined });
  const dir = makeDir(join(tmpdir(), 'ibkr-gateway-stall-'));
  const runtime = createIbkrPaperRuntime({ dataDir: join(dir, 'data-ibkr'), gateway, account: ACCOUNT, clientId: 7, baseCurrency: 'USD', supervisor });
  t.after(async () => { await runtime.stop(); removeDir(dir, { recursive: true, force: true }); });
  supervisor.start();
  await until(() => server.received.filter(fields => fields[0] === '71').length >= 2, 'a second connection after the stalled read');
  assert.notEqual(supervisor.status().state, 'ready');
  assert.ok(supervisor.buyRefusal());
  server.mute([]);
  await until(() => supervisor.status().state === 'ready', 'ready once the read is answered');
  assert.equal(supervisor.buyRefusal(), null);
  assert.deepEqual([runtime.status().readings, runtime.status().connection, runtime.status().error], ['current', 'confirmed', null]);
});
