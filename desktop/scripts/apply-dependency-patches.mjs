import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = fileURLToPath(new URL('..', import.meta.url));
const patchesRoot = path.join(packageRoot, 'patches');
const targets = [
  { name: 'node-gyp', file: 'node-gyp+12.4.0.patch' },
  { name: '@electron/asar', file: '@electron+asar+3.4.1.patch' },
  { name: 'rimraf', file: 'rimraf+2.6.3.patch' },
];
const patches = [];
for (const target of targets) {
  const packageJsonPath = path.join(packageRoot, 'node_modules', ...target.name.split('/'), 'package.json');
  if (!fs.existsSync(packageJsonPath)) continue;
  if (!fs.existsSync(path.join(patchesRoot, target.file))) {
    throw new Error(`Required compatibility patch ${target.file} is missing for installed package ${target.name}`);
  }
  patches.push(target);
}

if (patches.length > 0) {
  const patchPackageRoot = path.join(packageRoot, 'node_modules', 'patch-package');
  const patchPackageJsonPath = path.join(patchPackageRoot, 'package.json');
  if (!fs.existsSync(patchPackageJsonPath)) throw new Error('patch-package is required for installed desktop compatibility patches');
  const patchPackageJson = JSON.parse(fs.readFileSync(patchPackageJsonPath, 'utf8'));
  const binary = typeof patchPackageJson.bin === 'string' ? patchPackageJson.bin : patchPackageJson.bin['patch-package'];
  if (!binary) throw new Error('patch-package does not expose its CLI');

  const temporaryPatchDir = fs.mkdtempSync(path.join(packageRoot, 'node_modules', '.agent-trader-patches-'));
  try {
    for (const { file } of patches) fs.copyFileSync(path.join(patchesRoot, file), path.join(temporaryPatchDir, file));
    const patchDirectory = path.relative(packageRoot, temporaryPatchDir);
    const result = spawnSync(process.execPath, [path.join(patchPackageRoot, binary), '--patch-dir', patchDirectory, '--error-on-fail'], {
      cwd: packageRoot,
      stdio: 'inherit',
    });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exitCode = result.status ?? 1;
  } finally {
    fs.rmSync(temporaryPatchDir, { recursive: true, force: true });
  }
}
