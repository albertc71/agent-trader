import { spawnSync } from 'node:child_process';

// Simultaneous SQLite flushes contend even on a private NTFS disk in the Windows guest.
// Node does not accept --test-concurrency in NODE_OPTIONS. Keep one file list for both runs.
const fixtures = process.platform === 'win32' && process.env.PLATFORM_FIXTURES;
if (fixtures) process.env.TEMP = process.env.TMP = fixtures;
const child = spawnSync(process.execPath, ['--test', `--test-concurrency=${fixtures ? 1 : 6}`, ...process.argv.slice(2)], { stdio: 'inherit' });
if (child.error) throw child.error;
process.exitCode = child.status ?? 1;
