import assert from 'node:assert/strict';
import { failureDetails, windowsOnly, linuxKeyring, packages, journeys, windowsRoot, windowsDesktop, windowsRequests, sourceOnly } from './results.mjs';

const stages = ['isolation', 'npm', 'guards', 'rootInstall', 'desktopInstall', 'rootCheck', 'root', 'dashboard', 'paper',
  'desktopCheck', 'requests', 'dependencies', 'source', 'distribution', 'candidate', 'installed', 'cleanup'];

function counts(value, suite, windows) {
  const { passed, skipped, exceptions } = value;
  assert(Number.isSafeInteger(passed) && passed >= ({ source: 3, installed: 5 }[suite] ?? 1));
  assert(Array.isArray(exceptions) && exceptions.length === skipped && new Set(exceptions).size === skipped);
  const desktop = windows ? windowsDesktop : [];
  const allowed = suite === 'source' ? [...packages, ...desktop] : suite === 'installed' ? [...sourceOnly, ...desktop]
    : suite === 'root' ? [...windows ? windowsRoot : windowsOnly, ...linuxKeyring] : suite === 'requests' && windows ? windowsRequests : [];
  assert(exceptions.every(name => allowed.includes(name)));
  if (suite === 'source') assert(packages.every(name => exceptions.includes(name)));
  const clean = { passed, skipped, exceptions: allowed.filter(name => exceptions.includes(name)) };
  if (suite === 'source' || suite === 'installed') {
    const required = suite === 'source' ? journeys : [...journeys, ...packages];
    assert.deepEqual(value.journeys, required);
    clean.journeys = required;
  }
  return clean;
}

// All output from the disposable worker is untrusted, including error strings and version labels.
// A Windows guest runs its own Node, whose version the launcher read from outside before the run.
export function evidence(text, code, scope, candidate, { windows = false, node = process.version } = {}) {
  try {
    const raw = JSON.parse(text);
    if (raw.stage === 'isolation' && code === 1 && raw.failure === 'assertion') {
      return { result: 'blocked', stage: 'isolation', reason: 'boundary-not-verified' };
    }
    if (code !== 0 || 'failure' in raw) return {
      result: 'failed', stage: stages.includes(raw.stage) ? raw.stage : 'worker',
      ...(raw.details && { details: failureDetails(raw.stage, raw.details) }),
      reason: raw.failure === 'assertion' ? 'assertion-failed' : 'worker-exit',
    };
    assert.equal(raw.stage, 'complete');
    assert.equal(raw.boundary, 'outside denied, private loopback available');
    assert.equal(raw.node, node);
    assert.equal(raw.dashboard, 'recorded AAPL 0.0487 at 205.02, clean shutdown and lock reuse');
    assert.equal(raw.paper, 'confirmed stand-in');
    assert.equal(raw.cleanup, true);
    assert.equal(raw.rootCheck, true);
    assert.equal(raw.rootInstall, true);
    assert.equal(raw.desktopInstall, true);
    assert(typeof raw.npm === 'string' && /^\d+\.\d+\.\d+$/.test(raw.npm));
    const report = { stage: 'complete', node, npm: raw.npm, boundary: raw.boundary,
      rootInstall: true, desktopInstall: true, rootCheck: true, dashboard: raw.dashboard, paper: raw.paper, cleanup: true };
    for (const suite of ['guards', 'root']) report[suite] = counts(raw[suite], suite, windows);
    if (scope !== 'cli') {
      assert.equal(raw.desktopCheck, true);
      assert(typeof raw.electron === 'string' && /^\d+\.\d+\.\d+$/.test(raw.electron));
      report.desktopCheck = true;
      report.electron = raw.electron;
      for (const suite of ['requests', 'dependencies', 'source']) report[suite] = counts(raw[suite], suite, windows);
    }
    // On Windows the full scope builds the NSIS installer, installs it and checks the installed app.
    if (windows && scope === 'full' && !candidate) {
      assert(/^[0-9a-f]{64}$/.test(raw.installer) && /^[0-9a-f]{64}$/.test(raw.executable));
      assert.equal(raw.distribution, true);
      assert.equal(raw.native, 'loaded');
      report.distribution = true;
      report.installer = raw.installer;
      report.executable = raw.executable;
      report.native = 'loaded';
      report.installed = counts(raw.installed, 'installed', windows);
    }
    if (candidate) {
      assert.equal(raw.executable, candidate.sha);
      assert.equal(raw.native, 'loaded');
      report.installed = counts(raw.installed, 'installed', windows);
      report.executable = candidate.sha;
      report.native = 'loaded';
    }
    return report;
  } catch {
    return { result: 'failed', stage: 'worker', reason: code === 0 ? 'invalid-evidence' : 'worker-exit' };
  }
}
