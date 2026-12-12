import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// Keep the real commit for order provenance, without the user's remote, hooks, reflog or history.
export function snapshot(work, revision) {
  const git = (...args) => execFileSync('git', args, {
    cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    env: { PATH: '/usr/bin:/bin', HOME: work, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' },
  }).trim();
  git('init', '--template=', '--quiet');
  git('fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--depth=1', process.cwd(), revision);
  assert(!git('ls-tree', '-r', revision).match(/^(120000|160000) /m));
  git('checkout', '--quiet', '--detach', revision);
  assert.equal(git('rev-parse', 'HEAD'), revision);
  assert(!fs.existsSync(path.join(work, '.npmrc')) && !fs.existsSync(path.join(work, 'desktop', '.npmrc')));
}
