import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const result = spawnSync(process.execPath, [process.env.npm_execpath, 'ls', '--all', '--json'], {
  cwd: new URL('..', import.meta.url),
  encoding: 'utf8',
});

assert.equal(result.status, 0, result.stderr || result.stdout);
const tree = JSON.parse(result.stdout);
const versions = new Map();

function collect(dependencies = {}) {
  for (const [name, dependency] of Object.entries(dependencies)) {
    if (dependency.version) {
      const found = versions.get(name) ?? [];
      found.push(dependency.version);
      versions.set(name, found);
    }
    collect(dependency.dependencies);
  }
}

function compareVersions(left, right) {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

collect(tree.dependencies);

test('desktop dependency tree resolves versions patched for its open alerts', () => {
  for (const [name, minimum] of Object.entries({ glob: '14.0.6', tar: '8.0.2' })) {
    const installed = versions.get(name) ?? [];
    assert.notEqual(installed.length, 0, `${name} is present in the desktop dependency tree`);
    assert.ok(installed.every((version) => compareVersions(version, minimum) >= 0),
      `${name} versions ${installed.join(', ')} must all be at least ${minimum}`);
  }

  const affectedMinimatch = (versions.get('minimatch') ?? []).filter(
    (version) => compareVersions(version, '7.4.0') >= 0,
  );
  assert.notEqual(affectedMinimatch.length, 0, 'an affected minimatch major is present');
  assert.ok(affectedMinimatch.every((version) => compareVersions(version, '11.0.10') >= 0),
    `affected minimatch versions ${affectedMinimatch.join(', ')} must be at least 11.0.10`);
});
