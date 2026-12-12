import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFromReplay, readOnlyOf, replayApi } from './sdk-reader.ts';
import type { ReplayScript } from './sdk-reader.ts';
import { createGatewayStandIn } from './gateway-stand-in.ts';
import { createPaperSession } from './paper-session.ts';

const ACCOUNT = 'DU1234567';
const command = fileURLToPath(new URL('../../../../scripts/ibkr-sdk-read.ts', import.meta.url));
const recorded: ReplayScript = {
  account: ACCOUNT,
  replies: {
    reqManagedAccts: [['managedAccounts', ACCOUNT], ['nextValidId', 100]],
    reqAccountSummary: [['accountSummary', '$id', ACCOUNT, 'TotalCashValue', '2500.50', 'USD'], ['accountSummary', '$id', 'DU7654321', 'TotalCashValue', '1', 'USD'], ['accountSummaryEnd', '$id']],
    reqPositions: [['position', ACCOUNT, { conId: 265598 }, 4, 238.5], ['positionEnd']],
    reqAllOpenOrders: [['openOrderEnd']],
    reqCompletedOrders: [['completedOrder', { conId: 265598 }, { permId: 7101, account: ACCOUNT, action: 'SELL', totalQuantity: 4, filledQuantity: 4 }, { status: 'Filled' }], ['completedOrdersEnd']],
    reqExecutions: [['execDetailsEnd', '$id']],
  },
};

test('Approved offline paper plan: a one-shot read goes through the SDK adapter from recorded replies and holds only read methods', async () => {
  assert.deepEqual(await readFromReplay(recorded), { account: ACCOUNT, cashDollars: 2500.5, positions: [{ conId: 265598, units: 4 }], workingOrders: 0, completedOrders: 1, executions: 0 });
  assert.deepEqual(Object.keys(readOnlyOf(createGatewayStandIn().gateway)).sort(), ['accountSummary', 'completedOrders', 'executions', 'managedAccounts', 'openOrderStatuses', 'positions']);
  await assert.rejects(() => readFromReplay({ ...recorded, account: 'DU7654321' }), /does not name exactly one paper account|expected paper account|not confirmed/);
});

test('Approved offline paper plan: the replay object answers reads and throws on any order call', () => {
  const api = new (replayApi(recorded))({ host: '127.0.0.1', port: 4002, clientId: 7 });
  assert.throws(() => api.placeOrder(1, {}, {}), /sends no order/);
  assert.throws(() => api.cancelOrder(1), /cancels no order/);
});

test('Approved offline paper plan: the one-shot command prints the summary and refuses any order, loop, connect or credential option', () => {
  const folder = mkdtempSync(join(tmpdir(), 'ibkr-sdk-read-'));
  try {
    const file = join(folder, 'replies.json');
    writeFileSync(file, JSON.stringify(recorded));
    const run = (...args: string[]) => spawnSync('node', [command, ...args], { cwd: folder, encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } });
    const ok = run('--replay', file);
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(JSON.parse(ok.stdout), { account: ACCOUNT, cashDollars: 2500.5, positions: [{ conId: 265598, units: 4 }], workingOrders: 0, completedOrders: 1, executions: 0 });
    // An option the command does not take is refused by name with status 2; a crash would not say so.
    for (const extra of [['--place'], ['--cancel', '1'], ['--loop'], ['--connect'], ['--key', 'x'], ['--port', '4001']]) {
      const refused = run('--replay', file, ...extra);
      assert.equal(refused.status, 2, extra.join(' '));
      assert.match(refused.stderr, /^refused: /, extra.join(' '));
      assert.equal(refused.stdout, '', extra.join(' '));
    }
    const missing = run();
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /^refused: --replay/);
    // A failed read is a different failure: status 1 and no summary.
    writeFileSync(file, JSON.stringify({ ...recorded, account: 'DU7654321' }));
    const failed = run('--replay', file);
    assert.equal(failed.status, 1);
    assert.doesNotMatch(failed.stderr, /^refused: /);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('Approved offline paper plan: a replay that ends, disconnects and reconfirms the same account between two requests ends the read', async () => {
  const session = createPaperSession(ACCOUNT);
  const standIn = createGatewayStandIn({ summary: [{ tag: 'TotalCashValue', value: '1', currency: 'USD' }] });
  standIn.gateway.onManagedAccounts(list => session.onManagedAccounts(list));
  standIn.gateway.onDisconnect(() => session.onDisconnect());
  standIn.managedAccounts(ACCOUNT);
  const view = readOnlyOf(standIn.gateway, session);
  standIn.disconnect();
  standIn.managedAccounts(ACCOUNT);
  await assert.rejects(() => view.positions(), /connection changed/);
  const second = readOnlyOf(standIn.gateway, session);
  await second.positions();
  standIn.disconnect();
  standIn.managedAccounts(ACCOUNT);
  await assert.rejects(() => second.accountSummary(['TotalCashValue']), /connection changed/);
});
