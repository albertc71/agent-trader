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

// The offline sandbox denies the keyring and lacks dbus-run-session, so the Linux keyring tests may skip there
// for that reason alone, and on Windows as Linux only. Windows-only tests may skip only on Linux; nothing else may
// (docs/platform-checks.md, result sheet).
test('every pass or skip state of the named root tests and an unnamed one, with each keyring skip reason, on Linux and Windows', async () => {
  const { windowsOnly, linuxKeyring } = await import('./results.mjs');
  const unnamed = "Activity rewords the recorded engine's messages and leaves other text alone";
  const keyringStates = [null, 'dbus-run-session is not installed', 'dbus-send is not installed',
    'gnome-keyring-daemon is not installed', 'Linux only', ''];
  for (const windows of [false, true]) {
    const allowed = (name, reason) => windows
      ? linuxKeyring.includes(name) && reason === 'Linux only'
      : windowsOnly.includes(name) || (linuxKeyring.includes(name) && reason === 'dbus-run-session is not installed');
    for (let mask = 0; mask < 2 ** 8; mask++) {
      for (const first of keyringStates) {
        for (const second of keyringStates) {
          const states = [...[...windowsOnly, unnamed].map((name, i) => [name, mask >> i & 1 ? 'Windows only' : null]),
            [linuxKeyring[0], first], [linuxKeyring[1], second]];
          const lines = ['ok 1 - the recorded account names orders and fills, including a close without an opening order'];
          for (const [name, reason] of states) {
            lines.push(`ok ${lines.length + 1} - ${name}${reason === null ? '' : ` # SKIP${reason && ` ${reason}`}`}`);
          }
          const skipped = states.filter(([, reason]) => reason !== null);
          lines.push(`# tests ${lines.length}`, `# pass ${lines.length - skipped.length}`, `# skipped ${skipped.length}`, '# fail 0', '# cancelled 0', '# todo 0');
          const check = () => results(lines.join('\n'), 'root', windows);
          const label = `windows=${windows} mask=${mask} keyring=${first}|${second}`;
          if (skipped.every(([name, reason]) => allowed(name, reason))) assert.deepEqual(check().exceptions, skipped.map(([name]) => name), label);
          else assert.throws(check, assert.AssertionError, label);
        }
      }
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
  const { packages, windowsOnly, linuxKeyring, journeys } = await import('./results.mjs');
  const complete = {
    stage: 'complete', boundary: 'outside denied, private loopback available', node: process.version, npm: '11.21.3',
    guards: { passed: 3, skipped: 0, exceptions: [] }, rootInstall: true, desktopInstall: true, rootCheck: true,
    root: { passed: 989, skipped: 9, exceptions: [...windowsOnly, ...linuxKeyring] }, desktopCheck: true, electron: '45.6.1',
    dashboard: 'recorded AAPL 0.0487 at 205.02, clean shutdown and lock reuse', paper: 'confirmed stand-in',
    requests: { passed: 13, skipped: 0, exceptions: [] }, dependencies: { passed: 9, skipped: 0, exceptions: [] }, source: { passed: 12, skipped: 2, exceptions: packages, journeys }, cleanup: true,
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
  // Every set of root exceptions drawn from the named tests and one unnamed test.
  const unnamed = "Activity rewords the recorded engine's messages and leaves other text alone";
  const names = [...windowsOnly, ...linuxKeyring, unnamed];
  for (let mask = 0; mask < 2 ** names.length; mask++) {
    const exceptions = names.filter((_, i) => mask >> i & 1);
    const report = read({ ...complete, root: { passed: 989, skipped: exceptions.length, exceptions } });
    if (exceptions.includes(unnamed)) assert.equal(report.result, 'failed', exceptions.join('|'));
    else assert.deepEqual(report.root.exceptions, exceptions);
  }
  assert.equal(evidence('', null, 'source').reason, 'worker-exit');
});

// Loopback is not a blanket exception. Exercise the trace grammar without opening broker ports.
test('only the outside denial probe and test-bound destinations pass the audit', async () => {
  const { audit } = await import('./audit.mjs');
  const { Readable } = await import('node:stream');
  const start = 'execve("/usr/bin/node", ["/usr/bin/node", "scripts/platform/worker.mjs"], 0x0) = 0';
  const call = (op, port) => `[pid     6] ${op}(35, {sa_family=AF_INET, sin_port=htons(${port}), sin_addr=inet_addr("127.0.0.1")}, 16) = ${op === 'connect' ? '-1 ECONNREFUSED' : '0'}`;
  const check = (...rows) => audit(Readable.from([rows.join('\n')]), 32147);
  const probe = [start, call('connect', 32147)];
  assert.equal(await check(), 'launcher-unavailable');
  assert.equal(await check(start), 'audit-unavailable');
  assert.equal(await check(...probe, call('bind', 0), call('getsockname', 34577), call('connect', 34577)), null);
  const split = [
    call('bind', 0).replace(') = 0', ' <unfinished ...>'),
    call('bind', 35200).replace('pid     6', 'pid     7').replace(') = 0', ' <unfinished ...>'),
    '[pid     6] <... bind resumed>) = 0',
    '[pid     6] getsockname(35 <unfinished ...>',
    '[pid     7] <... bind resumed>) = -1 EADDRINUSE',
    '[pid     7] bind(35, {sa_family=AF_INET, sin_port=htons(0), sin_addr=inet_addr("127.0.0.1")}, 16) = 0',
    '[pid     7] getsockname(35 <unfinished ...>',
    call('getsockname', 34577).replace('getsockname(35, ', '<... getsockname resumed>, '),
    '[pid     7] <... getsockname resumed>, 0x0, [128]) = -1 EFAULT',
  ];
  assert.equal(await check(...probe, ...split, call('connect', 34577)), null);
  assert.equal(await check(...probe, ...split, call('connect', 35200)), 'forbidden-network');
  for (const port of [4001, 4002, 7496, 7497, 11434, 32147, 34577]) {
    assert.equal(await check(...probe, call('connect', port)), 'forbidden-network');
  }
});

// Public failure reports must identify known tests without forwarding TAP or arbitrary worker fields.
test('failed suites disclose only fixed identifiers, error classes and bounded exits', async () => {
  const { failedSuite } = await import('./results.mjs');
  const { evidence } = await import('./evidence.mjs');
  const secret = '/home/private/account?token=private-value';
  const tap = `not ok 10 - HALT pressed while a restart waits for a tick leaves the restarted engine halted
  ---
  location: '${secret}:123:1'
  error: '${secret}'
  name: 'TimeoutError'
  ...
not ok 580 - ${secret}
  ---
  location: '/work/src/orders/journal.test.ts:151:1'
  name: 'AssertionError'
  ...
not ok 999 - ${secret}
  ---
  name: '${secret}'
  ...`;
  for (const [stage, ids] of [['source', ['halt']], ['installed', ['halt']], ['root', ['journal']], ['guards', []]]) {
    const details = failedSuite(stage, tap, 1);
    assert.deepEqual(details, { ids, errors: ['AssertionError', 'TimeoutError'], exit: 1 });
  }
  for (const [file, id] of [['orders/journal-closes', 'journal'], ['orders/journal-split-closes', 'journal'],
    ['broker/adapters/ibkr/paper-engine-model', 'paper-engine'], ['real/real', 'real']]) {
    const split = tap.replace('orders/journal.test.ts', `${file}.test.ts`);
    assert.deepEqual(failedSuite('root', split, 1).ids, [id]);
  }
  for (const stage of ['source', 'root', secret]) {
    for (const exit of [0, 1, 255, 256, -1, null, 1.5, secret]) {
      for (const bad of [secret, null, { private: secret }, Array(1000).fill(secret)]) {
        for (const code of [0, 1, null]) {
          const details = { ids: ['journal', 'halt', 'halt', bad], errors: [bad, 'TimeoutError', 'TimeoutError'], exit, log: secret };
          const text = JSON.stringify({ stage, details, failure: secret, env: secret });
          assert.deepEqual(evidence(text, code, 'source'), {
            result: 'failed', stage: stage === secret ? 'worker' : stage, reason: 'worker-exit',
            details: { ids: stage === 'root' ? ['journal'] : stage === 'source' ? ['halt'] : [], errors: ['TimeoutError'],
              exit: exit === 1 || exit === 255 ? exit : 'unknown' },
          });
        }
      }
    }
  }
});

// Ubuntu startup failures must stay nonpassing without disclosing Electron stderr or arbitrary codes.
test('isolated desktop startup diagnostics survive TAP but redact every input split', async () => {
  const { startupDiagnostic } = await import('../../desktop/test/startup-diagnostic.ts');
  const { failedSuite } = await import('./results.mjs');
  const { evidence } = await import('./evidence.mjs');
  const privateText = '/home/private TOKEN=never-publish';
  const cases = [
    ['error while loading shared libraries: libprivate.so', 127, null, 'electron-missing-library'],
    ['Failed to move to new namespace: Operation not permitted', null, 'SIGABRT', 'electron-sandbox-refused'],
    ['No usable sandbox!', 1, null, 'electron-sandbox-refused'],
    ['unexpected failure', null, 'SIGTRAP', 'electron-signal'],
    ['unexpected failure', 0, null, 'electron-early-exit'],
    ['unexpected failure', null, null, 'electron-unknown'],
  ];
  for (const [message, exit, signal, expected] of cases) {
    for (let offset = 0; offset <= message.length; offset++) {
      const diagnostic = startupDiagnostic();
      diagnostic.observe(Buffer.from(privateText + message.slice(0, offset)));
      diagnostic.observe(Buffer.from(message.slice(offset) + privateText));
      const error = diagnostic.failure(exit, signal);
      assert.equal(error.code, expected);
      assert(!error.message.includes(privateText));
      const tap = `not ok 1 - ${privateText}\n  ---\n  code: '${error.code}'\n  error: '${privateText}'\n  ...`;
      const details = failedSuite('source', tap, 1);
      details.errors.push(privateText, 'electron-private');
      assert.deepEqual(evidence(JSON.stringify({ stage: 'source', details }), 1, 'full'), {
        result: 'failed', stage: 'source', reason: 'worker-exit', details: { ids: [], errors: [expected], exit: 1 },
      });
      assert.deepEqual(failedSuite('root', tap, 1).errors, []);
    }
  }
});
