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
