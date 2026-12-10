import { spawn } from 'node:child_process';
import { closeSync, fstatSync, openSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

interface PrivateOutput {
  write(json: string): Promise<void>;
  close(verify?: boolean): Promise<void>;
}

// FileShare.None keeps the checked file open for the entire read, without following its path again.
const writeWindowsResult = `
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
    [Console]::OpenStandardInput().CopyTo($file)
  } finally {
    $file.Dispose()
  }
`;

async function openWindowsOutput(path: string): Promise<PrivateOutput> {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot) throw new Error('Windows ACL check unavailable');
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const child = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', writeWindowsResult], {
    env: { SystemRoot: systemRoot, AGENT_TRADER_PROBE_OUTPUT: resolve(path) }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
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
    async close(verify) {
      if (!child.stdin.writableEnded) child.stdin.end();
      const status = await awaitClose();
      if (verify && (status !== 0 || inputFailed)) throw new Error('Could not close private result');
    },
  };
}

export async function openPrivateOutput(path: string): Promise<PrivateOutput> {
  if (process.platform === 'win32') return openWindowsOutput(path);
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
