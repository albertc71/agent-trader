import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { digest } from './results.mjs';
import { snapshot } from './snapshot.mjs';
import { linux } from './linux.mjs';

const summary = { result: 'blocked', stage: 'preflight', platform: process.platform, arch: process.arch, kernel: os.release() };
const git = (...args) => execFileSync('git', args, { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' }).trim();
const controller = new AbortController();
for (const name of ['SIGINT', 'SIGTERM']) process.on(name, () => controller.abort());
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'platform-'));
try {
  assert.equal(process.platform, 'linux', 'native isolation unavailable');
  assert.equal(process.arch, 'x64');
  summary.os = fs.readFileSync('/etc/os-release', 'utf8').match(/^PRETTY_NAME="?([^"\n]+)/m)[1];
  summary.date = new Date().toISOString().slice(0, 10);
  const [scope = 'full', ...extra] = process.argv.slice(2);
  assert(['full', 'source', 'cli'].includes(scope) && !extra.length);
  summary.scope = scope;
  summary.tested = git('rev-parse', 'HEAD');
  summary.tree = git('rev-parse', 'HEAD^{tree}');
  assert.equal(git('status', '--porcelain', '--untracked-files=no'), '');
  const work = path.join(root, 'work'), scratch = path.join(root, 'scratch');
  fs.mkdirSync(work);
  fs.mkdirSync(scratch);
  snapshot(work, summary.tested);
  let candidate;
  const { AGENT_TRADER_DESKTOP_EXE: exe, PLATFORM_SHA: sha } = process.env;
  if (exe !== undefined || sha !== undefined) {
    assert(scope === 'full' && path.isAbsolute(exe) && /^[0-9a-f]{64}$/.test(sha));
    summary.stage = 'candidate';
    await digest(exe, sha);
    candidate = { exe, sha };
  }
  summary.stage = 'isolation';
  summary.installedCoverage = candidate ? 'pending' : 'not requested; no Linux package built';
  const report = await linux(work, scratch, scope, candidate, controller.signal);
  Object.assign(summary, report);
  assert.equal(report.stage, 'complete');
  summary.display = 'private Xvfb';
  if (candidate) {
    assert(report.installed && report.executable === candidate.sha);
    summary.installedCoverage = 'guarded package checks passed';
  }
  summary.result = 'passed';
} catch {
  process.exitCode = 1;
  if (process.platform !== 'linux') summary.reason = 'blocked: no verified unprivileged native isolation';
  if (!summary.reason) {
    summary.reason = summary.stage === 'candidate' ? 'candidate-hash-or-file' :
      summary.stage === 'preflight' ? 'unsupported-or-dirty-checkout' : 'missing-cache-or-launcher';
    if (!['preflight', 'isolation'].includes(summary.stage)) summary.result = 'failed';
  }
} finally {
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
  catch { summary.result = 'failed'; summary.reason = 'cleanup-failed'; process.exitCode = 1; }
  if (controller.signal.aborted) {
    summary.result = 'failed';
    summary.reason = 'interrupted';
    process.exitCode = 1;
  }
  console.log(JSON.stringify(summary));
}
