import { DatabaseSync } from 'node:sqlite';
import { projectRecordedLots } from './execution-reconciliation.ts';
import type { RecordedExecution, RecordedOrderBinding } from './execution-reconciliation.ts';

export type RecordedStoreKind = 'journal' | 'risk';

function openRecordedDatabase(path: string, kind: RecordedStoreKind): DatabaseSync {
  if (kind !== 'journal' && kind !== 'risk') throw new Error('Invalid recorded IBKR store kind');
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
      const schemaObjects = db.prepare("SELECT name FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'").all();
      if (schemaObjects.length === 0) {
        db.exec("CREATE TABLE store_environment (id INTEGER PRIMARY KEY CHECK (id = 1), environment TEXT NOT NULL CHECK (environment = 'ibkr-recorded'))");
        db.prepare('INSERT INTO store_environment (id, environment) VALUES (1, ?)').run('ibkr-recorded');
        db.exec("CREATE TABLE recorded_store_kind (id INTEGER PRIMARY KEY CHECK (id = 1), kind TEXT NOT NULL CHECK (kind IN ('journal', 'risk')))");
        db.prepare('INSERT INTO recorded_store_kind (id, kind) VALUES (1, ?)').run(kind);
      } else {
        if (!tables.some(table => table.name === 'store_environment') || !tables.some(table => table.name === 'recorded_store_kind')) throw new Error('Foreign or incomplete recorded IBKR store');
        const owner = db.prepare('SELECT environment FROM store_environment WHERE id = 1').get() as { environment: unknown } | undefined;
        const storedKind = db.prepare('SELECT kind FROM recorded_store_kind WHERE id = 1').get() as { kind: unknown } | undefined;
        if (owner?.environment !== 'ibkr-recorded' || storedKind?.kind !== kind) throw new Error('Foreign or incorrect recorded IBKR store');
      }
      if (kind === 'journal') db.exec('CREATE TABLE IF NOT EXISTS recorded_lot_bindings (client_id INTEGER NOT NULL, order_id INTEGER NOT NULL, perm_id INTEGER NOT NULL UNIQUE, binding TEXT NOT NULL, PRIMARY KEY (client_id, order_id))');
      if (kind === 'journal') db.exec('CREATE TABLE IF NOT EXISTS recorded_trusted_executions (exec_id TEXT PRIMARY KEY, execution TEXT NOT NULL)');
      if (kind === 'journal') db.exec('CREATE TABLE IF NOT EXISTS recorded_replay_baseline (id INTEGER PRIMARY KEY CHECK (id = 1), account TEXT NOT NULL, bindings TEXT NOT NULL, executions TEXT NOT NULL)');
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function openRecordedStore(path: string, kind: RecordedStoreKind) {
  const db = openRecordedDatabase(path, kind);
  return Object.freeze({ close: () => db.close() });
}

export function openRecordedJournal(path: string) {
  const db = openRecordedDatabase(path, 'journal');
  return Object.freeze({
    recordTrustedBaseline: (account: string, bindings: readonly RecordedOrderBinding[], executions: readonly RecordedExecution[]) => {
      projectRecordedLots(account, bindings, executions, executions);
      db.prepare('INSERT INTO recorded_replay_baseline (id, account, bindings, executions) VALUES (1, ?, ?, ?)')
        .run(account, JSON.stringify(bindings), JSON.stringify(executions));
    },
    replay: (executions: readonly RecordedExecution[]) => {
      const row = db.prepare('SELECT account, bindings, executions FROM recorded_replay_baseline WHERE id = 1').get() as
        { account: string; bindings: string; executions: string } | undefined;
      if (!row) throw new Error('No recorded trusted baseline');
      return projectRecordedLots(row.account, JSON.parse(row.bindings) as RecordedOrderBinding[], executions,
        JSON.parse(row.executions) as RecordedExecution[]);
    },
    // Orders this engine sent, bound to the lot each one opens or sells. The pair and the permanent id are
    // each unique, so one order identity never joins two lots.
    addBinding: (binding: RecordedOrderBinding) => {
      db.prepare('INSERT INTO recorded_lot_bindings (client_id, order_id, perm_id, binding) VALUES (?, ?, ?, ?)')
        .run(binding.clientId, binding.orderId, binding.permId, JSON.stringify(binding));
    },
    bindings: () => (db.prepare('SELECT binding FROM recorded_lot_bindings ORDER BY rowid').all() as { binding: string }[]).map(row => JSON.parse(row.binding) as RecordedOrderBinding),
    // Trusts executions Gateway reported once they are consistent with every earlier trusted one: an
    // execution already trusted may not change, and the whole set must still project to sound lots.
    appendTrustedExecutions: (account: string, executions: readonly RecordedExecution[]) => {
      const stored = (db.prepare('SELECT execution FROM recorded_trusted_executions ORDER BY rowid').all() as { execution: string }[]).map(row => JSON.parse(row.execution) as RecordedExecution);
      const known = new Map(stored.map(item => [item.execId, JSON.stringify(item)]));
      const fresh = executions.filter(item => !known.has(item.execId));
      for (const item of executions) if (known.has(item.execId) && known.get(item.execId) !== JSON.stringify(item)) throw new Error('Trusted execution changed');
      const all = [...stored, ...fresh];
      const bindings = (db.prepare('SELECT binding FROM recorded_lot_bindings').all() as { binding: string }[]).map(row => JSON.parse(row.binding) as RecordedOrderBinding);
      projectRecordedLots(account, bindings, all, all);
      const insert = db.prepare('INSERT INTO recorded_trusted_executions (exec_id, execution) VALUES (?, ?)');
      db.exec('BEGIN IMMEDIATE');
      try { for (const item of fresh) insert.run(item.execId, JSON.stringify(item)); db.exec('COMMIT'); } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    trustedExecutions: () => (db.prepare('SELECT execution FROM recorded_trusted_executions ORDER BY rowid').all() as { execution: string }[]).map(row => JSON.parse(row.execution) as RecordedExecution),
    close: () => db.close(),
  });
}
