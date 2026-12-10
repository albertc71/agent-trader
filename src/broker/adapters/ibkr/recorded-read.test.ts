import test from 'node:test';
import assert from 'node:assert/strict';
import { readRecordedAccount } from './recorded-read.ts';

// These examples use documented callback shapes, not broker recordings or evidence of paper identity.
const events = [
  { type: 'managedAccounts', accountsList: 'DU123456' },
  { type: 'accountSummary', reqId: 9001, account: 'DU123456', tag: 'NetLiquidation', value: '10000.00', currency: 'USD' },
  { type: 'accountSummaryEnd', reqId: 9001 },
  { type: 'position', account: 'DU123456', contract: { conId: 265598 }, pos: 1, avgCost: 200 },
  { type: 'positionEnd' },
] as const;

test('Approved offline paper plan: a local read returns only the matching account and complete callbacks', () => {
  assert.deepEqual(readRecordedAccount(events, 'DU123456'), {
    summary: [{ tag: 'NetLiquidation', value: '10000.00', currency: 'USD' }],
    positions: [{ contractId: 265598, units: 1, averageCost: 200 }],
  });
});

test('Approved offline paper plan: account mismatches and incomplete callbacks fail closed', () => {
  assert.throws(() => readRecordedAccount(events, 'U123456'), /account mismatch/);
  assert.throws(() => readRecordedAccount([{ ...events[0], accountsList: 'DU123456,U123456' }, ...events.slice(1)], 'DU123456'), /account mismatch/);
  assert.throws(() => readRecordedAccount([events[0], { ...events[1], account: 'U123456' }, ...events.slice(2)], 'DU123456'), /account summary/);
  assert.throws(() => readRecordedAccount([events[0], events[1], events[2], { ...events[3], account: 'U123456' }, events[4]], 'DU123456'), /position/);
  assert.throws(() => readRecordedAccount(events.slice(0, 4), 'DU123456'), /Incomplete/);
  assert.throws(() => readRecordedAccount([events[0], events[1], { ...events[2], reqId: 9002 }, events[3], events[4]], 'DU123456'), /completion/);
});
