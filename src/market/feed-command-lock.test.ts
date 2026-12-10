import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireEngineLock } from '../loop/engine-lock.ts';

test('approved licensed-feed plan: manual planner and calibration cannot race a source change', () => {
  const dir = mkdtempSync(join(tmpdir(), 'feed-command-lock-'));
  const lock = acquireEngineLock(dir);
  try {
    for (const script of ['scripts/plan.ts', 'scripts/jev-calibrate.ts']) {
      const args = script.endsWith('plan.ts') ? ['run', '--mode', 'jev-only'] : [];
      const run = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', `--allow-fs-write=${dir}`, '--allow-addons', script, ...args, '--data', dir], {
        encoding: 'utf8', env: { ...process.env, TYPESAFE_API_KEY: 'generated-key', ANTHROPIC_API_KEY: 'generated-key', FINNHUB_API_KEY: 'generated-key', NODE_OPTIONS: '' },
      });
      assert.notEqual(run.status, 0);
      assert.match(run.stderr, /Another trading engine already runs/);
    }
  } finally { lock.release(); rmSync(dir, { recursive: true, force: true }); }
});
