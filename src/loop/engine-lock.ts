import { createServer } from 'node:net';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class EngineLockedError extends Error {
  readonly holderPid: number | null;
  constructor(lockPath: string, holderPid: number | null, what = 'Another trading engine already runs on this data folder') {
    super(`${what}: ${lockPath} is held by ${holderPid === null ? 'a process whose number could not be read' : `process ${holderPid}`}. Stop it before starting another.`);
    this.holderPid = holderPid;
  }
}

export interface EngineLock {
  path: string;
  release(): void;
}

// The lock is an exclusive SQLite transaction kept open on data/engine.lock. The operating system
// drops the file lock when its holder exits, crashes included, so no lock outlives its engine and no
// stale lock needs judging. A second taker fails at once (busy timeout 0) rather than waiting.
// The holder's process number sits beside it in engine.lock.pid, written only while the lock is held
// and removed before it is let go, so a refusal can name the holder.
export function acquireEngineLock(dataDir: string, pid = process.pid): EngineLock {
  const path = join(dataDir, 'engine.lock');
  const pidPath = `${path}.pid`;
  const db = new DatabaseSync(path, { timeout: 0 });
  try {
    db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;');
  } catch (error) {
    db.close();
    if (!/locked|busy/i.test(error instanceof Error ? error.message : '')) throw error;
    let holder: number | null = null;
    try {
      const text = readFileSync(pidPath, 'utf8').trim();
      holder = /^\d+$/.test(text) ? Number(text) : null;
    } catch {
      holder = null;
    }
    throw new EngineLockedError(path, holder);
  }
  writeFileSync(pidPath, `${pid}\n`);
  let held = true;
  return {
    path,
    release() {
      if (!held) return;
      held = false;
      rmSync(pidPath, { force: true });
      try { db.exec('ROLLBACK'); } finally { db.close(); }
    },
  };
}

// One live Real engine per computer, whatever folder or Windows account starts it: a second would share
// the account's money and the open cap without seeing the first one's orders. A recorded Real run takes
// the same lock unless its launcher moves it (launchLockPort). The lock is a listening
// socket on a fixed local port, one namespace for every account on the computer, which the operating
// system frees when its holder exits, crashes included. Nothing is served on it.
export async function acquireMachineLock(port: number, holder = 'A Real engine'): Promise<EngineLock> {
  const server = createServer(socket => socket.destroy());
  try {
    await new Promise<void>((done, fail) => {
      server.once('error', fail);
      server.listen({ port, host: '127.0.0.1', exclusive: true }, () => done());
    });
  } catch (error) {
    server.close();
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'EADDRINUSE' || code === 'EACCES') throw new EngineLockedError(`127.0.0.1:${port}`, null, `${holder} already runs on this computer, or another program holds its lock port`);
    throw error;
  }
  server.unref();
  let held = true;
  return { path: `127.0.0.1:${port}`, release() { if (held) { held = false; server.close(); } } };
}
