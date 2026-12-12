import { audit } from './audit.mjs';
import { evidence } from './evidence.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

// Only carry the tarballs named by integrity, not the user's npm index, logs or configuration.
function caches(work, scratch) {
  const source = process.env.PLATFORM_CACHE || path.join(os.homedir(), '.npm');
  for (const name of ['package-lock.json', 'desktop/package-lock.json']) {
    const lock = JSON.parse(fs.readFileSync(path.join(work, name)));
    for (const pkg of Object.values(lock.packages)) {
      if (!pkg.integrity) continue;
      assert(/^sha512-[A-Za-z0-9+/]{86}==$/.test(pkg.integrity));
      const hex = Buffer.from(pkg.integrity.slice(7), 'base64').toString('hex');
      const file = path.join('_cacache/content-v2/sha512', hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
      const target = path.join(scratch, 'npm', file);
      if (!fs.existsSync(path.join(source, file))) continue;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(source, file), target);
    }
  }
  const version = JSON.parse(fs.readFileSync(path.join(work, 'desktop/package-lock.json'))).packages['node_modules/electron'].version;
  assert(/^\d+\.\d+\.\d+$/.test(version));
  const dir = createHash('sha256').update(`https://github.com/electron/electron/releases/download/v${version}`).digest('hex');
  const archive = `electron-v${version}-${process.platform}-${process.arch}.zip`;
  fs.mkdirSync(path.join(scratch, 'electron', dir), { recursive: true });
  fs.copyFileSync(path.join(process.env.PLATFORM_ELECTRON || path.join(os.homedir(), '.cache/electron'), dir, archive), path.join(scratch, 'electron', dir, archive));
}

