// The two things the Saxo session keeps beside the key store, as files of the operator's own account,
// shared by the engine and the sign-in command: an exclusive lock around each compare-and-write of the
// session record, and a marker that a pause still holds when the key store could not record it.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SaxoEnvironment } from './venue.ts';

// sign-in: a hash of the code_verifier of the sign-in the stop invalidated, '' when there was none.
export interface SaxoStop { reason: string; signIn: string }

export interface SaxoSessionGuard {
  // Runs fn alone among all processes of this operator. Throws when the lock stays held.
  exclusive<T>(fn: () => T): T;
  markPaused(stop: SaxoStop): void;
  stop(): SaxoStop | null;
  // Removes the marker only if it still is this one, so a stop raised meanwhile stays.
  clearPaused(stop: SaxoStop): void;
}

const WAIT_MS = 2_000;

// The lock is an exclusive SQLite transaction, as the engine lock: the operating system releases it
// when its holder exits, so no lock is ever judged stale and taken from a holder that is only slow.
export function createFileSessionGuard(environment: SaxoEnvironment, dir = join(homedir(), '.agent-trader')): SaxoSessionGuard {
  const lock = join(dir, `saxo-${environment}-session.lock`);
  const marker = join(dir, `saxo-${environment}-session.paused`);
  const read = (): SaxoStop | null => {
    let text: string;
    try { text = readFileSync(marker, 'utf8'); } catch (error) {
      // Only a marker that is certainly absent lifts the stop.
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : { reason: 'persist-failed', signIn: '' };
    }
    try {
      const value = JSON.parse(text) as SaxoStop;
      if (typeof value?.reason === 'string' && typeof value.signIn === 'string') return value;
    } catch { /* a damaged marker still stops */ }
    return { reason: 'persist-failed', signIn: '' };
  };
  return {
    exclusive<T>(fn: () => T): T {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const db = new DatabaseSync(lock, { timeout: WAIT_MS });
      try {
        try { db.exec('BEGIN EXCLUSIVE'); } catch { throw new Error('The Saxo session is locked by another process'); }
        try { return fn(); } finally { db.exec('ROLLBACK'); }
      } finally { db.close(); }
    },
    markPaused(stop) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(marker, JSON.stringify(stop), { mode: 0o600 });
    },
    stop: read,
    clearPaused(stop) {
      const now = read();
      if (now?.reason === stop.reason && now.signIn === stop.signIn) rmSync(marker, { force: true });
    },
  };
}
