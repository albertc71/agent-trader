import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRecordedReadOnly } from './recorded-runtime.ts';
import type { RecordedReadInput } from './recorded-runtime.ts';

// The local example follows documented callback shapes and is not a broker recording.
const input: RecordedReadInput = {
  account: 'DU123456',
  request: { reqId: 9001, required: [{ tag: 'NetLiquidation', currency: 'USD' }] },
  events: [
    { type: 'managedAccounts', accountsList: 'DU123456' },
    { type: 'accountSummary', reqId: 9001, account: 'DU123456', tag: 'NetLiquidation', value: '10000.00', currency: 'USD' },
    { type: 'accountSummaryEnd', reqId: 9001 },
    { type: 'position', account: 'DU123456', contract: { conId: 265598 }, pos: 1, avgCost: 200 },
    { type: 'positionEnd' },
  ],
};

test('Approved offline paper plan: the recorded-only reader exposes no order methods or running loop', () => {
  const reader = createRecordedReadOnly(input);
  assert.deepEqual(Object.keys(reader), ['readAccount']);
  assert.deepEqual(reader.readAccount(), {
    summary: [{ tag: 'NetLiquidation', value: '10000.00', currency: 'USD' }],
    positions: [{ contractId: 265598, units: 1, averageCost: 200 }],
  });
});

test('Approved offline paper plan: the local read command consumes recorded answers and rejects order flags', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-read-'));
  try {
    const path = join(dir, 'recorded.json');
    writeFileSync(path, JSON.stringify(input));
    const read = spawnSync(process.execPath, ['scripts/ibkr-recorded-read.ts', '--input', path], { encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot ?? '' } });
    assert.equal(read.status, 0, read.stderr);
    assert.deepEqual(JSON.parse(read.stdout), {
      summary: [{ tag: 'NetLiquidation', value: '10000.00', currency: 'USD' }],
      positions: [{ contractId: 265598, units: 1, averageCost: 200 }],
    });
    const order = spawnSync(process.execPath, ['scripts/ibkr-recorded-read.ts', '--input', path, '--order'], { encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot ?? '' } });
    assert.equal(order.error, undefined);
    assert.equal(order.signal, null);
    assert.equal(order.status, 1);
    assert.match(order.stderr, /ERR_PARSE_ARGS_UNKNOWN_OPTION.*Unknown option '--order'/);
    assert.equal(order.stdout, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