export async function linux(work, scratch, scope, candidate, signal) {
  assert(process.getuid() !== 0);
  const trace = process.env.PLATFORM_STRACE || '/usr/bin/strace';
  for (const file of [trace, '/usr/bin/bwrap', '/usr/bin/xvfb-run', '/usr/bin/Xvfb', '/usr/bin/xauth']) {
    if (!fs.existsSync(file)) return { result: 'blocked', stage: 'isolation', reason: 'missing-sandbox-tool' };
  }
  caches(work, scratch);
  const node = path.dirname(path.dirname(process.execPath));
  const npm = path.join(node, 'lib/node_modules/npm');
  assert(fs.existsSync(path.join(npm, 'bin/npm-cli.js')));
  const args = ['--unshare-all', '--hostname', 'offline', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--clearenv',
    '--ro-bind', trace, '/usr/bin/strace', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/dev/shm', '--tmpfs', '/tmp', '--dir', '/run', '--dir', '/var/lib/xkb', '--dir', '/tmp/.X11-unix',
    '--bind', work, '/work', '--bind', scratch, '/scratch', '--chdir', '/work',
    '--ro-bind', process.execPath, '/usr/bin/node', '--ro-bind', npm, '/npm', '--symlink', '/npm/bin/npm-cli.js', '/usr/bin/npm',
    '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64'];
  for (const dir of ['/usr/lib', '/usr/lib64', '/usr/share/X11', '/usr/share/xkeyboard-config-2', '/usr/share/fonts', '/usr/share/fontconfig', '/usr/share/glib-2.0', '/usr/share/zoneinfo', '/usr/share/git-core', '/etc/fonts', '/etc/ld.so.cache']) {
    if (fs.existsSync(dir)) args.push('--ro-bind', dir, dir);
  }
  for (const tool of 'sh bash env git uname xvfb-run Xvfb xkbcomp xauth mcookie awk stty fmt getopt mktemp cat sleep rm mkdir sed grep cut tr which head dirname basename touch chmod cp mv id sort wc ps readlink find ln tar gzip expr dd od'.split(' ')) {
    const file = `/usr/bin/${tool}`;
    if (fs.existsSync(file)) args.push('--ro-bind', file, file);
  }
  fs.writeFileSync(path.join(scratch, 'passwd'), `tester:x:${process.getuid()}:${process.getgid()}::/scratch/home:/bin/sh\n`);
  fs.writeFileSync(path.join(scratch, 'hosts'), '127.0.0.1 localhost offline\n::1 localhost\n');
  fs.writeFileSync(path.join(scratch, 'nsswitch.conf'), 'hosts: files dns\n');
  // Unknown names must reach a traced denial, not disappear as a caught hosts-file miss.
  fs.writeFileSync(path.join(scratch, 'resolv.conf'), 'nameserver 127.0.0.1\noptions attempts:1 timeout:1\n');
  for (const file of ['passwd', 'hosts', 'nsswitch.conf', 'resolv.conf']) args.push('--ro-bind', path.join(scratch, file), `/etc/${file}`);
  fs.mkdirSync(path.join(scratch, 'home'));
  if (candidate) {
    const dir = path.dirname(candidate.exe);
    assert.equal(fs.realpathSync(candidate.exe), candidate.exe);
    assert.equal(path.basename(candidate.exe), 'agent-trader');
    // Never mount the executable's parent: it may be a home directory or shared downloads folder.
    for (const entry of ['agent-trader', 'chrome-sandbox', 'chrome_crashpad_handler', 'icudtl.dat', 'locales',
      'resources/app.asar', 'resources/app.asar.unpacked', 'resources.pak', 'chrome_100_percent.pak', 'chrome_200_percent.pak',
      'libEGL.so', 'libGLESv2.so', 'libffmpeg.so', 'libvk_swiftshader.so', 'libvulkan.so.1', 'snapshot_blob.bin',
      'v8_context_snapshot.bin', 'vk_swiftshader_icd.json']) {
      const file = path.join(dir, entry);
      if (!fs.existsSync(file)) continue;
      assert.equal(fs.realpathSync(file), file);
      args.push('--ro-bind', file, `/candidate/${entry}`);
    }
  }
  const server = net.createServer(socket => socket.destroy()).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const env = {
      HOME: '/scratch/home', PATH: '/usr/bin', LANG: 'C.UTF-8', USER: 'tester', TMPDIR: '/tmp',
      XDG_CONFIG_HOME: '/scratch/config', XDG_CACHE_HOME: '/scratch/cache', XDG_DATA_HOME: '/scratch/data',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
      npm_config_update_notifier: 'false', npm_config_cache: '/scratch/npm', npm_config_offline: 'true', electron_config_cache: '/scratch/electron',
      PLATFORM_NPM: '/npm/bin/npm-cli.js', PLATFORM_PROBE: String(server.address().port), PLATFORM_SCOPE: scope,
      ...Object.fromEntries(['net', 'pid', 'mnt', 'ipc'].map(name => [`PLATFORM_HOST_${name}`, fs.readlinkSync(`/proc/self/ns/${name}`)])),
      ...(candidate && { PLATFORM_EXE: `/candidate/${path.basename(candidate.exe)}`, PLATFORM_SHA: candidate.sha }),
    };
    for (const [key, value] of Object.entries(env)) args.push('--setenv', key, value);
    args.push('/usr/bin/xvfb-run', '-a', '-s', '-screen 0 1600x1000x24 -nolisten tcp',
      'strace', '-f', '-qq', '--seccomp-bpf', '-s', '256',
      '-e', 'trace=bind,getsockname,connect,sendto,sendmsg,sendmmsg,execve,execveat,keyctl,add_key,request_key',
      '/usr/bin/node', 'scripts/platform/worker.mjs');
    signal.throwIfAborted();
    const child = spawn('/usr/bin/bwrap', args, { env: {}, stdio: ['ignore', 'pipe', 'pipe'], timeout: 35 * 60_000, killSignal: 'SIGKILL' });
    const stop = () => child.kill('SIGKILL');
    signal.addEventListener('abort', stop, { once: true });
    let text = '';
    child.stdout.on('data', data => { if (text.length <= 16384) text += data; });
    const audited = audit(child.stderr, server.address().port);
    const [code] = await once(child, 'close');
    signal.removeEventListener('abort', stop);
    signal.throwIfAborted();
    const violation = await audited;
    if (violation === 'launcher-unavailable') return { result: 'blocked', stage: 'isolation', reason: violation };
    if (fs.existsSync(path.join(scratch, 'credential-attempt'))) return { result: 'failed', stage: 'audit', reason: 'credential-attempt' };
    if (violation && violation !== 'audit-unavailable') return { result: 'failed', stage: 'audit', reason: violation };
    const report = evidence(text, code, scope, candidate);
    if (violation && !report.result) return { result: 'failed', stage: 'audit', reason: violation };
    return report;
  } finally { server.close(); }
}
