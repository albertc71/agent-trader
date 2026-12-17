// Offline platform checks inside a Windows 11 virtual machine, driven from a Linux x64 host through QEMU's
// monitor (QMP) and guest agent (QGA). See docs/platform-checks.md, "Windows 11 guest".
//
//   npm run platform:windows -- [full|source|cli]   run one round and print one JSON result
//   npm run platform:windows -- prepare             fill the Windows caches from the lockfiles (network)
//
// A round reverts the VM to its clean snapshot, boots it with the network cable unplugged, checks the VM's
// devices and the guest session from outside, copies a hash-checked payload in, runs the platform worker
// as the standard test user in that user's interactive session, reads the guest's own security audit, then
// stops the VM and reverts it again. No key, account or network reaches the guest.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { evidence } from './evidence.mjs';
import { agent, monitor } from './guest.mjs';
import { digest } from './results.mjs';
import { snapshot } from './snapshot.mjs';
import { auditWindows, readEvents } from './windows-audit.mjs';
import { windowsFixtures } from './windows-fixtures.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const home = os.homedir();
const caches = {
  npm: process.env.PLATFORM_CACHE || path.join(home, '.npm'),
  electron: process.env.PLATFORM_ELECTRON || path.join(home, '.cache/electron'),
  builder: process.env.PLATFORM_BUILDER || path.join(home, '.cache/electron-builder'),
};
// electron-builder fetches these for an NSIS build on Windows x64 and checks each against the SHA-256
// pinned in its own source, here and again when it reads its archive cache. Pinned for the locked version.
const BUILDER = '26.18.0';
const builderTools = [
  ['7zip@1.0.0', '7zip-win-x64.tar.gz', 'be071f15bd6da2f78fe81c6ddef2009b0c4d8a51f36b780cb806c7e6df95e1b3'],
  ['nsis-3.0.4.1', 'nsis-3.0.4.1.7z', '9877df902530f96357d13a7a31ae2b9df67f48b11ffc9a1700a7c961574ec5fa'],
  ['nsis-resources-3.4.1', 'nsis-resources-3.4.1.7z', '593a9a92ef958321293ac6a2ee61e64bf1bd543142a5bd6b3d310709cc924103'],
];
const builderUrl = 'https://github.com/electron-userland/electron-builder-binaries/releases/download';
const electronUrl = version => `https://github.com/electron/electron/releases/download/v${version}`;
const limits = { cli: 60, source: 90, full: 150 };

