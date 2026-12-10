import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const desktopRoot = fileURLToPath(new URL('..', import.meta.url));
const testFile = fileURLToPath(import.meta.url);
const require = createRequire(import.meta.url);
const lockfilePath = path.join(desktopRoot, 'package-lock.json');
const advisories = [
  { id: 'GHSA-5qxq-cgm8-6j7r', name: 'tar', range: '<8.0.0' },
  { id: 'GHSA-343g-5v7x-x325', name: 'tar', range: '<8.0.0' },
  { id: 'GHSA-wpwg-r92p-fjjh', name: 'tar', range: '<8.0.0' },
  { id: 'GHSA-rgjp-p5j7-w36x', name: 'tar', range: '>=7.5.0,<8.0.0' },
  { id: 'GHSA-qv2w-fc3h-pm27', name: 'tar', range: '<8.0.0' },
  { id: 'GHSA-p96f-8xj2-g85p', name: 'tar', range: '>=7.0.0,<8.0.0' },
  { id: 'GHSA-mpg7-vg3p-wc3m', name: 'tar', range: '<8.0.0' },
  { id: 'GHSA-ffhw-4r4q-5cwv', name: 'tar', range: '<8.0.0' },
  { id: 'GHSA-7c32-79xj-j3jp', name: 'tar', range: '<8.0.2' },
  { id: 'GHSA-mhqm-9wj8-w7r4', name: 'tar', range: '<8.0.0' },
  { id: 'GHSA-jmj2-9c5q-vw73', name: 'tar', range: '>=7.5.5,<8.0.0' },
  { id: 'GHSA-hqgx-p3r3-2cfg', name: 'tar', range: '<8.0.0' },
  { id: 'GHSA-gvrf-jx37-rjv5', name: 'tar', range: '<8.0.0' },
  { id: 'GHSA-6wwr-g865-f46r', name: 'tar', range: '>=7.5.22,<8.0.0' },
  { id: 'GHSA-4pf9-5fpx-xmr6', name: 'tar', range: '>=7.5.5,<8.0.0' },
  { id: 'GHSA-3wwj-8j6r-q339', name: 'tar', range: '>=7.5.5,<8.0.0' },
  { id: 'GHSA-98v3-7xjr-fg83', name: 'tar', range: '>=7.5.22,<8.0.0' },
  { id: 'GHSA-25mm-r35j-6hgm', name: 'tar', range: '>=7.5.22,<8.0.0' },
  { id: 'GHSA-c6wh-w8c3-cv3g', name: 'glob', range: '<=14.0.5' },
  { id: 'GHSA-c859-jr93-m5j4', name: 'minimatch', range: '>=7.4.0,<=11.0.7' },
  { id: 'GHSA-g3hv-75wg-m249', name: 'minimatch', range: '>=7.0.0,<11.0.1' },
  { id: 'GHSA-3924-r96c-gp9w', name: 'minimatch', range: '>=11.0.6,<=11.0.9' },
];
const patchTargets = [
  { name: 'node-gyp', file: 'node-gyp+12.4.0.patch' },
  { name: '@electron/asar', file: '@electron+asar+3.4.1.patch' },
  { name: 'rimraf', file: 'rimraf+2.6.3.patch' },
];

function parseVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version);
  assert.ok(match, `Expected a semantic version, received ${version}`);
  return { numbers: match.slice(1, 4).map(Number), prerelease: match[4] };
}

function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  for (let index = 0; index < 3; index += 1) {
    if (a.numbers[index] !== b.numbers[index]) return Math.sign(a.numbers[index] - b.numbers[index]);
  }
  if (a.prerelease !== b.prerelease) return a.prerelease ? -1 : 1;
  return a.prerelease ? a.prerelease.localeCompare(b.prerelease) : 0;
}

