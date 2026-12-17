// Which eToro account an engine trades: the Demo account's virtual money or the Real account's own
// money. An engine is fixed to one environment when it starts and never changes it; Demo is the
// default, so nothing reaches the Real account unless --env real is given.
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';

export const ENVIRONMENTS = ['demo', 'real'] as const;
export type Environment = typeof ENVIRONMENTS[number];

export interface EnvironmentDefaults {
  // Relative to the folder the engine is started from, as --data and --risk-config are.
  dataDir: string;
  port: number;
  riskConfig: string;
  // When buys are decided. Demo keeps the cadence it always had; Real starts on twice a day, editable on
  // its own Schedule screen without touching Demo's file.
  scheduleConfig: string;
  label: string;
}

// Each engine keeps its own folder and port so two can run side by side on one computer.
export const ENVIRONMENT_DEFAULTS: Readonly<Record<Environment, Readonly<EnvironmentDefaults>>> = Object.freeze({
  demo: Object.freeze({ dataDir: 'data', port: 3000, riskConfig: 'config/risk.json', scheduleConfig: 'config/schedule.json', label: 'Demo' }),
  real: Object.freeze({ dataDir: 'data-real', port: 3001, riskConfig: 'config/risk-real.json', scheduleConfig: 'config/schedule-real.json', label: 'Real' }),
});

export function parseEnvironment(value: unknown): Environment {
  if (value === undefined) return 'demo';
  if (typeof value === 'string' && (ENVIRONMENTS as readonly string[]).includes(value)) return value as Environment;
  throw new Error(`--env must be ${ENVIRONMENTS.join(' or ')}`);
}

export class EnvironmentMismatchError extends Error {}
export class ForeignStoreOwnerError extends EnvironmentMismatchError {}

// The engine a store belongs to, including isolated recorded-answer and Saxo runs.
export type IbkrOwner = 'ibkr-recorded' | 'ibkr-real-recorded';
export type SaxoOwner = 'saxo-sim' | 'saxo-sim-recorded' | 'saxo-live' | 'saxo-live-recorded';
// The venue engines that keep their stores apart from the eToro engines'.
export type IsolatedOwner = IbkrOwner | SaxoOwner;
export type StoreOwner = Environment | 'real-recorded' | IsolatedOwner;
export const isIbkrOwner = (owner: unknown): owner is IbkrOwner => owner === 'ibkr-recorded' || owner === 'ibkr-real-recorded';
const OWNER_LABELS: Record<string, string> = {
  demo: 'Demo',
  real: 'Real',
  'real-recorded': 'recorded Real',
  'ibkr-recorded': 'recorded IBKR',
  'ibkr-real-recorded': 'recorded IBKR Real',
  'saxo-sim': 'Saxo Sim',
  'saxo-sim-recorded': 'recorded Saxo Sim',
  'saxo-live': 'Saxo Live',
  'saxo-live-recorded': 'recorded Saxo Live',
};

// Guarded entry points check a non-Demo store's one-row owner stamp before opening it. Older Demo
// stores have no stamp, so an unstamped nonempty store is treated as Demo. A missing or empty store
// can be stamped for its owner; callers must use this guard before opening their stores.
//
// Every file is checked, reading only, before any is stamped: a folder with one refused store is
// left exactly as it was found.
export function claimStores(paths: readonly string[], owner: StoreOwner): void {
  const toStamp = paths.filter(path => checkStore(path, owner));
  for (const path of toStamp) stampStore(path, owner);
}

export function claimStore(path: string, owner: StoreOwner): void {
  claimStores([path], owner);
}

// Throws when the store belongs to another owner; true when a non-Demo store needs its stamp.
function checkStore(path: string, owner: StoreOwner): boolean {
  if (!existsSync(path)) return owner !== 'demo';
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const stamped = stampOf(db);
    if (owner === 'demo') {
      if (stamped !== null) throw mismatch(path, stamped, owner);
      return false;
    }
    if (stamped === owner) return false;
    if (stamped !== null) throw mismatch(path, stamped, owner);
    if (tableCount(db) > 0) throw mismatch(path, 'demo', owner);
    return true;
  } finally {
    db.close();
  }
}

