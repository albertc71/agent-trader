// Offline platform acceptance: neither a skipped package assertion nor a missing window is a pass.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { digest, results } from './results.mjs';

test('every combination of missing, skipped and passed critical journeys in source and installed mode', () => {
  const names = [
    'desktop window drives every screen and control through its own engine',
    'HALT pressed while a restart waits for a tick leaves the restarted engine halted',
    'closing the window during a restart stops the restarted engine before the app exits',
    "the packaged app carries Packdeck's fuses",
    'the installed app keeps its own config and data folder in its user data folder',
  ];
  for (const suite of ['source', 'installed']) {
    for (let n = 0; n < 3 ** names.length; n++) {
      const states = n.toString(3).padStart(names.length, '0');
      const lines = [];
      for (const [i, name] of names.entries()) {
        if (states[i] !== '0') lines.push(`ok ${lines.length + 1} - ${name}${states[i] === '1' ? ' # SKIP needs AGENT_TRADER_DESKTOP_EXE' : ''}`);
      }
      const pass = states.split('2').length - 1;
      lines.push(`# tests ${lines.length}`, `# pass ${pass}`, `# skipped ${lines.length - pass}`, '# fail 0', '# cancelled 0', '# todo 0');
      const check = () => results(lines.join('\n'), suite);
      if (states === (suite === 'source' ? '22211' : '22222')) assert.equal(check().passed, pass);
      else assert.throws(check, assert.AssertionError, `${suite} ${states}`);
    }
  }
});

test('an exact candidate cannot be replaced at the same path', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'candidate-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = path.join(dir, 'candidate');
  const binary = fs.readFileSync(new URL('../../desktop/assets/icon.ico', import.meta.url));
  fs.writeFileSync(file, binary);
  const expected = createHash('sha256').update(binary).digest('hex');
  assert.equal(await digest(file, expected), expected);
  fs.truncateSync(file, binary.length - 1);
  await assert.rejects(digest(file, expected), assert.AssertionError);
});

test('the boundary check refuses a missing or reachable outside listener', async t => {
  const { requireDenied } = await import('./isolation.mjs');
  const { createServer } = await import('node:net');
  const { once } = await import('node:events');
  const server = createServer(socket => socket.destroy()).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  await assert.rejects(requireDenied(undefined), assert.AssertionError);
  await assert.rejects(requireDenied(server.address().port), assert.AssertionError);
});

// A worker may exit early, or print arbitrary text. Only complete Linux evidence may leave the supervisor.
test('source evidence requires each stage and a clean exit and strips unknown fields', async () => {
  const { evidence } = await import('./evidence.mjs');
  const { packages, windowsOnly, journeys } = await import('./results.mjs');
  const complete = {
    stage: 'complete', boundary: 'outside denied, private loopback available', node: process.version, npm: '11.21.3',
    guards: { passed: 3, skipped: 0, exceptions: [] }, rootInstall: true, desktopInstall: true, rootCheck: true,
    root: { passed: 905, skipped: 7, exceptions: windowsOnly }, desktopCheck: true, electron: '45.6.1',
    dashboard: 'recorded AAPL 0.0487 at 205.02, clean shutdown and lock reuse', paper: 'confirmed stand-in',
    dependencies: { passed: 9, skipped: 0, exceptions: [] }, source: { passed: 11, skipped: 2, exceptions: packages, journeys }, cleanup: true,
  };
  const read = (fields, code = 0) => evidence(JSON.stringify(fields), code, 'source');
  assert.deepEqual(read({ ...complete, privateText: 'not public' }), complete);
  for (const name of Object.keys(complete)) {
    const partial = { ...complete };
    delete partial[name];
    assert.equal(read(partial).result, 'failed', name);
  }
  assert.equal(read(complete, 1).result, 'failed');
  assert.equal(read({ ...complete, failure: 'execution' }).result, 'failed');
  assert.equal(read({ ...complete, source: { ...complete.source, exceptions: ['private', 'text'] } }).result, 'failed');
  assert.equal(evidence('', null, 'source').reason, 'worker-exit');
});
