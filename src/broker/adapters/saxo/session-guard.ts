// The two things the Saxo session keeps beside the key store, as files of the operator's own account,
// shared by the engine and the sign-in command: an exclusive lock around each compare-and-write of the
// session record, and one marker file for each stop the key store could not record, or confirmation
// still being published.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SaxoEnvironment } from './venue.ts';

// signIn: a hash of the code_verifier of the sign-in the stop invalidated, '' when there was none or
// the marker cannot be read. publishing marks a confirmation in progress, not a refusal.
export interface SaxoStop { id: string; reason: string; signIn: string; publishing?: boolean }

export interface SaxoSessionGuard {
  // Runs fn alone among all processes of this operator. Throws when the lock stays held.
  exclusive<T>(fn: () => T): T;
  // Adds a marker of its own and answers its id; it never replaces another one.
  markPaused(stop: Omit<SaxoStop, 'id'>): string;
  stops(): SaxoStop[];
  // Removes only the named markers, so a stop added meanwhile, with or without the lock, stays.
  clearPaused(ids: readonly string[]): void;
}

const WAIT_MS = 2_000;
const ID = /^[0-9a-f-]{36}$/;

// The lock is an exclusive SQLite transaction, as the engine lock: the operating system releases it
// when its holder exits, so no lock is ever judged stale and taken from a holder that is only slow.
export function createFileSessionGuard(environment: SaxoEnvironment, dir = join(homedir(), '.agent-trader')): SaxoSessionGuard {
  const lock = join(dir, `saxo-${environment}-session.lock`);
  const markers = join(dir, `saxo-${environment}-session.paused`);
  // Only a marker that is certainly absent lifts its stop.
  const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
  const unreadable = (id: string): SaxoStop => ({ id, reason: 'persist-failed', signIn: '' });
  const read = (id: string): SaxoStop[] => {
    let text: string;
    try { text = readFileSync(join(markers, id), 'utf8'); } catch (error) { return absent(error) ? [] : [unreadable(id)]; }
    try {
      const value = JSON.parse(text) as SaxoStop;
      if (typeof value?.reason === 'string' && typeof value.signIn === 'string') {
        return [{ id, reason: value.reason, signIn: value.signIn, publishing: value.publishing === true }];
      }
    } catch { /* a damaged marker still stops */ }
    return [unreadable(id)];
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
      mkdirSync(markers, { recursive: true, mode: 0o700 });
      const id = randomUUID();
      writeFileSync(join(markers, id), JSON.stringify(stop), { mode: 0o600, flag: 'wx' });
      return id;
    },
    stops() {
      let names: string[];
      try { names = readdirSync(markers); } catch (error) { return absent(error) ? [] : [unreadable('')]; }
      return names.filter(name => ID.test(name)).flatMap(read);
    },
    clearPaused(ids) {
      for (const id of ids) if (ID.test(id)) rmSync(join(markers, id), { force: true });
    },
  };
}