function versionMatchesRange(version, range) {
  return range.split(',').every((constraint) => {
    const match = /^(<=|>=|<|>)\s*(\S+)$/.exec(constraint.trim());
    assert.ok(match, `Unsupported advisory range: ${range}`);
    const comparison = compareVersions(version, match[2]);
    return match[1] === '<' ? comparison < 0
      : match[1] === '<=' ? comparison <= 0
        : match[1] === '>' ? comparison > 0
          : comparison >= 0;
  });
}

function packageNameFromLockPath(lockPath) {
  const packagePath = lockPath.slice(lockPath.lastIndexOf('node_modules/') + 'node_modules/'.length);
  const parts = packagePath.split('/');
  return parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];
}

function findAffectedEntries(lockfile) {
  const found = [];
  for (const [lockPath, packageInfo] of Object.entries(lockfile.packages ?? {})) {
    if (lockPath === '' || !packageInfo.version) continue;
    const name = packageNameFromLockPath(lockPath);
    for (const advisory of advisories) {
      if (name === advisory.name && versionMatchesRange(packageInfo.version, advisory.range)) {
        found.push({ ...advisory, lockPath, version: packageInfo.version });
      }
    }
  }
  return found;
}

function guardLockfile(sourcePath) {
  const lockfile = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
  const findings = findAffectedEntries(lockfile);
  if (findings.length > 0) {
    const rows = findings.map(({ id, name, version, range, lockPath }) => `${id} ${name}@${version} ${range} ${lockPath}`);
    process.stderr.write(`Affected desktop lockfile entries:\n${rows.join('\n')}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write('No desktop lockfile entries match the tracked advisory ranges.\n');
  }
}

function packageExists(name) {
  return fs.existsSync(path.join(desktopRoot, 'node_modules', ...name.split('/'), 'package.json'));
}

function isolatedTestEnvironment(home, additional = {}) {
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    USERPROFILE: home,
    TMP: home,
    TEMP: home,
    ...additional,
  };
  const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  if (systemRoot) env.SystemRoot = systemRoot;
  if (process.env.WINDIR) env.WINDIR = process.env.WINDIR;
  return env;
}

if (process.env.AGENT_TRADER_DEPENDENCY_GUARD === '1') {
  try {
    guardLockfile(process.env.AGENT_TRADER_DEPENDENCY_LOCKFILE ?? lockfilePath);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
} else {
  test('every desktop lockfile path is outside the tracked advisory ranges', () => {
    const lockfile = JSON.parse(fs.readFileSync(lockfilePath, 'utf8'));
    assert.deepEqual(findAffectedEntries(lockfile), []);
  });

  test('the range guard rejects affected metadata and accepts removed dependencies', (t) => {
    const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-trader-lockfile-'));
    t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
    const vulnerablePath = path.join(fixtureRoot, 'affected-lock.json');
    const emptyPath = path.join(fixtureRoot, 'empty-lock.json');
    fs.writeFileSync(vulnerablePath, JSON.stringify({ packages: {
      'node_modules/tar': { version: '7.5.22' },
      'node_modules/parent/node_modules/tar': { version: '8.0.1' },
      'node_modules/glob': { version: '14.0.5' },
      'node_modules/parent/node_modules/minimatch': { version: '7.0.0' },
      'node_modules/other/node_modules/minimatch': { version: '7.4.0' },
      'node_modules/next/node_modules/minimatch': { version: '11.0.7' },
      'node_modules/last/node_modules/minimatch': { version: '11.0.9' },
    } }));
    fs.writeFileSync(emptyPath, JSON.stringify({ packages: {} }));

    const runGuard = (sourcePath) => spawnSync(process.execPath, [testFile], {
      cwd: desktopRoot,
      encoding: 'utf8',
      timeout: 5000,
      env: { ...process.env, AGENT_TRADER_DEPENDENCY_GUARD: '1', AGENT_TRADER_DEPENDENCY_LOCKFILE: sourcePath },
    });
    const affected = runGuard(vulnerablePath);
    const affectedOutput = `${affected.stdout}\n${affected.stderr}`;
    assert.equal(affected.status, 1, affectedOutput);
    for (const { id } of advisories) {
      assert.ok(affectedOutput.includes(id), `${id} appears in the detected affected ranges`);
    }
    const empty = runGuard(emptyPath);
    assert.equal(empty.status, 0, empty.stderr || empty.stdout);
  });

  test('desktop postinstall fails closed for missing and non-applying installed-target patches', { timeout: 60_000 }, async (t) => {
    const scratchParent = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-trader-patch-install-'));
    t.after(() => fsp.rm(scratchParent, { recursive: true, force: true }));
    const env = isolatedTestEnvironment(scratchParent, {
      NODE_ENV: 'development',
      NODE_PATH: path.join(desktopRoot, 'node_modules'),
    });
    const runInstaller = (root, runEnv = env) => spawnSync(process.execPath, [path.join(root, 'scripts', 'apply-dependency-patches.mjs')], {
      cwd: root,
      encoding: 'utf8',
      timeout: 20_000,
      windowsHide: true,
      env: runEnv,
    });

    const noTargetsRoot = path.join(scratchParent, 'no-development-tools');
    await fsp.mkdir(path.join(noTargetsRoot, 'scripts'), { recursive: true });
    await fsp.copyFile(path.join(desktopRoot, 'scripts', 'apply-dependency-patches.mjs'), path.join(noTargetsRoot, 'scripts', 'apply-dependency-patches.mjs'));
    const noTargets = runInstaller(noTargetsRoot, isolatedTestEnvironment(scratchParent, { NODE_ENV: 'production' }));
    assert.equal(noTargets.status, 0, `${noTargets.stdout}\n${noTargets.stderr}`);

    for (const target of patchTargets) {
      const caseRoot = path.join(scratchParent, target.name.replaceAll('/', '-') + '-case');
      const targetRoot = path.join(caseRoot, 'node_modules', ...target.name.split('/'));
      await fsp.mkdir(path.join(caseRoot, 'scripts'), { recursive: true });
      await fsp.mkdir(targetRoot, { recursive: true });
      await fsp.copyFile(path.join(desktopRoot, 'package.json'), path.join(caseRoot, 'package.json'));
      await fsp.copyFile(lockfilePath, path.join(caseRoot, 'package-lock.json'));
      await fsp.copyFile(path.join(desktopRoot, 'scripts', 'apply-dependency-patches.mjs'), path.join(caseRoot, 'scripts', 'apply-dependency-patches.mjs'));
      await fsp.cp(path.join(desktopRoot, 'node_modules', 'patch-package'), path.join(caseRoot, 'node_modules', 'patch-package'), { recursive: true });
      await fsp.copyFile(path.join(desktopRoot, 'node_modules', ...target.name.split('/'), 'package.json'), path.join(targetRoot, 'package.json'));

      const missing = runInstaller(caseRoot);
      assert.equal(missing.status, 1, `${target.name} missing patch should fail postinstall: ${missing.stdout}\n${missing.stderr}`);

      const patchPath = path.join(caseRoot, 'patches', target.file);
      const patchText = await fsp.readFile(path.join(desktopRoot, 'patches', target.file), 'utf8');
      const sourcePath = patchText.match(/^\+\+\+ b\/node_modules\/(.+)$/m)?.[1];
      assert.ok(sourcePath, `${target.name} patch names a target file`);
      const mismatchPath = path.join(caseRoot, 'node_modules', ...sourcePath.split('/'));
      await fsp.mkdir(path.dirname(mismatchPath), { recursive: true });
      await fsp.writeFile(mismatchPath, 'scratch source that cannot match the compatibility patch\n');
      await fsp.mkdir(path.dirname(patchPath), { recursive: true });
      await fsp.writeFile(patchPath, patchText);
      const nonApplying = runInstaller(caseRoot);
      assert.equal(nonApplying.status, 1, `${target.name} non-applying patch should fail postinstall: ${nonApplying.stdout}\n${nonApplying.stderr}`);
    }
  });

  test('node-gyp installs uncached headers from a local fixture with tar 8', { timeout: 120_000, skip: packageExists('node-gyp') ? false : 'node-gyp is absent from the desktop dependency tree' }, async (t) => {
    const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-trader-node-gyp-'));
    t.after(() => fsp.rm(scratch, { recursive: true, force: true }));
    const headerDirectory = path.join(scratch, 'node-v22.18.0', 'include', 'node');
    await fsp.mkdir(headerDirectory, { recursive: true });
    await fsp.writeFile(path.join(headerDirectory, 'node.h'), '#define NODE_VERSION_MAJOR 22\n');
    await fsp.writeFile(path.join(headerDirectory, 'common.gypi'), '{}\n');
    const archivePath = path.join(scratch, 'node-v22.18.0-headers.tar.gz');
    const tar = require('tar');
    await tar.c({ cwd: scratch, gzip: true, file: archivePath }, [
      'node-v22.18.0/include/node/node.h',
      'node-v22.18.0/include/node/common.gypi',
    ]);
    const archive = await fsp.readFile(archivePath);
    const nodeLib = Buffer.from('scratch node library');
    const hash = (data) => createHash('sha256').update(data).digest('hex');
    const installArchitecture = process.arch;
    const libArchitecture = installArchitecture === 'ia32' ? 'x86' : installArchitecture === 'arm64' ? 'arm64' : 'x64';
    const libPath = `win-${libArchitecture}/node.lib`;
    const checksums = Buffer.from(`${hash(archive)}  node-v22.18.0-headers.tar.gz\n${hash(nodeLib)}  ${libPath}\n`);
    let checksumMode = 'valid';
    const responses = new Map([
      ['/v22.18.0/node-v22.18.0-headers.tar.gz', archive],
      ['/v22.18.0/SHASUMS256.txt', checksums],
      [`/v22.18.0/${libPath}`, nodeLib],
    ]);
    const requests = [];
    const server = http.createServer((request, response) => {
      requests.push(request.url);
      const body = request.url === '/v22.18.0/SHASUMS256.txt' && checksumMode === 'mismatch'
        ? Buffer.from(`${'0'.repeat(64)}  node-v22.18.0-headers.tar.gz\n${hash(nodeLib)}  ${libPath}\n`)
        : responses.get(request.url);
      if (!body) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { 'content-length': body.length }).end(body);
    });
    t.after(async () => {
      if (server.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    });
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;

    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const nodeGyp = path.join(desktopRoot, 'node_modules', 'node-gyp', 'bin', 'node-gyp.js');
    const runInstall = (devdir) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [nodeGyp, 'install', '--target=22.18.0', `--dist-url=http://127.0.0.1:${address.port}`, `--devdir=${devdir}`, '--loglevel=verbose'], {
        cwd: scratch,
        windowsHide: true,
        env: isolatedTestEnvironment(scratch),
      });
      const output = [];
      child.stdout.setEncoding('utf8').on('data', (chunk) => output.push(chunk));
      child.stderr.setEncoding('utf8').on('data', (chunk) => output.push(chunk));
      t.after(() => { if (child.exitCode === null) child.kill(); });
      child.once('error', reject);
      child.once('close', (code) => resolve({ code, output: output.join('') }));
    });

    const devdir = path.join(scratch, 'node-gyp-cache');
    const overriddenDevdir = path.join(scratch, 'npm-config-cache-must-not-be-used');
    const inheritedOverrides = {
      npm_config_arch: process.arch === 'arm64' ? 'x64' : 'arm64',
      npm_config_devdir: overriddenDevdir,
      npm_config_disturl: 'http://127.0.0.1:1',
      npm_config_proxy: 'http://127.0.0.1:1',
      npm_config_https_proxy: 'http://127.0.0.1:1',
      npm_config_noproxy: '',
      NODE_GYP_FORCE_PYTHON: path.join(scratch, 'missing-python.exe'),
      HTTP_PROXY: 'http://127.0.0.1:1',
      HTTPS_PROXY: 'http://127.0.0.1:1',
      ALL_PROXY: 'http://127.0.0.1:1',
      NO_PROXY: '',
      no_proxy: '',
    };
    const previousOverrides = new Map(Object.keys(inheritedOverrides).map((name) => [name, process.env[name]]));
    try {
      Object.assign(process.env, inheritedOverrides);
      const installed = await runInstall(devdir);
      assert.equal(installed.code, 0, `${installed.output}\nRequests: ${requests.join(', ')}`);
      assert.equal(await fsp.readFile(path.join(devdir, '22.18.0', 'include', 'node', 'node.h'), 'utf8'), '#define NODE_VERSION_MAJOR 22\n');
      assert.ok(requests.includes('/v22.18.0/node-v22.18.0-headers.tar.gz'));
      assert.ok(requests.includes('/v22.18.0/SHASUMS256.txt'));
      if (process.platform === 'win32') {
        assert.equal(await fsp.readFile(path.join(devdir, '22.18.0', installArchitecture, 'node.lib'), 'utf8'), nodeLib.toString());
        assert.ok(requests.includes(`/v22.18.0/${libPath}`));
      }
      assert.equal(fs.existsSync(path.join(overriddenDevdir, '22.18.0', 'installVersion')), false);

      checksumMode = 'mismatch';
      const rejectedDevdir = path.join(scratch, 'node-gyp-cache-rejected');
      const rejected = await runInstall(rejectedDevdir);
      assert.notEqual(rejected.code, 0, rejected.output);
      assert.ok(rejected.output.includes('not match remote'), rejected.output);
      assert.equal(fs.existsSync(path.join(rejectedDevdir, '22.18.0', 'installVersion')), false);
      assert.equal(fs.existsSync(path.join(rejectedDevdir, '22.18.0', 'include', 'node', 'node.h')), false);
      assert.ok(requests.every((requestPath) => responses.has(requestPath)), `Only local fixture paths were read: ${requests.join(', ')}`);
    } finally {
      for (const [name, value] of previousOverrides) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test('ASAR crawls and packs scratch files through glob and its compatible minimatch API', { timeout: 30_000, skip: packageExists('@electron/asar') ? false : '@electron/asar is absent from the desktop dependency tree' }, async (t) => {
    const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-trader-asar-'));
    t.after(() => fsp.rm(scratch, { recursive: true, force: true }));
    const source = path.join(scratch, 'source');
    const destination = path.join(scratch, 'fixture.asar');
    await fsp.mkdir(source);
    await fsp.writeFile(path.join(source, 'included.txt'), 'scratch file');
    const asar = require('@electron/asar');
    const asarRequire = createRequire(path.join(desktopRoot, 'node_modules', '@electron', 'asar', 'package.json'));
    let timeout;
    try {
      await Promise.race([
        asar.createPackageWithOptions(source, destination, { unpack: '*.txt' }),
        new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('ASAR directory crawl did not settle within 5 seconds')), 5000); }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
    assert.ok(asar.listPackage(destination).some((filename) => path.basename(filename) === 'included.txt'));
    assert.equal(asar.statFile(destination, 'included.txt').unpacked, true);
    assert.equal(fs.readFileSync(path.join(`${destination}.unpacked`, 'included.txt'), 'utf8'), 'scratch file');
  });

  test('ASAR and rimraf preserve case-sensitive wildcard defaults with explicit nocase opt-in', { timeout: 30_000, skip: packageExists('@electron/asar') && packageExists('rimraf') ? false : 'ASAR or rimraf is absent from the desktop dependency tree' }, async (t) => {
    const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-trader-glob-case-'));
    t.after(() => fsp.rm(scratch, { recursive: true, force: true }));
    const asarSource = path.join(scratch, 'asar-source');
    await fsp.mkdir(asarSource);
    const asarRequire = createRequire(path.join(desktopRoot, 'node_modules', '@electron', 'asar', 'package.json'));
    const crawl = asarRequire('./lib/crawlfs.js').crawl;
    const rimraf = require('rimraf');
    let seed = 0x5eed1234;
    const nextSuffix = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return `A${seed.toString(16).padStart(8, '0')}`;
    };
    const cases = Array.from({ length: 4 }, (_, index) => ({ index, suffix: nextSuffix() }));

    for (const { suffix } of cases) {
      await fsp.writeFile(path.join(asarSource, `File-${suffix}.txt`), 'scratch');
      await fsp.writeFile(path.join(scratch, `Delete-Async-${suffix}.tmp`), 'scratch');
      await fsp.writeFile(path.join(scratch, `Delete-Sync-${suffix}.tmp`), 'scratch');
    }

    const pattern = path.join(asarSource, 'file-*.txt');
    const [caseSensitiveFiles] = await crawl(pattern, {});
    const [caseInsensitiveFiles] = await crawl(pattern, { nocase: true });
    assert.deepEqual(caseSensitiveFiles, []);
    assert.equal(caseInsensitiveFiles.length, cases.length);

    for (const { index, suffix } of cases) {
      const asyncTarget = path.join(scratch, `Delete-Async-${suffix}.tmp`);
      const asyncPattern = path.join(scratch, `delete-async-${suffix.slice(0, 3)}*.tmp`);
      await new Promise((resolve, reject) => rimraf(asyncPattern, {}, (error) => error ? reject(error) : resolve()));
      assert.equal(fs.existsSync(asyncTarget), true, `async default remains case-sensitive for case ${index}`);
      await new Promise((resolve, reject) => rimraf(asyncPattern, { glob: { nocase: true } }, (error) => error ? reject(error) : resolve()));
      assert.equal(fs.existsSync(asyncTarget), false, `async nocase opt-in matches case ${index}`);

      const syncTarget = path.join(scratch, `Delete-Sync-${suffix}.tmp`);
      const syncPattern = path.join(scratch, `delete-sync-${suffix.slice(0, 3)}*.tmp`);
      rimraf.sync(syncPattern);
      assert.equal(fs.existsSync(syncTarget), true, `sync default remains case-sensitive for case ${index}`);
      rimraf.sync(syncPattern, { glob: { nocase: true } });
      assert.equal(fs.existsSync(syncTarget), false, `sync nocase opt-in matches case ${index}`);
    }
  });

  test('rimraf wildcard cleanup completes through glob 14 in both its async and sync APIs', { timeout: 30_000, skip: packageExists('rimraf') ? false : 'rimraf is absent from the desktop dependency tree' }, async (t) => {
    const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-trader-rimraf-'));
    t.after(() => fsp.rm(scratch, { recursive: true, force: true }));
    const asyncTarget = path.join(scratch, 'Delete-Async-1.tmp');
    const syncTarget = path.join(scratch, 'Delete-Sync-1.tmp');
    const asyncMatchingTarget = path.join(scratch, 'delete-async-match-1.tmp');
    const syncMatchingTarget = path.join(scratch, 'delete-sync-match-1.tmp');
    const keepTarget = path.join(scratch, 'keep.txt');
    await fsp.writeFile(asyncTarget, 'scratch');
    await fsp.writeFile(syncTarget, 'scratch');
    await fsp.writeFile(asyncMatchingTarget, 'scratch');
    await fsp.writeFile(syncMatchingTarget, 'scratch');
    await fsp.writeFile(keepTarget, 'scratch');
    const rimraf = require('rimraf');
    const asyncPattern = path.join(scratch, 'delete-async-*.tmp');
    const syncPattern = path.join(scratch, 'delete-sync-*.tmp');

    await new Promise((resolve, reject) => rimraf(asyncPattern, {}, (error) => error ? reject(error) : resolve()));
    assert.equal(fs.existsSync(asyncTarget), true, 'the default async wildcard remains case-sensitive');
    assert.equal(fs.existsSync(asyncMatchingTarget), false, 'the default async wildcard still removes an exact-case match');
    assert.equal(fs.existsSync(syncTarget), true, 'the async pattern does not consume the sync witness');
    await new Promise((resolve, reject) => rimraf(asyncPattern, { glob: { nocase: true } }, (error) => error ? reject(error) : resolve()));
    assert.equal(fs.existsSync(asyncTarget), false, 'the async caller can opt into nocase matching');

    rimraf.sync(syncPattern);
    assert.equal(fs.existsSync(syncTarget), true, 'the default sync wildcard remains case-sensitive');
    assert.equal(fs.existsSync(syncMatchingTarget), false, 'the default sync wildcard still removes an exact-case match');
    rimraf.sync(syncPattern, { glob: { nocase: true } });
    assert.equal(fs.existsSync(syncTarget), false, 'the sync caller can opt into nocase matching');
    assert.equal(fs.readFileSync(keepTarget, 'utf8'), 'scratch');
  });

  test('dir-compare include and exclude filters retain their compatible minimatch API', { skip: packageExists('dir-compare') ? false : 'dir-compare is absent from the desktop dependency tree' }, async (t) => {
    const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-trader-dir-compare-'));
    t.after(() => fsp.rm(scratch, { recursive: true, force: true }));
    const left = path.join(scratch, 'left');
    const right = path.join(scratch, 'right');
    await fsp.mkdir(left);
    await fsp.mkdir(right);
    for (const [filename, content] of [['included.txt', 'visible'], ['outside.bin', 'include witness'], ['blocked.txt', 'exclude witness']]) {
      await fsp.writeFile(path.join(left, filename), `left ${content}`);
      await fsp.writeFile(path.join(right, filename), `right ${content}`);
    }
    const dirCompareRequire = createRequire(path.join(desktopRoot, 'node_modules', 'dir-compare', 'package.json'));
    const result = dirCompareRequire('dir-compare').compareSync(left, right, { includeFilter: '*.txt', excludeFilter: '*blocked*', compareContent: true });
    const names = result.diffSet.map((entry) => entry.name1 ?? entry.name2);
    assert.ok(names.includes('included.txt'));
    assert.equal(names.includes('outside.bin'), false, 'includeFilter rejects a non-text witness');
    assert.equal(names.includes('blocked.txt'), false, 'excludeFilter rejects an included text witness');
  });

  test('scoped minimatch consumers keep the class, named function and list APIs they use', { skip: packageExists('app-builder-lib') && packageExists('@electron/universal') && packageExists('filelist') ? false : 'the scoped minimatch consumers are absent from the desktop dependency tree' }, () => {
    const appBuilderRequire = createRequire(path.join(desktopRoot, 'node_modules', 'app-builder-lib', 'package.json'));
    const universalRequire = createRequire(path.join(desktopRoot, 'node_modules', '@electron', 'universal', 'package.json'));
    const filelistRequire = createRequire(path.join(desktopRoot, 'node_modules', 'filelist', 'package.json'));
    const builderMinimatch = appBuilderRequire('minimatch');
    const universalMinimatch = universalRequire('minimatch');
    const filelistMinimatch = filelistRequire('minimatch');
    assert.equal(new builderMinimatch.Minimatch('*.txt').match('included.txt'), true);
    assert.equal(typeof universalMinimatch.minimatch, 'function');
    assert.equal(universalMinimatch.minimatch('included.txt', '*.txt'), true);
    assert.deepEqual(filelistMinimatch.match(['included.txt', 'excluded.bin'], '*.txt'), ['included.txt']);
  });
}
