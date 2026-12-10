import { spawnSync } from 'node:child_process';
import { closeSync, fstatSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { probeRealAccount } from '../src/broker/adapters/etoro/real-read-probe.ts';
import { usable } from '../src/keystore.ts';

const usage = 'Usage: npm run probe:real-read -- --out <new private JSON file>';

function checkPrivateOutput(path: string, file: number) {
  if (process.platform !== 'win32') {
    const { mode, uid } = fstatSync(file);
    if ((mode & 0o077) !== 0 || uid !== process.getuid?.()) throw new Error('Result file is not private');
    return;
  }
  // Windows ignores the POSIX mode on open; check the actual inherited ACL before making a request.
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot) throw new Error('Windows ACL check unavailable');
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const check = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $acl = [IO.File]::GetAccessControl($env:AGENT_TRADER_PROBE_OUTPUT)
    $sidType = [Security.Principal.SecurityIdentifier]
    if ($acl.GetOwner($sidType).Value -ne $sid) { exit 1 }
    $allowed = @($sid, 'S-1-5-18', 'S-1-5-32-544')
    foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {
      if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $allowed) { exit 1 }
    }
  `], { env: { SystemRoot: systemRoot, AGENT_TRADER_PROBE_OUTPUT: resolve(path) }, stdio: 'ignore', timeout: 20000, windowsHide: true });
  if (check.status !== 0) throw new Error('Could not verify private result ACL');
}

async function run(): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({ options: { out: { type: 'string' }, help: { type: 'boolean' } } }));
  } catch {
    console.error(usage);
    return 2;
  }
  if (values.help) {
    console.log(usage);
    return 0;
  }
  if (!values.out) {
    console.error(usage);
    return 2;
  }

  const app = process.env.ETORO_REAL_READ_PUBLIC_KEY;
  const user = process.env.ETORO_REAL_READ_PRIVATE_KEY;
  delete process.env.ETORO_REAL_READ_PUBLIC_KEY;
  delete process.env.ETORO_REAL_READ_PRIVATE_KEY;
  if (!usable(app) || !usable(user)) {
    console.error('Supply the Real Read pair through the process environment. No request was sent.');
    return 2;
  }

  let output;
  try {
    output = openSync(values.out, 'wx', 0o600);
    try {
      checkPrivateOutput(values.out, output);
    } catch (error) {
      closeSync(output);
      unlinkSync(values.out);
      throw error;
    }
  } catch {
    console.error('Could not create a new private result file. No request was sent.');
    return 2;
  }
  try {
    const report = await probeRealAccount({ app, user });
    writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
    return report.complete ? 0 : 1;
  } finally {
    closeSync(output);
  }
}

try {
  process.exitCode = await run();
} catch {
  console.error('The Real read probe could not finish. Check the private result file before any rerun.');
  process.exitCode = 1;
}
