import { DatabaseSync } from 'node:sqlite';
import { cacheStatements } from '../../../sqlite.ts';
import { createDisabledIbkrBroker } from './disabled-broker.ts';
import { isFreshIbkrAsk } from './quote-freshness.ts';
import type { IbkrAsk } from './quote-freshness.ts';
import { createRecordedReadOnly } from './recorded-runtime.ts';
import type { RecordedReadInput } from './recorded-runtime.ts';

export function createOfflineIbkrEngine(input: RecordedReadInput) {
  const account = createRecordedReadOnly(input).readAccount();
  const db = new DatabaseSync(':memory:');
  cacheStatements(db);
  try {
    db.exec("CREATE TABLE store_environment (id INTEGER PRIMARY KEY CHECK (id = 1), environment TEXT NOT NULL CHECK (environment = 'ibkr-recorded'))");
    db.prepare('INSERT INTO store_environment (id, environment) VALUES (1, ?)').run('ibkr-recorded');
    db.exec('CREATE TABLE recorded_account (id INTEGER PRIMARY KEY CHECK (id = 1), snapshot TEXT NOT NULL)');
    db.prepare('INSERT INTO recorded_account (id, snapshot) VALUES (1, ?)').run(JSON.stringify(account));
    return Object.freeze({
      broker: createDisabledIbkrBroker(),
      // Every buy passes through this gate; it admits nothing until isFreshIbkrAsk can verify source-time provenance.
      admitBuy: (quote: IbkrAsk, nowMs: number): { admitted: false; reason: string } | { admitted: true } =>
        isFreshIbkrAsk(quote, nowMs) ? { admitted: true } : { admitted: false, reason: 'IBKR ask is not verified fresh' },
      storeOwner: () => {
        const row = db.prepare('SELECT environment FROM store_environment WHERE id = 1').get() as { environment: string };
        return row.environment;
      },
      readAccount: () => {
        const row = db.prepare('SELECT snapshot FROM recorded_account WHERE id = 1').get() as { snapshot: string };
        return JSON.parse(row.snapshot) as typeof account;
      },
      close: () => db.close(),
    });
  } catch (error) {
    db.close();
    throw error;
  }
}
