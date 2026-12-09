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
  label: string;
}

// Each engine keeps its own folder and port so two can run side by side on one computer.
export const ENVIRONMENT_DEFAULTS: Readonly<Record<Environment, Readonly<EnvironmentDefaults>>> = Object.freeze({
  demo: Object.freeze({ dataDir: 'data', port: 3000, riskConfig: 'config/risk.json', label: 'Demo' }),
  real: Object.freeze({ dataDir: 'data-real', port: 3001, riskConfig: 'config/risk-real.json', label: 'Real' }),
});

export function parseEnvironment(value: unknown): Environment {
  if (value === undefined) return 'demo';
  if (typeof value === 'string' && (ENVIRONMENTS as readonly string[]).includes(value)) return value as Environment;
  throw new Error(`--env must be ${ENVIRONMENTS.join(' or ')}`);
}

export class EnvironmentMismatchError extends Error {}

// A Real engine's SQLite stores carry a one-row stamp naming Real, so a Demo engine never trades on
// a Real engine's journal or risk state and the other way round. A Demo store carries no stamp:
// every store written before Real existed is Demo, and leaving them unstamped keeps a running Demo
// folder exactly as it was. So a Demo engine refuses a store stamped Real, and a Real engine refuses
// a store that holds tables without its stamp; an empty or new file becomes the Real engine's.
export function claimStore(path: string, environment: Environment): void {
  if (environment === 'demo' && !existsSync(path)) return;
  const db = new DatabaseSync(path, environment === 'demo' ? { readOnly: true } : {});
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    if (environment === 'real') db.exec('BEGIN IMMEDIATE');
    try {
      const stamped = stampOf(db);
      if (environment === 'demo') {
        if (stamped !== null) throw mismatch(path, stamped, environment);
        return;
      }
      if (stamped === null) {
        const tables = (db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").get() as { n: number }).n;
        if (tables > 0) throw mismatch(path, 'demo', environment);
        db.exec("CREATE TABLE store_environment (id INTEGER PRIMARY KEY CHECK (id = 1), environment TEXT NOT NULL CHECK (environment = 'real'))");
        db.prepare("INSERT INTO store_environment (id, environment) VALUES (1, 'real')").run();
      } else if (stamped !== 'real') {
        throw mismatch(path, stamped, environment);
      }
      db.exec('COMMIT');
    } catch (error) {
      if (environment === 'real') db.exec('ROLLBACK');
      throw error;
    }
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

function mismatch(path: string, stamped: string, environment: Environment): EnvironmentMismatchError {
  const owner = stamped === 'demo' || stamped === 'real' ? ENVIRONMENT_DEFAULTS[stamped].label : 'unknown';
  return new EnvironmentMismatchError(`${path} belongs to a${owner === 'unknown' ? 'n' : ''} ${owner} engine; a ${ENVIRONMENT_DEFAULTS[environment].label} engine does not open it`);
}
