import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { recordedRun } from '../../desktop/test/recorded-run.ts';
import { acquireEngineLock } from '../../src/loop/engine-lock.ts';
import { cycle } from './results.mjs';

export async function recorded(npm) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'recorded-'));
  const run = recordedRun(root);
  fs.mkdirSync(run.data);
  assert.deepEqual(fs.readdirSync(run.data), []);
  const args = run.args.filter((arg, i, all) => arg !== '--llm-config' && all[i - 1] !== '--llm-config');
  const stop = path.join(root, 'stop');
  const child = npm(['start', '--', ...args, '--port', '0'], {
    // Windows kill() forcibly terminates Node. Deliver SIGINT to the CLI's own handler instead.
    NODE_OPTIONS: `--import="${new URL('./interrupt.mjs', import.meta.url).href}"`, PLATFORM_STOP: stop,
  });
  const closed = once(child, 'close');
  let output = '';
  child.stdout.on('data', data => { output = (output + data).slice(-8192); });
  child.stderr.resume();
  // The CLI records a fill on the journal's first minute reconciliation, not at submission.
  const deadline = Date.now() + 105_000;
  try {
    const pending = async () => {
      assert(child.exitCode === null && child.signalCode === null && Date.now() < deadline);
      await delay(100);
    };
    const address = /dashboard listening on (http:\/\/127\.0\.0\.1:\d+)\r?\n/;
    while (!address.test(output)) await pending();
    const url = output.match(address)[1];
    const get = async route => {
      const response = await fetch(url + route, { redirect: 'error', signal: AbortSignal.timeout(5000) });
      assert.equal(response.status, 200);
      return response;
    };
    assert.match(await (await get('/')).text(), /<title>agent-trader · Demo Dashboard<\/title>/);
    let state;
    do {
      await pending();
      state = await (await get('/api/state')).json();
      assert.equal(state.status.lastError, null);
    } while (!state.status.lastTickAt || !state.orders.fills.length);
    cycle(state);
  } finally {
    fs.writeFileSync(stop, '', { flag: 'wx' });
    const timer = setTimeout(() => child.kill(), 15_000);
    try { assert.deepEqual(await closed, [0, null]); } finally { clearTimeout(timer); }
  }
  // The foreground watchdog receives SIGINT and relays one shutdown over IPC.
  assert.deepEqual(output.match(/Stopping agent-trader \([^)]+\)/g), ['Stopping agent-trader (launcher)']);
  assert(!fs.existsSync(path.join(run.data, 'engine.lock.pid')));
  acquireEngineLock(run.data).release();
}
