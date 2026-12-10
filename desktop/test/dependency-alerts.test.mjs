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

function packageVersionFrom(requireFrom, name) {
  let current = path.dirname(requireFrom.resolve(name));
  while (current !== path.dirname(current)) {
    const manifestPath = path.join(current, 'package.json');
    if (fs.existsSync(manifestPath)) {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (manifest.name === name) return manifest.version;
    }
    current = path.dirname(current);
  }
  throw new Error(`Could not locate package metadata for ${name}`);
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
    const installArchitecture = process.env.npm_config_arch || process.arch;
    const libArchitecture = installArchitecture === 'ia32' ? 'x86' : installArchitecture === 'arm64' ? 'arm64' : 'x64';
    const libPath = `win-${libArchitecture}/node.lib`;
    const checksums = Buffer.from(`${hash(archive)}  node-v22.18.0-headers.tar.gz\n${hash(nodeLib)}  ${libPath}\n`);
    const responses = new Map([
      ['/v22.18.0/node-v22.18.0-headers.tar.gz', archive],
      ['/v22.18.0/SHASUMS256.txt', checksums],
      [`/v22.18.0/${libPath}`, nodeLib],
    ]);
    const requests = [];
    const server = http.createServer((request, response) => {
      requests.push(request.url);
      const body = responses.get(request.url);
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
    const devdir = path.join(scratch, 'node-gyp-cache');
    const nodeGyp = path.join(desktopRoot, 'node_modules', 'node-gyp', 'bin', 'node-gyp.js');
    const child = spawn(process.execPath, [nodeGyp, 'install', '--target=22.18.0', `--dist-url=http://127.0.0.1:${address.port}`, `--devdir=${devdir}`, '--loglevel=verbose'], {
      cwd: scratch,
      windowsHide: true,
    });
    const output = [];
    child.stdout.setEncoding('utf8').on('data', (chunk) => output.push(chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => output.push(chunk));
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    assert.equal(exitCode, 0, `${output.join('')}\nRequests: ${requests.join(', ')}`);
    assert.equal(await fsp.readFile(path.join(devdir, '22.18.0', 'include', 'node', 'node.h'), 'utf8'), '#define NODE_VERSION_MAJOR 22\n');
    assert.ok(requests.includes('/v22.18.0/node-v22.18.0-headers.tar.gz'));
    assert.ok(requests.includes('/v22.18.0/SHASUMS256.txt'));
    if (process.platform === 'win32') {
      assert.equal(await fsp.readFile(path.join(devdir, '22.18.0', installArchitecture, 'node.lib'), 'utf8'), nodeLib.toString());
      assert.ok(requests.includes(`/v22.18.0/${libPath}`));
    }
    assert.ok(requests.every((requestPath) => responses.has(requestPath)), `Only local fixture paths were read: ${requests.join(', ')}`);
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
    assert.equal(packageVersionFrom(asarRequire, 'minimatch'), '3.1.5');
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

  test('rimraf wildcard cleanup completes through glob 14 in both its async and sync APIs', { timeout: 30_000, skip: packageExists('rimraf') ? false : 'rimraf is absent from the desktop dependency tree' }, async (t) => {
    const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-trader-rimraf-'));
    t.after(() => fsp.rm(scratch, { recursive: true, force: true }));
    await fsp.writeFile(path.join(scratch, 'remove-1.tmp'), 'scratch');
    await fsp.writeFile(path.join(scratch, 'remove-sync-1.tmp'), 'scratch');
    await fsp.writeFile(path.join(scratch, 'keep.txt'), 'scratch');
    const rimraf = require('rimraf');
    await new Promise((resolve, reject) => rimraf(path.join(scratch, 'remove-*.tmp'), {}, (error) => error ? reject(error) : resolve()));
    rimraf.sync(path.join(scratch, 'remove-sync-*.tmp'));
    assert.equal(fs.existsSync(path.join(scratch, 'remove-1.tmp')), false);
    assert.equal(fs.existsSync(path.join(scratch, 'remove-sync-1.tmp')), false);
    assert.equal(fs.readFileSync(path.join(scratch, 'keep.txt'), 'utf8'), 'scratch');
  });

  test('dir-compare include and exclude filters retain their compatible minimatch API', { skip: packageExists('dir-compare') ? false : 'dir-compare is absent from the desktop dependency tree' }, async (t) => {
    const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-trader-dir-compare-'));
    t.after(() => fsp.rm(scratch, { recursive: true, force: true }));
    const left = path.join(scratch, 'left');
    const right = path.join(scratch, 'right');
    await fsp.mkdir(left);
    await fsp.mkdir(right);
    await fsp.writeFile(path.join(left, 'included.txt'), 'left');
    await fsp.writeFile(path.join(right, 'included.txt'), 'right');
    await fsp.writeFile(path.join(left, 'excluded.bin'), 'left');
    await fsp.writeFile(path.join(right, 'excluded.bin'), 'right');
    const dirCompareRequire = createRequire(path.join(desktopRoot, 'node_modules', 'dir-compare', 'package.json'));
    assert.equal(packageVersionFrom(dirCompareRequire, 'minimatch'), '3.1.5');
    const result = dirCompareRequire('dir-compare').compareSync(left, right, { includeFilter: '*.txt', excludeFilter: '*.bin', compareContent: true });
    assert.ok(result.diffSet.some((entry) => entry.name1 === 'included.txt' || entry.name2 === 'included.txt'));
    assert.equal(result.diffSet.some((entry) => entry.name1 === 'excluded.bin' || entry.name2 === 'excluded.bin'), false);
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
    assert.equal(packageVersionFrom(appBuilderRequire, 'minimatch'), '11.0.10');
    assert.equal(packageVersionFrom(universalRequire, 'minimatch'), '11.0.10');
    assert.equal(packageVersionFrom(filelistRequire, 'minimatch'), '5.1.9');
  });
}
