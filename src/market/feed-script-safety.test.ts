import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFeedPolicy } from './feed-policy.ts';

test('approved licensed-feed plan: switched command-line model paths refuse before reading credentials', () => {
  const dir = mkdtempSync(join(tmpdir(), 'feed-scripts-'));
  try {
    setFeedPolicy(dir, 'tiingo');
    for (const [script, args] of [['scripts/plan.ts', ['run', '--data', dir]], ['scripts/jev-calibrate.ts', ['--data', dir, '--fixture', 'other.json']], ['scripts/jev-calibrate.ts', [`--data=${dir}`, '--fixture=other.json']]] as const) {
      const run = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
      assert.notEqual(run.status, 0);
      assert.match(run.stderr, /(?:Tiingo durable storage entitlement is not recorded|Licensed feed calibration accepts only the built-in generated fixture)/);
      assert.doesNotMatch(run.stderr, /API key missing/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
