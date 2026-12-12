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
const request = { reqId: 9001, required: [{ tag: 'NetLiquidation', currency: 'USD' }] };
const read = (input: Parameters<typeof readRecordedAccount>[0], account: string) => readRecordedAccount(input, account, request);

test('Approved offline paper plan: a local read returns only the matching account and complete callbacks', () => {
  assert.deepEqual(read(events, 'DU123456'), {
    summary: [{ tag: 'NetLiquidation', value: '10000.00', currency: 'USD' }],
    positions: [{ contractId: 265598, units: 1, averageCost: 200 }],
  });
});

test('Approved offline paper plan: account mismatches and incomplete callbacks fail closed', () => {
  assert.throws(() => read(events, 'U123456'), /account mismatch/);
  assert.throws(() => read([{ ...events[0], accountsList: 'DU123456,U123456' }, ...events.slice(1)], 'DU123456'), /account mismatch/);
  assert.throws(() => read([events[0], { ...events[1], account: 'U123456' }, ...events.slice(2)], 'DU123456'), /account summary/);
  assert.throws(() => read([events[0], events[1], events[2], { ...events[3], account: 'U123456' }, events[4]], 'DU123456'), /position/);
  assert.throws(() => read(events.slice(0, 4), 'DU123456'), /Incomplete/);
  assert.throws(() => read([events[0], events[1], { ...events[2], reqId: 9002 }, events[3], events[4]], 'DU123456'), /completion/);
  assert.throws(() => read([events[0], { ...events[1], reqId: 9002 }, { ...events[2], reqId: 9002 }, events[3], events[4]], 'DU123456'), /account summary/);
  assert.throws(() => read([events[0], { ...events[1], tag: 'BuyingPower' }, events[2], events[3], events[4]], 'DU123456'), /Incomplete/);
  assert.throws(() => read([events[0], events[1], events[1], events[2], events[3], events[4]], 'DU123456'), /Incomplete/);
});

test('Approved offline paper plan: malformed callback and request fields do not become recorded results', () => {
  const malformed = [events[0], events[1], { ...events[1], tag: 42 }, events[2], events[3], events[4]] as unknown as Parameters<typeof readRecordedAccount>[0];
  assert.throws(() => read(malformed, 'DU123456'), /Invalid recorded account summary/);
  assert.throws(() => readRecordedAccount(events, 'DU123456', { ...request, required: [{ tag: 42, currency: 'USD' }] } as unknown as typeof request), /Invalid recorded summary request/);
  assert.throws(() => read([{ ...events[0], accountsList: 42 }, ...events.slice(1)] as unknown as Parameters<typeof readRecordedAccount>[0], 'DU123456'), /Invalid recorded account list/);
});
