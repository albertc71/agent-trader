// The two things the Saxo session keeps beside the key store, as files of the operator's own account,
// shared by the engine and the sign-in command: an exclusive lock around each compare-and-write of the
// session record, and a marker that a pause still holds when the key store could not record it.
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { SaxoEnvironment } from './venue.ts';

export interface SaxoSessionGuard {
  // Runs fn alone among all processes of this operator. Throws when the lock stays held.
  exclusive<T>(fn: () => T): T;
  markPaused(reason: string): void;
  pausedReason(): string | null;
  clearPaused(): void;
}

const WAIT_MS = 25;
const ATTEMPTS = 80;
// A holder only reads and writes one key-store entry, so a lock this old belongs to a process that died.
const STALE_MS = 30_000;

export function createFileSessionGuard(environment: SaxoEnvironment, dir = join(homedir(), '.agent-trader')): SaxoSessionGuard {
  const lock = join(dir, `saxo-${environment}-session.lock`);
  const marker = join(dir, `saxo-${environment}-session.paused`);
  return {
    exclusive<T>(fn: () => T): T {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      for (let attempt = 0; ; attempt++) {
        try {
          const handle = openSync(lock, 'wx', 0o600);
          writeSync(handle, String(process.pid));
          closeSync(handle);
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt >= ATTEMPTS) throw new Error('The Saxo session is locked by another process');
          try { if (Date.now() - statSync(lock).mtimeMs > STALE_MS) rmSync(lock, { force: true }); } catch { /* released meanwhile */ }
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WAIT_MS);
        }
      }
      try { return fn(); } finally { rmSync(lock, { force: true }); }
    },
    markPaused(reason) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(marker, reason, { mode: 0o600 });
    },
    pausedReason() {
      try { return readFileSync(marker, 'utf8'); } catch (error) {
        // Only a marker that is certainly absent lifts the stop.
        return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'persist-failed';
      }
    },
    clearPaused() { rmSync(marker, { force: true }); },
  };
}
