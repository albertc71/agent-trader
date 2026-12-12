import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { NotSentError } from '../../errors.ts';
import { createOfflineIbkrEngine } from './offline-engine.ts';
import type { RecordedReadInput } from './recorded-runtime.ts';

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

const expected = {
  summary: [{ tag: 'NetLiquidation', value: '10000.00', currency: 'USD' }],
  positions: [{ contractId: 265598, units: 1, averageCost: 200 }],
};

test('Offline increment: recorded account survives scratch-store round trip and each order write is refused', async () => {
  const engine = createOfflineIbkrEngine(input);
  try {
    assert.deepEqual(engine.readAccount(), expected);
    let sent = false;
    const beforeWrite = () => { sent = true; };
    const instrument = engine.broker.key(265598);
    const order = { symbol: 'AAPL', instrument, units: 1, limitRate: 200, stopLossRate: 196, takeProfitRate: 208 };
    const writes = [
      () => engine.broker.open(order, 'request', beforeWrite),
      () => engine.broker.close(1, instrument, 'request', beforeWrite),
      () => engine.broker.cancel(1, 'request', beforeWrite),
      () => engine.broker.editStops(1, { stopLossRate: 196 }, 'request'),
    ];
    for (const write of writes) await assert.rejects(write, NotSentError);
    assert.equal(sent, false);
  } finally {
    engine.close();
  }
});

test('Offline increment: independent in-memory account stores retain their recorded IBKR stamp', () => {
  const otherInput: RecordedReadInput = {
    ...input,
    events: input.events.map(event => event.type === 'accountSummary' ? { ...event, value: '8000.00' } : event),
  };
  const first = createOfflineIbkrEngine(input);
  try {
    const second = createOfflineIbkrEngine(otherInput);
    try {
      assert.equal(first.storeOwner(), 'ibkr-recorded');
      assert.equal(second.storeOwner(), 'ibkr-recorded');
      assert.deepEqual(first.readAccount(), expected);
      assert.equal(second.readAccount().summary[0].value, '8000.00');
    } finally {
      second.close();
    }
    assert.deepEqual(first.readAccount(), expected);
  } finally {
    first.close();
  }
});

test('Offline increment: separate entry point reads local input without a scratch file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-offline-test-'));
  try {
    const file = join(dir, 'recorded.json');
    writeFileSync(file, JSON.stringify(input));
    const env = { SystemRoot: process.env.SystemRoot ?? '', TEMP: dir, TMP: dir, TMPDIR: dir };
    const run = spawnSync(process.execPath, ['scripts/ibkr-offline.ts', '--input', file], { encoding: 'utf8', env });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), { mode: 'offline', orders: 'disabled', account: expected });
    assert.deepEqual(readdirSync(dir), ['recorded.json']);
    const order = spawnSync(process.execPath, ['scripts/ibkr-offline.ts', '--input', file, '--order'], { encoding: 'utf8', env });
    assert.equal(order.status, 1);
    assert.match(order.stderr, /ERR_PARSE_ARGS_UNKNOWN_OPTION.*Unknown option '--order'/);
    assert.equal(order.stdout, '');
    assert.deepEqual(readdirSync(dir), ['recorded.json']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Approved offline paper plan: the offline engine admits no buy while ask freshness is unverified', () => {
  const engine = createOfflineIbkrEngine(input);
  try {
    const now = Date.parse('2026-12-09T15:00:00Z');
    const ask = { marketDataType: 1, tickType: 2, ask: 200, sourceTimeMs: now - 1_000 };
    assert.deepEqual(engine.admitBuy(ask, now), { admitted: false, reason: 'IBKR ask is not verified fresh' });
    assert.equal(engine.admitBuy({ ...ask, sourceTimeMs: null }, now).admitted, false);
  } finally { engine.close(); }
});
