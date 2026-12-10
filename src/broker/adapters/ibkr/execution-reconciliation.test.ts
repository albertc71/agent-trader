import test from 'node:test';
import assert from 'node:assert/strict';
import { projectRecordedLots } from './execution-reconciliation.ts';
import type { RecordedExecution, RecordedOrderBinding } from './execution-reconciliation.ts';

// Local examples follow documented execDetails fields; they are not broker recordings.
const bindings: RecordedOrderBinding[] = [
  { account: 'DU123456', lotId: 'journal-open-a', clientId: 3, orderId: 101, permId: 7101, contractId: 265598, side: 'BOT' },
  { account: 'DU123456', lotId: 'journal-open-a', clientId: 3, orderId: 102, permId: 7102, contractId: 265598, side: 'SLD' },
  { account: 'DU123456', lotId: 'journal-open-b', clientId: 3, orderId: 103, permId: 7103, contractId: 265598, side: 'BOT' },
];
const buy: RecordedExecution = { account: 'DU123456', clientId: 3, orderId: 101, permId: 7101, contractId: 265598, execId: '0000e0d5.65a12345.01.01', side: 'BOT', shares: 3 };
const sell: RecordedExecution = { ...buy, orderId: 102, permId: 7102, execId: '0000e0d5.65a12346.01.01', side: 'SLD', shares: 1 };
const secondBuy: RecordedExecution = { ...buy, orderId: 103, permId: 7103, execId: '0000e0d5.65a12347.01.01', shares: 2 };

test('Approved offline paper plan: distinct journal lots sharing a contract do not absorb external executions or duplicate fills', () => {
  const external = { ...buy, orderId: 500, execId: '0000e0d5.65a12348.01.01', shares: 50 };
  assert.deepEqual(projectRecordedLots('DU123456', bindings, [buy, buy, sell, secondBuy, external]), [
    { lotId: 'journal-open-a', contractId: 265598, bought: 3, sold: 1, remaining: 2 },
    { lotId: 'journal-open-b', contractId: 265598, bought: 2, sold: 0, remaining: 2 },
  ]);
});

test('Approved offline paper plan: account mismatches, conflicting fills, corrections and excess sells fail closed', () => {
  assert.throws(() => projectRecordedLots('DU123456', bindings, [{ ...buy, account: 'U123456' }]), /account mismatch/);
  assert.throws(() => projectRecordedLots('DU123456', [{ ...bindings[0], account: 'U123456' }], [buy]), /order binding/);
  assert.throws(() => projectRecordedLots('DU123456', [bindings[0], { ...bindings[1], permId: bindings[0].permId }], [buy]), /order binding/);
  assert.throws(() => projectRecordedLots('DU123456', bindings, [buy, { ...buy, orderId: 500, execId: '0000e0d5.65a12345.01.02' }]), /correction/);
  assert.throws(() => projectRecordedLots('DU123456', bindings, [buy, { ...buy, shares: 4 }]), /Conflicting/);
  assert.throws(() => projectRecordedLots('DU123456', bindings, [buy, { ...buy, execId: '0000e0d5.65a12345.01.02' }]), /correction/);
  assert.throws(() => projectRecordedLots('DU123456', bindings, [buy, { ...sell, shares: 4 }]), /exceed buys/);
  assert.throws(() => projectRecordedLots('DU123456', bindings, [{ ...buy, contractId: 8314 }]), /Invalid recorded execution/);
  assert.throws(() => projectRecordedLots('DU123456', bindings, [{ ...buy, permId: 7999 }]), /Invalid recorded execution/);
  assert.throws(() => projectRecordedLots('DU123456', bindings, [{ ...buy, side: 'SLD' }]), /Invalid recorded execution/);
});
