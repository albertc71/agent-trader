// Runs inside the Windows guest as the standard test user, started by a scheduled task in that user's
// interactive session. The launcher wrote this file and payload.tar as the guest agent's account and checked
// their hashes; extracting here makes the user own every file it then runs, as Git and npm expect.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const stage = path.dirname(fileURLToPath(import.meta.url));
const base = path.dirname(stage);
const out = path.join(base, 'out');
const config = JSON.parse(fs.readFileSync(path.join(stage, 'config.json'), 'utf8'));
const finish = code => fs.writeFileSync(path.join(out, 'done'), JSON.stringify({ code }));

// The launcher reads this process number before anything from the tested commit runs, and audits its
// descendants; it writes go once it has the number.
fs.writeFileSync(path.join(out, 'pid'), String(process.pid));
const go = path.join(stage, 'go');
const deadline = Date.now() + 120_000;
while (!fs.existsSync(go)) {
  if (Date.now() > deadline) { finish('no-go'); process.exit(1); }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
}

const local = process.env.LOCALAPPDATA;
const electron = path.join(local, 'electron', 'Cache');
fs.mkdirSync(electron, { recursive: true });
const tar = path.join(process.env.SystemRoot, 'System32', 'tar.exe');
for (const [member, into, strip] of [['work', base, 0], ['npm', base, 0], ['builder', base, 0], ['electron', electron, 1]]) {
  const args = ['-x', '-f', path.join(stage, 'payload.tar'), '-C', into, ...(strip ? ['--strip-components', String(strip)] : []), member];
  if (spawnSync(tar, args, { stdio: 'ignore', windowsHide: true }).status !== 0) { finish('extract'); process.exit(1); }
}

const keep = ['SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'OS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER',
  'PROCESSOR_LEVEL', 'PROCESSOR_REVISION', 'NUMBER_OF_PROCESSORS', 'USERNAME', 'USERDOMAIN', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles',
  'CommonProgramFiles(x86)', 'CommonProgramW6432', 'ALLUSERSPROFILE', 'PUBLIC', 'COMPUTERNAME'];
const env = Object.fromEntries(keep.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]));
const node = path.dirname(process.execPath);
Object.assign(env, {
  // Only Node, Git's command folder and Windows itself; nothing the user may have installed.
  Path: [node, config.git, path.join(env.SystemRoot, 'System32'), env.SystemRoot, path.join(env.SystemRoot, 'System32', 'Wbem'),
    path.join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0')].join(';'),
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL', GIT_TERMINAL_PROMPT: '0',
  npm_config_update_notifier: 'false', npm_config_cache: path.join(base, 'npm'), npm_config_offline: 'true',
  electron_config_cache: electron, ELECTRON_BUILDER_CACHE: path.join(base, 'builder'),
  PLATFORM_NPM: path.join(node, 'node_modules', 'npm', 'bin', 'npm-cli.js'), PLATFORM_PROBE: String(config.probe),
  PLATFORM_SCOPE: config.scope, PLATFORM_FIXTURES: config.fixtures, PLATFORM_ATTEMPT: path.join(out, 'credential-attempt'),
});

try { fs.mkdirSync(config.fixtures); }
catch { finish('fixtures'); process.exit(1); }
const child = spawn(process.execPath, ['scripts/platform/worker.mjs'], {
  cwd: path.join(base, 'work'), env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
});
// The launcher reads at most 16 KiB and one byte more, so a longer answer reads as too long, never as cut short.
const chunks = [];
let size = 0;
child.stdout.on('data', data => { if (size <= 16384) { chunks.push(data); size += data.length; } });
child.on('close', code => {
  fs.writeFileSync(path.join(out, 'result.json'), Buffer.concat(chunks).subarray(0, 16385));
  finish(code);
});
