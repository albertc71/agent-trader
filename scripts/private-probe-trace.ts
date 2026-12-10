import { spawn } from 'node:child_process';
import { closeSync, fstatSync, fsyncSync, openSync, realpathSync, writeSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { WATCHLIST } from '../src/watchlist.ts';

export type TraceCode = 'ARGS_OK' | 'ARGS_REJECTED' | 'ARGS_HELP' | 'READ_PAIR_PRESENT' | 'READ_PAIR_UNUSABLE' |
  'PRIVATE_OUT_READY' | 'PRIVATE_OUT_REFUSED' | 'PROBE_ENTER' | 'OUTPUT_COMPLETE' | 'OUTPUT_FAILED';

const repository = realpathSync(fileURLToPath(new URL('..', import.meta.url)));

export function privateProbePath(path: string): string {
  if (!isAbsolute(path)) throw new Error('Absolute path required');
  const parent = realpathSync(resolve(path, '..'));
  const inside = relative(repository, parent);
  if (!inside || (inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside))) throw new Error('Path must be outside the repository');
  return join(parent, basename(path));
}

const windowsTrace = `
$ErrorActionPreference = 'Stop'
$file = [IO.File]::Open($env:AGENT_TRADER_PROBE_OUTPUT, 'CreateNew', 'ReadWrite', 'None')
try {
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $acl = $file.GetAccessControl()
  $sidType = [Security.Principal.SecurityIdentifier]
  if ($acl.GetOwner($sidType).Value -ne $sid) { exit 1 }
  $allowed = @($sid, 'S-1-5-18', 'S-1-5-32-544')
  foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {
    if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $allowed) { exit 1 }
  }
  [Console]::WriteLine('ready')
  [Console]::Out.Flush()
  while ($null -ne ($line = [Console]::ReadLine())) {
    $bytes = [Text.Encoding]::ASCII.GetBytes($line + "\u000a")
    $file.Write($bytes, 0, $bytes.Length)
    $file.Flush($true)
    [Console]::WriteLine('ok')
    [Console]::Out.Flush()
  }
} finally { $file.Dispose() }
`;

interface Sink { line(value: string): Promise<void>; close(): Promise<void> }

async function openSink(path: string): Promise<Sink> {
  if (process.platform !== 'win32') {
    const fd = openSync(path, 'wx', 0o600);
    try {
      const stat = fstatSync(fd);
      if ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) throw new Error('Trace is not private');
      return { async line(value) { const bytes = Buffer.from(`${value}\n`, 'ascii'); if (writeSync(fd, bytes) !== bytes.length) throw new Error('Short trace write'); fsyncSync(fd); }, async close() { closeSync(fd); } };
    } catch (error) { closeSync(fd); throw error; }
  }
  const root = process.env.SystemRoot;
  if (!root) throw new Error('Windows ACL check unavailable');
  const child = spawn(join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', windowsTrace],
    { env: { SystemRoot: root, AGENT_TRADER_PROBE_OUTPUT: path }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  let inputFailed = false;
  child.stdin.on('error', () => { inputFailed = true; });
  const exit = new Promise<number | null>(done => { child.once('error', () => done(null)); child.once('close', done); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function next(): Promise<string | undefined> {
    let alarm: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        lines.next().then(result => result.value),
        exit.then(() => undefined),
        new Promise<undefined>(done => { alarm = setTimeout(() => { child.kill(); done(undefined); }, 20000); }),
      ]);
    } finally { if (alarm) clearTimeout(alarm); }
  }
  if (await next() !== 'ready') { child.stdin.end(); await exit; throw new Error('Could not verify private trace'); }
  return {
    async line(value) {
      if (inputFailed) throw new Error('Could not save trace');
      child.stdin.write(`${value}\n`);
      if (await next() !== 'ok' || inputFailed) throw new Error('Could not save trace');
    },
    async close() { child.stdin.end(); if (await exit !== 0 || inputFailed) throw new Error('Could not close trace'); },
  };
}

export async function openProbeTrace(path: string) {
  const sink = await openSink(privateProbePath(path));
  let failed = false;
  let count = 0;
  async function line(value: string) {
    if (failed) throw new Error('Trace unavailable');
    try { await sink.line(value); } catch (error) { failed = true; throw error; }
  }
  try { await line('REAL_READ_DIAGNOSTICS_V1'); } catch (error) { await sink.close().catch(() => {}); throw error; }
  return {
    line: (code: TraceCode) => line(code),
    async start() {
      if (count >= WATCHLIST.length + 2) { failed = true; throw new Error('Trace request bound exceeded'); }
      await line(`REQUEST_START ${count + 1}`);
      count++;
    },
    async finish() { if (!failed) await line(`REQUEST_TOTAL ${count}`); },
    async close() { await sink.close(); },
  };
}
