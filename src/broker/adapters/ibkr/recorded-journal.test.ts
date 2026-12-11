import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRecordedJournal, openRecordedStore } from './recorded-stores.ts';
import type { RecordedExecution, RecordedOrderBinding } from './execution-reconciliation.ts';

const account = 'DU123456';
const bindings: RecordedOrderBinding[] = [
  { account, lotId: 'journal-open-a', clientId: 3, orderId: 101, permId: 7101, contractId: 265598, side: 'BOT' },
  { account, lotId: 'journal-open-a', clientId: 3, orderId: 102, permId: 7102, contractId: 265598, side: 'SLD' },
  { account, lotId: 'journal-open-b', clientId: 3, orderId: 103, permId: 7103, contractId: 265598, side: 'BOT' },
];
const buy: RecordedExecution = { account, clientId: 3, orderId: 101, permId: 7101, contractId: 265598, execId: '0000e0d5.65a12345.01.01', side: 'BOT', shares: 3 };
const sell: RecordedExecution = { ...buy, orderId: 102, permId: 7102, execId: '0000e0d5.65a12346.01.01', side: 'SLD', shares: 1 };
const otherBuy: RecordedExecution = { ...buy, orderId: 103, permId: 7103, execId: '0000e0d5.65a12347.01.01', shares: 2 };

test('Approved offline paper plan: journal replay retains distinct owned lots and refuses incomplete or changed durable baselines', () => {
  const root = mkdtempSync(join(tmpdir(), 'ibkr-recorded-journal-'));
  try {
    const path = join(root, 'journal.sqlite');
    const first = openRecordedJournal(path);
    try {
      assert.throws(() => first.recordTrustedBaseline(account, bindings, [buy, { ...sell, shares: 4 }]));
      assert.throws(() => first.replay([buy]), /No recorded trusted baseline/);
      assert.throws(() => first.replay([buy]), /No recorded trusted baseline/);
      first.recordTrustedBaseline(account, bindings, [buy, sell, otherBuy]);
      assert.throws(() => first.recordTrustedBaseline(account, bindings, [buy, sell, otherBuy]));
    } finally { first.close(); }
    const reopened = openRecordedJournal(path);
    try {
      assert.deepEqual(reopened.replay([buy, sell, otherBuy, buy]), [
        { lotId: 'journal-open-a', contractId: 265598, bought: 3, sold: 1, remaining: 2 },
        { lotId: 'journal-open-b', contractId: 265598, bought: 2, sold: 0, remaining: 2 },
      ]);
      assert.throws(() => reopened.replay([buy, otherBuy]), /Incomplete recorded execution replay/);
      assert.throws(() => reopened.replay([{ ...buy, shares: 4 }, sell, otherBuy]), /trusted baseline/);
      assert.throws(() => reopened.replay([{ ...buy, execId: '0000e0d5.65a12345.01.02' }, sell, otherBuy]), /trusted baseline/);
      assert.throws(() => reopened.replay([buy, { ...sell, clientId: 4, orderId: 999 }, otherBuy]), /permanent order identity conflict/);
    } finally { reopened.close(); }
    assert.throws(() => openRecordedStore(path, 'risk'), /Foreign or incorrect/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
