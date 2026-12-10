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

// The engine a store belongs to: Demo, Real trading the account, or Real on recorded answers.
export type StoreOwner = Environment | 'real-recorded';
const OWNER_LABELS: Record<string, string> = { demo: 'Demo', real: 'Real', 'real-recorded': 'recorded Real' };

// A Real engine's SQLite stores carry a one-row stamp naming their owner, so a Demo engine never
// trades on a Real engine's journal or risk state, the other way round, and a live Real engine never
// counts the simulated orders of a recorded Real run as its own. A Demo store carries no stamp: every
// store written before Real existed is Demo, and leaving them unstamped keeps a running Demo folder
// exactly as it was. So a Demo engine refuses a stamped store, and a Real engine refuses a store
// that holds tables without its own stamp; a missing or empty file becomes the Real engine's.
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

// Throws when the store belongs to another owner; true when a Real store still needs its stamp.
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
        db.exec("CREATE TABLE store_environment (id INTEGER PRIMARY KEY CHECK (id = 1), environment TEXT NOT NULL CHECK (environment IN ('real', 'real-recorded')))");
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

const tableCount = (db: DatabaseSync) => (db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").get() as { n: number }).n;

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