import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { boundary, windowsBoundary, workers } from './isolation.mjs';
import os from 'node:os';
import path from 'node:path';
import { digest, failedSuite, results } from './results.mjs';

const windows = process.platform === 'win32';
const status = { stage: 'isolation', node: process.version, platform: process.platform, arch: process.arch };

function npm(args, overrides = {}) {
  return spawn(process.execPath, [process.env.PLATFORM_NPM, '--offline', '--no-audit', '--no-fund', ...args], {
    env: { ...process.env, ...overrides }, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function run(stage, args, suite, env = {}) {
  status.stage = stage;
  const child = npm(args, suite ? { ...env, NODE_OPTIONS: '--test-reporter=tap' } : env);
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.resume();
  const [code] = await once(child, 'close');
  if (code !== 0) {
    status.details = failedSuite(stage, suite ? output : '', code);
    throw new Error(stage);
  }
  if (suite) status[stage] = results(output, suite);
  else status[stage] = true;
  return output.trim();
}

async function installed(exe, sha) {
  status.stage = 'candidate';
  assert(path.isAbsolute(exe) && /^[a-f0-9]{64}$/.test(sha));
  assert(!/setup|installer/i.test(path.basename(exe)));
  status.executable = await digest(exe, sha);
  // Load the actual unpacked binding, never resolve through the checkout or construct an Entry.
  const resources = path.resolve(path.dirname(exe), process.platform === 'darwin' ? '../Resources' : 'resources');
  const unpacked = path.join(resources, 'app.asar.unpacked', 'node_modules', '@napi-rs');
  const modules = fs.readdirSync(unpacked, { recursive: true }).filter(name => name.endsWith('.node') && name.includes('keyring'));
  assert.equal(modules.length, 1);
  const { createRequire } = await import('node:module');
  assert.equal(typeof createRequire(import.meta.url)(path.join(unpacked, modules[0])).Entry, 'function');
  status.native = 'loaded';
  await run('installed', ['--prefix', 'desktop', 'run', 'test:e2e'], 'installed', { AGENT_TRADER_DESKTOP_EXE: exe });
  await digest(exe, sha);
}

async function main() {
  await (windows ? windowsBoundary() : boundary());
  status.boundary = 'outside denied, private loopback available';
  status.npm = await run('npm', ['--version']);
  assert(/^\d+\.\d+\.\d+$/.test(status.npm));
  await run('guards', ['run', 'test:platform'], 'guards');
  await run('rootInstall', ['ci']);
  await run('desktopInstall', ['--prefix', 'desktop', 'ci']);
  // Redirect calls at the native binding's JS boundary in the two disposable installs. Even a
  // swallowed vault error leaves an attempt signal outside the calling process.
  const attempt = JSON.stringify(process.env.PLATFORM_ATTEMPT ?? '/scratch/credential-attempt');
  for (const prefix of ['', 'desktop']) {
    const entry = path.join(prefix, 'node_modules/@napi-rs/keyring/index.js');
    fs.appendFileSync(entry, `
      function denied() {
        require('node:fs').writeFileSync(${attempt}, 'denied');
        throw new Error('offline credential access refused');
      }
      module.exports = { ...module.exports, Entry: denied, AsyncEntry: denied, findCredentials: denied, findCredentialsAsync: denied };
    `);
  }
  await run('rootCheck', ['run', 'check']);
  await run('root', ['test'], 'root');
  status.stage = 'dashboard';
  const { recorded } = await import('./cli.mjs');
  await recorded(npm);
  status.dashboard = 'recorded AAPL 0.0487 at 205.02, clean shutdown and lock reuse';
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ibkr-'));
  const paper = await run('paper', ['run', 'ibkr:paper', '--', '--stand-in', '--once', '--data', data]);
  const answer = JSON.parse(paper.split('\n').at(-1));
  assert.equal(answer.connection, 'confirmed');
  assert.equal(answer.error, null);
  status.paper = 'confirmed stand-in';
  if (process.env.PLATFORM_SCOPE === 'cli') return;
  await run('desktopCheck', ['--prefix', 'desktop', 'run', 'check']);
  await run('requests', ['--prefix', 'desktop', 'test'], 'requests');
  await run('dependencies', ['--prefix', 'desktop', 'run', 'test:dependencies'], 'dependencies');
  const version = JSON.parse(fs.readFileSync('desktop/node_modules/electron/package.json')).version;
  assert(/^\d+\.\d+\.\d+$/.test(version));
  status.electron = version;
  await run('source', ['--prefix', 'desktop', 'run', 'test:e2e'], 'source');
  if (process.env.PLATFORM_EXE) await installed(process.env.PLATFORM_EXE, process.env.PLATFORM_SHA);
  else if (windows && process.env.PLATFORM_SCOPE === 'full') {
    await run('distribution', ['--prefix', 'desktop', 'run', 'dist']);
    const files = fs.readdirSync('desktop/release').filter(name => /^agent-trader Setup [\d.]+\.exe$/.test(name));
    assert.equal(files.length, 1);
    const installer = path.resolve('desktop/release', files[0]);
    status.installer = await digest(installer);
    const built = path.resolve('desktop/release/win-unpacked/agent-trader.exe');
    const expected = await digest(built);
    const dest = path.join(os.tmpdir(), 'installed');
    assert(!fs.existsSync(dest));
    await digest(installer, status.installer);
    assert.equal((await once(spawn(installer, ['/S', `/D=${dest}`], { stdio: 'ignore' }), 'close'))[0], 0);
    await installed(path.join(dest, 'agent-trader.exe'), expected);
  }
}

try {
  const before = process.platform === 'linux' ? workers() : [];
  await main();
  status.stage = 'cleanup';
  // Never open the worker's mutable Git directory with the host's permissions.
  assert.equal(execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }), '');
  for (const store of ['data', 'data-real']) assert(!fs.existsSync(store));
  // The Windows launcher finds leftover processes in the guest's own process audit instead.
  if (!windows) assert(workers().every(id => before.includes(id)));
  status.cleanup = true;
  status.stage = 'complete';
} catch (error) {
  status.failure = error instanceof assert.AssertionError ? 'assertion' : 'execution';
  process.exitCode = 1;
}
console.log(JSON.stringify(status));
