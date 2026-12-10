import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = fileURLToPath(new URL('..', import.meta.url));
const patchesRoot = path.join(packageRoot, 'patches');
const patches = [
  { name: 'node-gyp', file: 'node-gyp+12.4.0.patch' },
  { name: '@electron/asar', file: '@electron+asar+3.4.1.patch' },
  { name: 'rimraf', file: 'rimraf+2.6.3.patch' },
].filter(({ name, file }) => fs.existsSync(path.join(packageRoot, 'node_modules', ...name.split('/'), 'package.json')) && fs.existsSync(path.join(patchesRoot, file)));

if (patches.length > 0) {
  const patchPackageRoot = path.join(packageRoot, 'node_modules', 'patch-package');
  const patchPackageJson = JSON.parse(fs.readFileSync(path.join(patchPackageRoot, 'package.json'), 'utf8'));
  const binary = typeof patchPackageJson.bin === 'string' ? patchPackageJson.bin : patchPackageJson.bin['patch-package'];
  if (!binary) throw new Error('patch-package does not expose its CLI');

  const temporaryPatchDir = fs.mkdtempSync(path.join(packageRoot, 'node_modules', '.agent-trader-patches-'));
  try {
    for (const { file } of patches) fs.copyFileSync(path.join(patchesRoot, file), path.join(temporaryPatchDir, file));
    const patchDirectory = path.relative(packageRoot, temporaryPatchDir);
    const result = spawnSync(process.execPath, [path.join(patchPackageRoot, binary), '--patch-dir', patchDirectory], {
      cwd: packageRoot,
      stdio: 'inherit',
    });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exitCode = result.status ?? 1;
  } finally {
    fs.rmSync(temporaryPatchDir, { recursive: true, force: true });
  }
}