// Stamps an empty store, checking again inside the write in case another engine stamped it first.
function stampStore(path: string, owner: StoreOwner): void {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    try {
      const stamped = stampOf(db);
      if (stamped === null) {
        if (tableCount(db) > 0) throw mismatch(path, 'demo', owner);
        db.exec("CREATE TABLE store_environment (id INTEGER PRIMARY KEY CHECK (id = 1), environment TEXT NOT NULL CHECK (environment IN ('real', 'real-recorded', 'ibkr-recorded', 'ibkr-real-recorded', 'saxo-sim', 'saxo-sim-recorded', 'saxo-live', 'saxo-live-recorded')))");
        db.prepare('INSERT INTO store_environment (id, environment) VALUES (1, ?)').run(owner);
      } else if (stamped !== owner) {
        throw mismatch(path, stamped, owner);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
}

// Counts every user schema object, not tables alone: a file holding only a view, index or trigger is not empty.
const tableCount = (db: DatabaseSync) => (db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'").get() as { n: number }).n;

// The owner a store's stamp names, Demo for an unstamped store, or null when there is no file. Reads only.
export function storeOwner(path: string): string | null {
  if (!existsSync(path)) return null;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    return stampOf(db) ?? 'demo';
  } finally {
    db.close();
  }
}

export function assertLegacyStore(db: DatabaseSync, path: string): void {
  const owner = stampOf(db);
  if (isIbkrOwner(owner)) throw new ForeignStoreOwnerError(`${path} belongs to a recorded IBKR engine and cannot be opened by this command`);
  if (owner === 'saxo-sim' || owner === 'saxo-sim-recorded') throw new ForeignStoreOwnerError(`${path} belongs to a Saxo Sim engine and cannot be opened by this command`);
  if (owner === 'saxo-live') throw new ForeignStoreOwnerError(`${path} belongs to a Saxo Live engine and cannot be opened by this command`);
  if (owner === 'saxo-live-recorded') throw new ForeignStoreOwnerError(`${path} belongs to a recorded Saxo Live engine and cannot be opened by this command`);
  if (owner !== null && owner !== 'real' && owner !== 'real-recorded') throw new EnvironmentMismatchError(`${path} has an unreadable store owner`);
}

// owner is only an isolated venue engine (e.g. IBKR or Saxo): it stamps an empty store, or accepts
// its own stamp, in the same write that creates the schema, so no other engine can claim the file between the two steps.
export function initializeLegacyStore(db: DatabaseSync, path: string, schema: string, owner?: IsolatedOwner): void {
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (owner === undefined) assertLegacyStore(db, path);
      else claimOpenStore(db, path, owner);
      db.exec(schema);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } catch (error) {
    db.close();
    throw error;
  }
}

export function assertOwnedStore(db: DatabaseSync, path: string, expected: StoreOwner): void {
  const owner = stampOf(db);
  if (expected === 'demo') {
    if (owner !== null) throw mismatch(path, owner, expected);
    return;
  }
  if (owner === expected) return;
  throw mismatch(path, owner ?? 'demo', expected);
}

export function refuseRecordedIbkrStores(paths: readonly string[]): void {
  for (const path of paths) {
    if (isIbkrOwner(storeOwner(path))) throw new EnvironmentMismatchError(`${path} belongs to a recorded IBKR engine and cannot be opened by this command`);
  }
}

export function claimOpenStore(db: DatabaseSync, path: string, owner: StoreOwner): void {
  const stamped = stampOf(db);
  if (stamped === owner) return;
  if (stamped !== null) throw mismatch(path, stamped, owner);
  if (tableCount(db) > 0) throw mismatch(path, 'demo', owner);
  db.exec("CREATE TABLE store_environment (id INTEGER PRIMARY KEY CHECK (id = 1), environment TEXT NOT NULL CHECK (environment IN ('real', 'real-recorded', 'ibkr-recorded', 'ibkr-real-recorded', 'saxo-sim', 'saxo-sim-recorded', 'saxo-live', 'saxo-live-recorded')))");
  db.prepare('INSERT INTO store_environment (id, environment) VALUES (1, ?)').run(owner);
}

function stampOf(db: DatabaseSync): string | null {
  const hasStamp = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'store_environment'").get() !== undefined;
  if (!hasStamp) return null;
  const row = db.prepare('SELECT environment FROM store_environment WHERE id = 1').get() as { environment: unknown } | undefined;
  // A stamp table without its row still marks the file as not Demo's.
  return typeof row?.environment === 'string' ? row.environment : 'unreadable';
}

function mismatch(path: string, stamped: string, owner: StoreOwner): EnvironmentMismatchError {
  const label = (who: string) => OWNER_LABELS[who] ?? 'unknown';
  const theirs = label(stamped);
  return new EnvironmentMismatchError(`${path} belongs to a${/^[aeiou]/i.test(theirs) ? 'n' : ''} ${theirs} engine; a ${label(owner)} engine does not open it`);
}