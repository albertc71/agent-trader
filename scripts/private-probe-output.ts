import { spawn } from 'node:child_process';
import { closeSync, fstatSync, openSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { checkPrivateParent, windowsCheckedClose, windowsCheckedOpen } from './private-probe-privacy.ts';

interface PrivateOutput {
  write(json: string): Promise<void>;
  close(): Promise<void>;
}

const writeWindowsResult = `${windowsCheckedOpen}
    [Console]::WriteLine('ready')
    [Console]::Out.Flush()
    [Console]::OpenStandardInput().CopyTo($file)
${windowsCheckedClose}`;

async function openWindowsOutput(path: string, privateParent: boolean): Promise<PrivateOutput> {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot) throw new Error('Windows ACL check unavailable');
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const child = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', writeWindowsResult], {
    env: { SystemRoot: systemRoot, AGENT_TRADER_PROBE_OUTPUT: resolve(path), AGENT_TRADER_PROBE_PRIVATE_PARENT: privateParent ? '1' : '0' }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  });
  const exit = new Promise<number | null>(done => {
    child.once('error', () => done(null));
    child.once('close', done);
  });
  let inputFailed = false;
  child.stdin.on('error', () => { inputFailed = true; });
  async function awaitClose() {
    const alarm = setTimeout(() => child.kill(), 20000);
    try { return await exit; } finally { clearTimeout(alarm); }
  }
  const ready = await new Promise<boolean>(done => {
    const lines = createInterface({ input: child.stdout });
    const alarm = setTimeout(() => { child.kill(); finish(false); }, 20000);
    const finish = (ok: boolean) => { clearTimeout(alarm); done(ok); lines.close(); };
    lines.once('line', line => finish(line === 'ready'));
    lines.once('close', () => finish(false));
    void exit.then(() => finish(false));
  });
  if (!ready) {
    child.stdin.end();
    await awaitClose();
    throw new Error('Could not verify private result ACL');
  }
  return {
    async write(json) {
      child.stdin.end(json);
      if (await awaitClose() !== 0 || inputFailed) throw new Error('Could not save private result');
    },
    async close() {
      if (!child.stdin.writableEnded) child.stdin.end();
      await awaitClose();
    },
  };
}

export async function openPrivateOutput(path: string, privateParent = false): Promise<PrivateOutput> {
  if (process.platform === 'win32') return openWindowsOutput(path, privateParent);
  if (privateParent) checkPrivateParent(path);
  const file = openSync(path, 'wx', 0o600);
  try {
    const { mode, uid } = fstatSync(file);
    if ((mode & 0o077) !== 0 || uid !== process.getuid?.()) throw new Error('Result file is not private');
    return {
      async write(json) { writeFileSync(file, json); },
      async close() { closeSync(file); },
    };
  } catch (error) {
    closeSync(file);
    throw error;
  }
}
