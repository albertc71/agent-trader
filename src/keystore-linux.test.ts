// Intent: the engine runs on Linux - the key-store commands write the desktop session's Secret Service
// keyring through @napi-rs/keyring, and the engine's own vault and key readers read the same values back.
// Each test runs against a throwaway Secret Service: a private D-Bus session (dbus-run-session), a
// scratch home and runtime folder, and a gnome-keyring-daemon whose login keyring is made and unlocked
// with a throwaway password, so the person's own session bus and keyring are never reached. No display
// variable is passed on, so the keyring can show no prompt. Skipped where those programs are missing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = resolve(fileURLToPath(new URL('..', import.meta.url)));

function onPath(program: string): boolean {
  return (process.env.PATH ?? '').split(delimiter).some(dir => {
    try { accessSync(join(dir, program), constants.X_OK); return true; } catch { return false; }
  });
}

const missing = process.platform !== 'linux' ? 'Linux only'
  : ['dbus-run-session', 'dbus-send', 'gnome-keyring-daemon'].find(program => !onPath(program)) ?? false;
const skip = missing === false ? false : (missing === 'Linux only' ? missing : `${missing} is not installed`);

const STAND_INS = {
  ETORO_APPLICATION_KEY: 'standin-demo-read-public',
  ETORO_DEMO_READ_KEY: 'standin-demo-read-private',
  ETORO_DEMO_WRITE_PUBLIC_KEY: 'standin-demo-write-public',
  ETORO_DEMO_WRITE_PRIVATE_KEY: 'standin-demo-write-private',
  FINNHUB_API_KEY: 'standin-finnhub',
  TYPESAFE_API_KEY: 'standin-typesafe',
};

// Reads through the engine's vault and key readers with no key variable set, and prints only whether
// each read matches its stand-in.
const READER = `
const { Entry } = await import(${JSON.stringify(pathToFileURL(join(repo, 'src/keyring.ts')).href)});
const { createVault, readFinnhubKey, readTypesafeKey } = await import(${JSON.stringify(pathToFileURL(join(repo, 'src/secrets.ts')).href)});
const want = JSON.parse(process.env.WANT);
const vault = createVault(Entry, 'demo');
const read = await vault.read();
const write = await vault.write();
console.log(JSON.stringify({
  readPair: read.app === want.ETORO_APPLICATION_KEY && read.user === want.ETORO_DEMO_READ_KEY,
  writePair: write.app === want.ETORO_DEMO_WRITE_PUBLIC_KEY && write.user === want.ETORO_DEMO_WRITE_PRIVATE_KEY,
  finnhub: readFinnhubKey(Entry, {}) === want.FINNHUB_API_KEY,
  typesafe: readTypesafeKey(Entry, {}) === want.TYPESAFE_API_KEY,
}));
`;

// The daemon is started and unlocked before anything asks for the Secret Service, so D-Bus activation
// never starts a locked one in its place; the script waits until it owns its bus name.
const SESSION = `
set -eu
printf '%s' throwaway-test-password | gnome-keyring-daemon --unlock --components=secrets --daemonize >/dev/null
i=0
until dbus-send --session --print-reply --dest=org.freedesktop.DBus /org/freedesktop/DBus org.freedesktop.DBus.NameHasOwner string:org.freedesktop.secrets | grep -q 'boolean true'; do
  i=$((i + 1)); [ "$i" -lt 100 ] || { echo 'the scratch Secret Service did not start' >&2; exit 9; }
  sleep 0.1
done
"$NODE" scripts/store-keys.ts
"$NODE" scripts/store-finnhub-key.ts
"$NODE" scripts/store-typesafe-key.ts
env -u ETORO_APPLICATION_KEY -u ETORO_DEMO_READ_KEY -u ETORO_DEMO_WRITE_PUBLIC_KEY -u ETORO_DEMO_WRITE_PRIVATE_KEY \\
  -u FINNHUB_API_KEY -u TYPESAFE_API_KEY "$NODE" --input-type=module -e "$READER"
`;

function scratchEnv(root: string, extra: Record<string, string>): NodeJS.ProcessEnv {
  const dirs = { HOME: 'home', XDG_RUNTIME_DIR: 'runtime', XDG_DATA_HOME: 'data', XDG_CONFIG_HOME: 'config', XDG_CACHE_HOME: 'cache' };
  for (const dir of Object.values(dirs)) mkdirSync(join(root, dir), { recursive: true, mode: 0o700 });
  return {
    PATH: process.env.PATH,
    ...Object.fromEntries(Object.entries(dirs).map(([name, dir]) => [name, join(root, dir)])),
    NODE: process.execPath,
    ...extra,
  };
}

test('Linux keyring: the key-store commands write the Secret Service keyring and the engine reads every key back', { skip }, t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-trader-keyring-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = spawnSync('dbus-run-session', ['--', 'sh', '-c', SESSION], {
    cwd: repo,
    env: scratchEnv(root, { ...STAND_INS, READER, WANT: JSON.stringify(STAND_INS) }),
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(run.status, 0, run.stderr);
  const lines = run.stdout.trim().split('\n');
  assert.deepEqual(lines.slice(0, 3), [
    'Stored 4 keyring entries under agent-trader: etoro-demo-read-api-key, etoro-demo-read-user-key, etoro-demo-write-api-key, etoro-demo-write-user-key',
    'Stored keyring entry finnhub-api-key under agent-trader',
    'Stored keyring entry typesafe-api-key under agent-trader',
  ]);
  assert.deepEqual(JSON.parse(lines[3]), { readPair: true, writePair: true, finnhub: true, typesafe: true });
  // The keys outlive the session in the scratch login keyring, which holds none of them as plain text.
  const keyring = readFileSync(join(root, 'data', 'keyrings', 'login.keyring'));
  for (const value of Object.values(STAND_INS)) assert.equal(keyring.includes(value), false, 'a key is kept as plain text');
  for (const value of Object.values(STAND_INS)) assert.equal(run.stdout.includes(value) || run.stderr.includes(value), false, 'a key was printed');
});

// The kernel keyring's entries for this app, by description, as /proc/keys lists them for this user.
const kernelEntries = () => readFileSync('/proc/keys', 'utf8').split('\n').filter(line => line.includes('@agent-trader')).length;

test('Linux keyring: with no Secret Service to reach, storing the Demo keys fails, prints no key and leaves nothing in the kernel keyring', { skip }, t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-trader-keyring-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const before = kernelEntries();
  const run = spawnSync(process.execPath, ['scripts/store-keys.ts'], {
    cwd: repo,
    env: scratchEnv(root, { ...STAND_INS, DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(root, 'runtime', 'no-bus')}` }),
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, '');
  for (const value of Object.values(STAND_INS)) assert.equal(run.stderr.includes(value), false, 'a key was printed');
  assert.equal(kernelEntries(), before, 'a key went to the kernel keyring, which forgets it at the next restart');
});
