import { DatabaseSync } from 'node:sqlite';

export type RecordedStoreKind = 'journal' | 'risk';

export function openRecordedStore(path: string, kind: RecordedStoreKind) {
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
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return Object.freeze({ close: () => db.close() });
  } catch (error) {
    db.close();
    throw error;
  }
}