const git = (...args) => execFileSync('git', args, { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' }).trim();
const sha256 = file => digest(file);
const lock = name => JSON.parse(fs.readFileSync(path.join(name, 'package-lock.json')));

// npm's os and cpu fields, including negations such as "!win32".
const allows = (list, value) => !list || list.includes(value) || (list.every(entry => entry.startsWith('!')) && !list.includes(`!${value}`));
function* tarballs(root) {
  for (const name of ['.', 'desktop']) {
    for (const [key, pkg] of Object.entries(lock(path.join(root, name)).packages)) {
      if (!key || !pkg.integrity || !allows(pkg.os, 'win32') || !allows(pkg.cpu, 'x64')) continue;
      assert(/^sha512-[A-Za-z0-9+/]{86}==$/.test(pkg.integrity));
      const hex = Buffer.from(pkg.integrity.slice(7), 'base64').toString('hex');
      yield path.join('_cacache/content-v2/sha512', hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
    }
  }
}
function electronArchive(root) {
  const version = lock(path.join(root, 'desktop')).packages['node_modules/electron'].version;
  assert(/^\d+\.\d+\.\d+$/.test(version));
  const dir = createHash('sha256').update(electronUrl(version)).digest('hex');
  return { version, dir, file: `electron-v${version}-win32-x64.zip` };
}
function builderVersion(root) {
  assert.equal(lock(path.join(root, 'desktop')).packages['node_modules/electron-builder'].version, BUILDER, 'electron-builder changed: update its Windows tool list');
}

// Copy only what the two lockfiles name, the one Electron archive and the pinned builder archives.
async function stagePayload(work, payload, scope) {
  fs.renameSync(work, path.join(payload, 'work'));
  const root = path.join(payload, 'work');
  for (const file of new Set(tarballs(root))) {
    const target = path.join(payload, 'npm', file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(caches.npm, file), target);
  }
  const archive = electronArchive(root);
  const electron = path.join(payload, 'electron', archive.dir);
  fs.mkdirSync(electron, { recursive: true });
  fs.copyFileSync(path.join(caches.electron, archive.dir, archive.file), path.join(electron, archive.file));
  // electron-builder asks the network for SHASUMS256.txt unless one is seeded beside its cache. The
  // desktop install checks this same archive against the checksums locked inside the electron package
  // before any build reads it, so the seeded line can name the archive's own hash.
  fs.writeFileSync(path.join(payload, 'electron', `SHASUMS256.txt-${archive.version}`), `${await sha256(path.join(electron, archive.file))} *${archive.file}\n`);
  fs.mkdirSync(path.join(payload, 'builder'));
  if (scope === 'full') {
    builderVersion(root);
    for (const [release, file, hash] of builderTools) {
      fs.mkdirSync(path.join(payload, 'builder', release));
      const target = path.join(payload, 'builder', release, file);
      fs.copyFileSync(path.join(caches.builder, release, file), target);
      await sha256(target).then(actual => assert.equal(actual, hash));
    }
  }
}

// One round at a time per VM folder, across every project that uses it: flock(1) holds the lock for as
// long as this process keeps the pipe open, and drops it if the process dies. The command it runs prints
// only once the lock is held; exit status 75 alone means another round holds it.
async function hold(vm) {
  const holder = spawn('flock', ['--nonblocking', '--conflict-exit-code', '75', path.join(vm, '.platform.lock'),
    'sh', '-c', 'echo held && exec head -c 1'], { stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = once(holder, 'exit');
  const held = new Promise(resolve => holder.stdout.once('data', () => resolve('held')));
  const settled = await Promise.race([exited, held]).catch(() => null);
  if (settled === 'held') return () => { holder.stdin.end(); return exited; };
  if (settled?.[0] === 75) return null;
  holder.kill();
  throw Object.assign(new Error('lock'), { reason: 'lock-failed' });
}

// Only status is read: the programs start leaves running in the background would hold a pipe open.
function launcher(vm, ...args) {
  const read = args[0] === 'status';
  const result = spawnSync(path.join(vm.dir, vm.name), args,
    { encoding: 'utf8', timeout: 10 * 60_000, stdio: ['ignore', read ? 'pipe' : 'ignore', 'ignore'] });
  if (result.status !== 0) throw Object.assign(new Error(`launcher ${args[0]}`), { reason: `vm-${args[0]}-failed` });
  return result.stdout;
}

// Nothing of the host's may be shared with the guest: only device kinds that carry no host folder, sound,
// USB device, shared memory or socket are allowed, every character device is a socket in the VM's own run
// folder (its monitor, guest agent and TPM), and there is no remote display.
const devicesAllowed = /^(?:virtio-(?:scsi|net|serial|blk|balloon|rng|vga|gpu|keyboard|mouse|tablet)(?:-pci)?|virtserialport|scsi-(?:hd|cd)|ide-(?:hd|cd)|ich9-ahci|qemu-xhci|usb-(?:tablet|kbd|mouse)|tpm-(?:crb|tis)|VGA|bochs-display|ramfb|e1000e?|pcie-root-port)$/;
async function devices(qmp, run) {
  const types = [];
  for (const root of ['/machine/peripheral', '/machine/peripheral-anon']) {
    for (const child of await qmp.execute('qom-list', { path: root })) {
      const type = /^child<(.+)>$/.exec(child.type)?.[1];
      if (type) types.push(type);
    }
  }
  assert(types.length && types.every(type => devicesAllowed.test(type)), 'shared-device');
  for (const { filename } of await qmp.execute('query-chardev')) {
    const socket = /^(?:disconnected:)?unix:(.+?)(?:,server=on)?$/.exec(filename)?.[1];
    assert(socket && path.dirname(socket) === run, 'shared-device');
  }
  for (const display of ['query-vnc', 'query-spice']) {
    const answer = await qmp.execute(display).catch(() => ({ enabled: false }));
    assert.equal(answer.enabled, false, 'shared-device');
  }
  // A round runs unattended beside the person's own work: the guest's screen never opens as a window.
  assert.equal((await qmp.execute('query-display-options')).type, 'none', 'not-headless');
}

const guestScript = user => `
$user = '${user}'
$os = Get-CimInstance Win32_OperatingSystem
$version = Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion'
$admins = @(Get-LocalGroupMember -SID 'S-1-5-32-544' | ForEach-Object { $_.SID.Value })
$account = Get-LocalUser -Name $user
$shells = @(Get-Process explorer -IncludeUserName -ErrorAction SilentlyContinue | Where-Object { $_.UserName -eq "$env:COMPUTERNAME\\$user" })
$sessions = @($shells | ForEach-Object { $_.SessionId } | Sort-Object -Unique)
$locked = @(Get-Process LogonUI -ErrorAction SilentlyContinue | Where-Object { $sessions -contains $_.SessionId }).Count -gt 0
$connected = @(Get-NetIPInterface | Where-Object { $_.ConnectionState -eq 'Connected' -and $_.InterfaceAlias -notlike 'Loopback*' } | ForEach-Object { $_.InterfaceAlias })
$up = @(Get-NetAdapter | Where-Object { $_.Status -ne 'Disconnected' -and $_.Status -ne 'Disabled' } | ForEach-Object { $_.Name })
$listening = @(Get-NetTCPConnection -State Listen | ForEach-Object { [int]$_.LocalPort } | Sort-Object -Unique)
$nodeDir = 'C:\\Program Files\\nodejs'
$gitDir = 'C:\\Program Files\\Git\\cmd'
[pscustomobject]@{
  caption = $os.Caption; build = [int]$os.BuildNumber; revision = [int]$version.UBR; release = $version.DisplayVersion
  arch = $os.OSArchitecture; admin = $admins -contains $account.SID.Value; enabled = $account.Enabled
  sessions = $sessions; locked = $locked; connected = $connected; up = $up; listening = $listening
  cpu = (Get-CimInstance Win32_Processor | Select-Object -First 1).Name.Trim(); cores = [int](Get-CimInstance Win32_ComputerSystem).NumberOfLogicalProcessors
  node = (& "$nodeDir\\node.exe" --version); npm = (Get-Content "$nodeDir\\node_modules\\npm\\package.json" -Raw | ConvertFrom-Json).version
  git = Test-Path "$gitDir\\git.exe"; profile = $account.SID.Value
  home = (Get-CimInstance Win32_UserProfile | Where-Object { $_.SID -eq $account.SID.Value }).LocalPath
} | ConvertTo-Json -Compress`;

// Read the guest from outside, as the agent's own account, before anything of the tested commit is inside.
function checkGuest(raw, user) {
  let facts;
  try { facts = JSON.parse(raw); } catch { assert.fail('guest-not-ready'); }
  assert(/^Microsoft Windows 11 (?:Pro|Enterprise|Education|Home)\b/.test(facts.caption), 'not-windows-11');
  assert(Number.isInteger(facts.build) && facts.build >= 22000 && /^64/.test(facts.arch), 'not-windows-11');
  assert(facts.enabled === true && facts.admin === false, 'user-not-standard');
  assert(Array.isArray(facts.sessions) && facts.sessions.length === 1 && facts.sessions[0] > 0, 'no-interactive-session');
  assert.equal(facts.locked, false, 'session-locked');
  assert(Array.isArray(facts.connected) && Array.isArray(facts.up) && Array.isArray(facts.listening) && facts.listening.every(Number.isInteger), 'missing-guest-tools');
  assert(/^v24\.\d+\.\d+$/.test(facts.node) && /^\d+\.\d+\.\d+$/.test(facts.npm) && facts.git === true, 'missing-guest-tools');
  assert(typeof facts.home === 'string' && facts.home.toLowerCase() === `c:\\users\\${user.toLowerCase()}`, 'no-interactive-session');
  return facts;
}

const ps = text => `'${text.replace(/'/g, "''")}'`;
// A fixed reason is an assertion's own message; Node adds the compared values on the lines after it.
const reasonOf = error => {
  const first = error instanceof assert.AssertionError ? error.message.split('\n')[0] : '';
  return /^[a-z][a-z0-9-]*$/.test(first) ? first : null;
};

async function round(scope, vm, user, summary, signal) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'platform-windows-'));
  let qga, qmp, started = false;
  try {
    summary.stage = 'preflight';
    summary.tested = git('rev-parse', 'HEAD');
    summary.tree = git('rev-parse', 'HEAD^{tree}');
    assert.equal(git('status', '--porcelain', '--untracked-files=no'), '', 'uncommitted-changes');
    const payload = path.join(root, 'payload');
    fs.mkdirSync(payload);
    const work = path.join(root, 'work');
    fs.mkdirSync(work);
    snapshot(work, summary.tested);
    summary.stage = 'cache';
    await stagePayload(work, payload, scope);
    const tar = path.join(root, 'payload.tar');
    execFileSync('tar', ['--create', '--file', tar, '--format', 'pax', '--owner', '0', '--group', '0', '--numeric-owner', '-C', payload, 'work', 'npm', 'electron', 'builder'], { stdio: 'ignore' });
    const payloadHash = await sha256(tar);
    const bootstrap = path.join(here, 'windows-bootstrap.mjs');
    const bootstrapHash = await sha256(bootstrap);

    summary.stage = 'vm';
    const status = launcher(vm, 'status');
    if (!/: stopped$/m.test(status)) return { result: 'blocked', reason: 'vm-busy' };
    launcher(vm, 'revert', vm.snapshot);
    started = true;
    launcher(vm, 'start', '--headless');
    summary.stage = 'isolation';
    // start returns once QEMU runs in the background; its monitor may take a moment to accept a client.
    for (const end = Date.now() + 60_000; ;) {
      try { qmp = await monitor(path.join(vm.dir, 'run/qmp.sock'), signal); break; }
      catch (error) { if (signal.aborted || Date.now() > end) throw error; await delay(1000); }
    }
    await devices(qmp, path.join(vm.dir, 'run'));

    summary.stage = 'guest';
    const deadline = Date.now() + 5 * 60_000;
    for (;;) {
      try { qga = await agent(path.join(vm.dir, 'run/qga.sock'), signal); await qga.execute('guest-ping'); break; }
      catch (error) {
        qga?.close(); qga = undefined;
        if (signal.aborted || Date.now() > deadline) throw error;
        await delay(3000);
      }
    }
    // Automatic sign-in finishes after the agent answers; wait for the user's own desktop shell. Only a
    // refusal from the agent itself is retried: a cancelled round, a closed channel or a reply that never
    // came ends the wait, since a late reply would be read as the answer to the next command.
    let facts;
    for (const end = Date.now() + 5 * 60_000; ;) {
      const answer = await qga.powershell(guestScript(user), 120_000).catch(error => {
        if (signal.aborted || !error.agent) throw error;
        return { out: '' };
      });
      try { facts = checkGuest(answer.out, user); break; }
      catch (error) {
        if (Date.now() > end || !['guest-not-ready', 'no-interactive-session', 'session-locked'].includes(reasonOf(error))) throw error;
        await delay(5000);
      }
    }
    summary.stage = 'isolation';
    assert(facts.connected.length === 0 && facts.up.length === 0, 'network-connected');
    summary.os = `${facts.caption.replace(/^Microsoft /, '')} ${facts.release ?? ''} (build ${facts.build}.${facts.revision})`.replace(/\s+/g, ' ');
    summary.cpu = `${facts.cpu} (${facts.cores} logical processors)`;

    const fixtures = await windowsFixtures(qmp, qga, user);
    await devices(qmp, path.join(vm.dir, 'run'));
    summary.stage = 'stage';
    const base = `${facts.home}\\platform-run`;
    // The outside listener's port must also be free inside the guest, where the worker's probe lands.
    let probe;
    for (let tries = 0; ; tries++) {
      probe = net.createServer(socket => socket.destroy()).listen(0, '127.0.0.1');
      await once(probe, 'listening');
      if (!facts.listening.includes(probe.address().port)) break;
      probe.close();
      assert(tries < 20, 'stage-failed');
    }
    try {
      const made = await qga.powershell(`
        if (Test-Path ${ps(base)}) { throw 'exists' }
        New-Item -ItemType Directory ${ps(`${base}\\stage`)}, ${ps(`${base}\\out`)} | Out-Null`);
      assert.equal(made.code, 0, 'stage-failed');
      await qga.push(tar, `${base}\\stage\\payload.tar`);
      await qga.push(bootstrap, `${base}\\stage\\bootstrap.mjs`);
      const config = path.join(root, 'config.json');
      fs.writeFileSync(config, JSON.stringify({ probe: probe.address().port, scope, fixtures, git: 'C:\\Program Files\\Git\\cmd' }));
      await qga.push(config, `${base}\\stage\\config.json`);
      // Checked inside the guest before anything runs, as the guide asks of every staged file.
      const hashes = await qga.powershell(`
        (Get-FileHash -Algorithm SHA256 ${ps(`${base}\\stage\\payload.tar`)}).Hash.ToLower()
        (Get-FileHash -Algorithm SHA256 ${ps(`${base}\\stage\\bootstrap.mjs`)}).Hash.ToLower()`);
      assert.deepEqual(hashes.out.trim().split(/\r?\n/), [payloadHash, bootstrapHash], 'stage-hash');

      // The guest's own security log stands in for strace: process creation and exit with command lines,
      // filtering platform connections, and reads of Credential Manager. Its display and disks stay awake.
      summary.stage = 'audit';
      const audit = await qga.powershell(`
        foreach ($setting in 'monitor-timeout-ac', 'standby-timeout-ac', 'hibernate-timeout-ac') { & powercfg.exe /change $setting 0 }
        $policy = 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\System\\Audit'
        New-Item -Force $policy | Out-Null
        Set-ItemProperty $policy ProcessCreationIncludeCmdLine_Enabled 1 -Type DWord
        foreach ($guid in '{0CCE922B-69AE-11D9-BED3-505054503030}', '{0CCE922C-69AE-11D9-BED3-505054503030}',
                          '{0CCE9226-69AE-11D9-BED3-505054503030}', '{0CCE9235-69AE-11D9-BED3-505054503030}') {
          & auditpol.exe /set /subcategory:$guid /success:enable /failure:enable | Out-Null
          if ($LASTEXITCODE) { throw 'auditpol' }
        }
        & wevtutil.exe sl Security /ms:1073741824 /rt:false | Out-Null
        if ($LASTEXITCODE) { throw 'wevtutil' }
        (Get-WinEvent -LogName Security -MaxEvents 1).RecordId`);
      assert.equal(audit.code, 0, 'audit-unavailable');
      const marker = Number(audit.out.trim());
      assert(Number.isSafeInteger(marker), 'audit-unavailable');

      summary.stage = 'run';
      const task = `agent-trader-platform-${randomBytes(4).toString('hex')}`;
      const node = 'C:\\Program Files\\nodejs\\node.exe';
      const registered = await qga.powershell(`
        $action = New-ScheduledTaskAction -Execute ${ps(node)} -Argument ${ps(`"${base}\\stage\\bootstrap.mjs"`)} -WorkingDirectory ${ps(`${base}\\stage`)}
        $principal = New-ScheduledTaskPrincipal -UserId ${ps(user)} -LogonType Interactive -RunLevel Limited
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes ${limits[scope] + 10}) -MultipleInstances IgnoreNew
        Register-ScheduledTask -TaskName ${ps(task)} -Action $action -Principal $principal -Settings $settings | Out-Null
        Start-ScheduledTask -TaskName ${ps(task)}`);
      assert.equal(registered.code, 0, 'task-failed');
      let pid;
      for (const end = Date.now() + 120_000; ;) {
        const text = (await qga.read(`${base}\\out\\pid`, 32))?.toString('utf8');
        if (text) { pid = Number(text); break; }
        assert(Date.now() < end, 'task-failed');
        await delay(1000);
      }
      assert(Number.isSafeInteger(pid) && pid > 0, 'task-failed');
      const go = path.join(root, 'go');
      fs.writeFileSync(go, '');
      await qga.push(go, `${base}\\stage\\go`);

      let done;
      for (const end = Date.now() + limits[scope] * 60_000; ;) {
        done = (await qga.read(`${base}\\out\\done`, 256))?.toString('utf8');
        if (done) break;
        if (Date.now() > end) return { result: 'failed', stage: 'worker', reason: 'timeout' };
        signal.throwIfAborted();
        await delay(5000);
      }
      // Everything in out\ is the test user's to write: a malformed answer is invalid evidence, never a reason
      // to skip the audit below.
      let code = null, text = '';
      try { code = JSON.parse(done).code; } catch {}
      try { text = (await qga.read(`${base}\\out\\result.json`, 16385) ?? Buffer.alloc(0)).toString('utf8'); } catch {}
      // Give the task's last processes time to exit before the log is read for leftovers.
      for (const end = Date.now() + 120_000; ;) {
        const state = await qga.powershell(`(Get-ScheduledTask -TaskName ${ps(task)}).State`);
        if (state.out.trim() !== 'Running' || Date.now() > end) break;
        await delay(2000);
      }
      await delay(15_000);
      const attempted = (await qga.read(`${base}\\out\\credential-attempt`, 64)) !== null;

      summary.stage = 'audit';
      // A new, unguessable file that the test user can neither create first nor open: Windows\Temp gives
      // a file's creator alone access to it.
      const dump = `C:\\Windows\\Temp\\platform-audit-${randomBytes(8).toString('hex')}.xml`;
      const query = `*[System[(EventID=4688 or EventID=4689 or EventID=5154 or EventID=5156 or EventID=5157 or EventID=5158 or EventID=5379) and EventRecordID>${marker}]]`;
      const exported = await qga.powershell(`
        $oldest = (Get-WinEvent -LogName Security -MaxEvents 1 -Oldest).RecordId
        if ($oldest -gt ${marker + 1}) { throw 'wrapped' }
        $stream = [IO.File]::Open(${ps(dump)}, 'CreateNew', 'Write', 'None')
        $writer = [IO.StreamWriter]::new($stream, [Text.UTF8Encoding]::new($false))
        try {
          $writer.WriteLine('<Events>')
          Get-WinEvent -LogName Security -FilterXPath ${ps(query)} -Oldest | ForEach-Object { $writer.WriteLine($_.ToXml()) }
          $writer.WriteLine('</Events>')
        } finally { $writer.Close() }`, 900_000);
      let violation;
      try {
        const xml = exported.code === 0 ? await qga.read(dump, 1024 * 1024 * 1024) : null;
        violation = xml ? auditWindows(readEvents(xml), pid, probe.address().port) : 'audit-unavailable';
      } catch { violation = 'audit-unavailable'; }
      if (attempted) return { result: 'failed', stage: 'audit', reason: 'credential-attempt' };
      if (violation && violation !== 'audit-unavailable') return { result: 'failed', stage: 'audit', reason: violation };
      const report = evidence(text, code, scope, undefined, { windows: true, node: facts.node });
      if (violation && !report.result) return { result: 'failed', stage: 'audit', reason: violation };
      return report;
    } finally { probe.close(); }
  } catch (error) {
    if (signal.aborted) throw error;
    const reason = typeof error?.reason === 'string' ? error.reason
      : reasonOf(error) ?? `${summary.stage}-failed`;
    const blocked = ['preflight', 'cache', 'vm', 'isolation', 'guest'].includes(summary.stage);
    return { result: blocked ? 'blocked' : 'failed', reason };
  } finally {
    qga?.close();
    qmp?.close();
    if (started) {
      // The snapshot keeps no trace of the run: everything staged or written in the guest goes with it.
      try { launcher(vm, 'stop', '--force'); launcher(vm, 'revert', vm.snapshot); summary.reverted = true; }
      catch { summary.reverted = false; }
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function prepare() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'platform-windows-prepare-'));
  try {
    const repo = git('rev-parse', '--show-toplevel');
    builderVersion(repo);
    // A clean npm configuration without tokens: none of the host's npm settings, only the public registry.
    const empty = path.join(root, 'npmrc');
    fs.writeFileSync(empty, '');
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_|^(?:NODE_AUTH|NPM)_TOKEN$/i.test(name)));
    Object.assign(env, { npm_config_userconfig: empty, npm_config_globalconfig: empty, npm_config_registry: 'https://registry.npmjs.org/', npm_config_cache: caches.npm });
    // Only the manifests and lockfiles, no install scripts: npm fetches the Windows x64 tarballs into the cache.
    for (const name of ['.', 'desktop']) {
      const cwd = path.join(root, 'stage', name);
      fs.mkdirSync(cwd, { recursive: true });
      // The same source rule as the hosted workflow: every package from the public registry, by integrity.
      for (const [key, pkg] of Object.entries(lock(path.join(repo, name)).packages)) {
        if (key && !(pkg.inBundle && !pkg.resolved)) assert(/^https:\/\/registry\.npmjs\.org\//.test(pkg.resolved) && pkg.integrity, 'unapproved package source');
      }
      for (const file of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(repo, name, file), path.join(cwd, file));
      execFileSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--os=win32', '--cpu=x64'], { cwd, stdio: 'ignore', env });
    }
    for (const file of tarballs(repo)) assert(fs.existsSync(path.join(caches.npm, file)), 'npm cache incomplete');
    // Electron's own package carries the checksums of its release archives.
    const archive = electronArchive(repo);
    const sums = JSON.parse(fs.readFileSync(path.join(root, 'stage/desktop/node_modules/electron/checksums.json')));
    const fetch = async (url, target, hash) => {
      if (fs.existsSync(target) && await sha256(target) === hash) return;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      execFileSync('curl', ['--fail', '--silent', '--location', '--proto', '=https', '--output', `${target}.part`, url]);
      assert.equal(await sha256(`${target}.part`), hash);
      fs.renameSync(`${target}.part`, target);
    };
    await fetch(`${electronUrl(archive.version)}/${archive.file}`, path.join(caches.electron, archive.dir, archive.file), sums[archive.file]);
    const toolsets = path.join(root, 'stage/desktop/node_modules/app-builder-lib/out/toolsets');
    const source = fs.readdirSync(toolsets).map(file => fs.readFileSync(path.join(toolsets, file), 'utf8')).join('\n');
    for (const [release, file, hash] of builderTools) {
      assert(source.includes(hash), `electron-builder no longer pins ${file}`);
      await fetch(`${builderUrl}/${release}/${file}`, path.join(caches.builder, release, file), hash);
    }
    return { result: 'prepared', npm: caches.npm, electron: archive.file, builder: builderTools.map(([, file]) => file) };
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
}

const summary = { result: 'blocked', target: 'windows', stage: 'preflight', host: `${process.platform} ${process.arch}` };
const controller = new AbortController();
for (const name of ['SIGINT', 'SIGTERM']) process.on(name, () => controller.abort());
try {
  assert.equal(process.platform, 'linux');
  assert.equal(process.arch, 'x64');
  const [scope = 'full', ...extra] = process.argv.slice(2);
  assert(['full', 'source', 'cli', 'prepare'].includes(scope) && !extra.length);
  summary.scope = scope;
  summary.date = new Date().toISOString().slice(0, 10);
  if (scope === 'prepare') Object.assign(summary, await prepare());
  else {
    const file = process.env.PLATFORM_VM;
    assert(file && path.isAbsolute(file) && fs.statSync(file).isFile(), 'PLATFORM_VM');
    // The launcher keeps its sockets beside its own file, wherever a link to it points from.
    const real = fs.realpathSync(file);
    const vm = { dir: path.dirname(real), name: path.basename(real), snapshot: process.env.PLATFORM_VM_SNAPSHOT || 'clean' };
    const user = process.env.PLATFORM_GUEST_USER || 'tester';
    assert(/^[A-Za-z0-9._-]{1,20}$/.test(user) && /^[A-Za-z0-9._-]+$/.test(vm.snapshot));
    const release = await hold(vm.dir);
    if (!release) Object.assign(summary, { reason: 'vm-busy' });
    else {
      try { Object.assign(summary, await round(scope, vm, user, summary, controller.signal)); }
      finally { await release(); }
      if (summary.stage === 'complete') {
        summary.display = `Windows interactive session (${user})`;
        summary.result = summary.reverted ? 'passed' : 'failed';
        if (!summary.reverted) summary.reason = 'revert-failed';
      }
    }
  }
} catch (error) {
  if (summary.scope === 'prepare') Object.assign(summary, { result: 'failed', reason: 'prepare-failed' });
  else summary.reason ??= typeof error?.reason === 'string' ? error.reason : 'unsupported-host-or-setting';
} finally {
  if (controller.signal.aborted) { summary.result = 'failed'; summary.reason = 'interrupted'; }
  if (!['passed', 'prepared'].includes(summary.result)) process.exitCode = 1;
  console.log(JSON.stringify(summary));
}
