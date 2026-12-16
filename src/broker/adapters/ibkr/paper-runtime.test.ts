import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGatewayStandIn } from './gateway-stand-in.ts';
import { createIbkrPaperRuntime } from './paper-runtime.ts';
import { NOW } from '../../../risk/test-inputs.ts';

const ACCOUNT = 'DU1234567';
const AAPL = { conId: 265598, symbol: 'AAPL', currency: 'USD', exchange: 'SMART' };
const script = fileURLToPath(new URL('../../../../scripts/ibkr-paper.ts', import.meta.url));
const root = fileURLToPath(new URL('../../../../', import.meta.url));

// Request pacing runs on this clock, so no wait depends on real timers.
const pacedClock = () => { let paced = 0; return { now: () => paced, sleep: async (ms: number) => { paced += ms; } }; };

function runtimeIn(t: { after(fn: () => void): void }, scriptInput: Parameters<typeof createGatewayStandIn>[0] = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-paper-runtime-'));
  const standIn = createGatewayStandIn({ contracts: [AAPL], summary: [{ tag: 'TotalCashValue', value: '1000.00', currency: 'USD' }], ...scriptInput });
  const runtime = createIbkrPaperRuntime({ dataDir: join(dir, 'data-ibkr'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', now: () => NOW, clock: pacedClock() });
  t.after(async () => { await runtime.stop(); rmSync(dir, { recursive: true, force: true }); });
  return { runtime, ...standIn };
}

test('Approved offline paper plan: the reconcile loop reads nothing until the paper account is confirmed, then trusts only its own executions', async t => {
  const { runtime, calls, managedAccounts, state, disconnect } = runtimeIn(t);
  await runtime.tick();
  assert.deepEqual([runtime.status().connection, runtime.status().orders, calls], ['unconfirmed', 'refused', []]);
  managedAccounts(ACCOUNT);
  const intent = { clientId: 3, orderId: 100, role: 'open' as const, lotId: 'lot-100', account: ACCOUNT, contractId: 265598, side: 'BOT' as const, units: 4 };
  runtime.engine.standIn!.lots.addIntents([intent]);
  state.statuses = [{ orderId: 100, permId: 7100, status: 'Filled', filled: 4, remaining: 0, avgFillPrice: 238.5, clientId: 3, conId: 265598, account: ACCOUNT, action: 'BUY' }];
  state.executions = [
    { execId: '0000e0d5.65a12345.01.01', orderId: 100, permId: 7100, clientId: 3, conId: 265598, account: ACCOUNT, side: 'BOT', shares: 4, price: 238.5, at: '2026-12-09T15:00:01Z', commission: 1.4, commissionCurrency: 'USD' },
    { execId: '0000e0d5.65a12399.01.01', orderId: 9, permId: 9, clientId: 7, conId: 265598, account: ACCOUNT, side: 'BOT', shares: 1, price: 1, at: '2026-12-09T15:00:01Z', commission: 0, commissionCurrency: 'USD' },
  ];
  await runtime.tick();
  // The lot was bought with no stop or target saved for it, so the status lists it as unprotected.
  const { unprotected: [lot, ...others], ...rest } = runtime.status();
  assert.deepEqual({ ...rest, lastTickAt: null }, { environment: 'ibkr-paper', orders: 'refused', account: ACCOUNT, connection: 'confirmed', readings: 'current', lastTickAt: null, cashCents: 100_000, heldOrders: 0, unresolvedIntents: 0, positions: 1, trustedExecutionsAdded: 1, error: null, gateway: null, notice: null, orderFlow: { orders: 0, fills: 0, buysPaused: false } });
  assert.deepEqual([{ ...lot, since: null }, others], [{ lotId: 'lot-100', positionId: 100, contractId: 265598, missing: ['stop', 'target'], since: null, reason: 'IBKR shows no working stop or target for it' }, []]);
  assert.ok(Number.isFinite(Date.parse(lot.since)));
  disconnect();
  // Before any further tick, the old connection's figures are no longer served as current.
  assert.deepEqual([runtime.status().connection, runtime.status().readings, runtime.status().cashCents, runtime.status().positions], ['unconfirmed', 'none', null, 0]);
  const before = calls.length;
  await runtime.tick();
  assert.equal(runtime.status().connection, 'unconfirmed');
  // The figures of the earlier tick are cleared, not carried over as if they were current.
  assert.deepEqual([runtime.status().readings, runtime.status().cashCents, runtime.status().positions], ['none', null, 0]);
  assert.equal(calls.length, before);
});

test('Approved offline paper plan: a tick that cannot be served is recorded and the loop carries on', async t => {
  const { runtime, managedAccounts, state } = runtimeIn(t, { summary: [] });
  managedAccounts(ACCOUNT);
  await runtime.tick();
  assert.match(runtime.status().error ?? '', /cash is not readable/);
  assert.deepEqual([runtime.status().readings, runtime.status().cashCents], ['none', null]);
  state.statuses = []; 
  runtime.engine.standIn!.lots.addIntents([{ clientId: 3, orderId: 100, role: 'open', lotId: 'lot-100', account: ACCOUNT, contractId: 265598, side: 'BOT', units: 4 }]);
  await runtime.tick();
  assert.match(runtime.status().error ?? '', /cash is not readable/);
  assert.equal(runtime.status().orders, 'refused');
});

test('Approved offline paper plan: the start script runs only against a stand-in, once or as a read-only status page', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-paper-script-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = join(dir, 'stand-in.json');
  writeFileSync(input, JSON.stringify({ summary: [{ tag: 'TotalCashValue', value: '2500.50', currency: 'USD' }] }));
  const env = { PATH: process.env.PATH ?? '' };
  const refused = spawnSync('node', [script, '--data', join(dir, 'a')], { cwd: root, encoding: 'utf8', env });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /no live connection yet/);
  assert.equal(existsSync(join(dir, 'a')), false);
  const once = spawnSync('node', [script, '--stand-in', '--once', '--account', ACCOUNT, '--script', input, '--data', join(dir, 'b')], { cwd: root, encoding: 'utf8', env });
  assert.equal(once.status, 0, once.stderr);
  assert.deepEqual({ ...JSON.parse(once.stdout), lastTickAt: null }, { environment: 'ibkr-paper', orders: 'refused', account: ACCOUNT, connection: 'confirmed', readings: 'current', lastTickAt: null, cashCents: 250_050, heldOrders: 0, unresolvedIntents: 0, positions: 0, trustedExecutionsAdded: 0, error: null, gateway: null, notice: null, orderFlow: { orders: 0, fills: 0, buysPaused: false }, unprotected: [] });
  // A one-shot run whose tick fails exits non-zero, and no script means the documented synthetic account.
  const empty = join(dir, 'empty.json');
  writeFileSync(empty, JSON.stringify({ summary: [] }));
  const failed = spawnSync('node', [script, '--stand-in', '--once', '--account', ACCOUNT, '--script', empty, '--data', join(dir, 'e')], { cwd: root, encoding: 'utf8', env });
  assert.equal(failed.status, 1);
  assert.match(JSON.parse(failed.stdout).error, /cash is not readable/);
  const bare = spawnSync('node', [script, '--stand-in', '--once', '--account', ACCOUNT, '--data', join(dir, 'f')], { cwd: root, encoding: 'utf8', env });
  assert.equal(bare.status, 0, bare.stderr);
  assert.equal(JSON.parse(bare.stdout).cashCents, 10_000_000);
  for (const bad of [['--account', 'U1234567'], ['--port', '70000'], ['--client-id', '-1']]) {
    const run = spawnSync('node', [script, '--stand-in', '--once', '--data', join(dir, 'c'), ...bad], { cwd: root, encoding: 'utf8', env });
    assert.notEqual(run.status, 0, bad.join(' '));
  }
  const child = spawn('node', [script, '--stand-in', '--account', ACCOUNT, '--script', input, '--data', join(dir, 'd'), '--port', '0'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { child.kill('SIGKILL'); });
  const url = await new Promise<string>((resolve, reject) => {
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; const found = /(http:\/\/127\.0\.0\.1:\d+\/status)/.exec(out); if (found) resolve(found[1]); });
    child.on('close', code => reject(new Error(`exited ${code}`)));
  });
  const answer = await fetch(url);
  assert.equal(answer.status, 200);
  assert.equal(((await answer.json()) as { orders: string }).orders, 'refused');
  assert.equal((await fetch(url.replace('/status', '/other'))).status, 404);
  assert.equal((await fetch(url, { method: 'POST' })).status, 405);
  child.kill('SIGTERM');
  await new Promise(resolve => child.on('close', resolve));
});
