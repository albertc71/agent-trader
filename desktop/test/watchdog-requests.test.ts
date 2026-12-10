import { strict as assert } from 'node:assert';
import { fork } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRequests, type EngineProcess } from '../src/requests.ts';

const program = fileURLToPath(new URL('../../src/watchdog/stand-in.ts', import.meta.url));

test('approved watchdog plan: the desktop request bridge restarts a hung stand-in and disarms on quit', async () => {
  let now = 0;
  let forks = 0;
  let alerts = 0;
  let quit = () => {};
  const didQuit = new Promise<void>(resolve => { quit = resolve; });
  const requests = createRequests({
    fork: () => {
      forks++;
      const child = fork(program, ['hang'], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      return Object.assign(child, { postMessage: (message: { id: number; name: string; input: unknown }) => { child.send(message); } }) as unknown as EngineProcess;
    },
    quit,
    watchdog: { now: () => now, day: () => '2026-12-08', inSession: () => true, log: () => {}, halt: () => {}, alert: () => { alerts++; } },
  });
  try {
    assert.deepEqual(await requests.request('state', {}), { ok: true, value: 'state' });
    now = 120_000;
    await requests.checkWatchdog();
    assert.equal(forks, 2);
    assert.equal(alerts, 1);
    assert.deepEqual(await requests.request('state', {}), { ok: true, value: 'state' });
    assert.equal(requests.beginQuit(), true);
    await didQuit;
    now += 120_000;
    await requests.checkWatchdog();
    assert.equal(forks, 2);
  } finally {
    requests.stop();
  }
});
