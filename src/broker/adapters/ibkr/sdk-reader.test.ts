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
  await assert.rejects(() => readFromReplay({ ...recorded, account: 'DU7654321' }), /does not name exactly one paper account|expected paper account/);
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
    for (const extra of [['--place'], ['--cancel', '1'], ['--loop'], ['--connect'], ['--key', 'x'], ['--port', '4001']]) {
      const refused = run('--replay', file, ...extra);
      assert.notEqual(refused.status, 0, extra.join(' '));
      assert.equal(refused.stdout, '', extra.join(' '));
    }
    assert.notEqual(run().status, 0);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
