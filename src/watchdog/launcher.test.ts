import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createLauncher } from './launcher.ts';

const program = fileURLToPath(new URL('./stand-in.ts', import.meta.url));

test('approved watchdog plan: a hung stand-in restarts and the third restart sets HALT', async () => {
  let now = 0;
  let alerts = 0;
  let halts = 0;
  let ready = () => {};
  const nextReady = () => new Promise<void>(resolve => { ready = resolve; });
  const launcher = createLauncher({
    program, args: ['hang'], cwd: process.cwd(), day: () => '2026-12-08', inSession: () => true,
    now: () => now, log: () => {}, alert: () => { alerts++; }, halt: () => { halts++; },
    onMessage: message => { if ((message as { type: string }).type === 'ready') ready(); },
  });
  try {
    let started = nextReady();
    launcher.start();
    await started;
    for (let i = 0; i < 3; i++) {
      now += 120_000;
      started = nextReady();
      await launcher.check();
      await started;
    }
    assert.equal(alerts, 3);
    assert.equal(halts, 1);
    now += 120_000;
    await launcher.check();
    assert.equal(alerts, 3);
  } finally {
    await launcher.stop();
  }
});

test('approved watchdog plan: a crashed stand-in restarts and deliberate stop prevents another launch', async () => {
  let now = 0;
  let exits = 0;
  let exited = () => {};
  const nextExit = () => new Promise<void>(resolve => { exited = resolve; });
  let alerts = 0;
  const launcher = createLauncher({
    program, args: ['crash'], cwd: process.cwd(), day: () => '2026-12-08', inSession: () => true,
    now: () => now, log: () => {}, alert: () => { alerts++; }, halt: () => {},
    onExit: () => { exits++; exited(); },
  });
  try {
    let done = nextExit();
    launcher.start();
    await done;
    now = 120_000;
    done = nextExit();
    await launcher.check();
    await done;
    assert.equal(exits, 2);
    await launcher.stop();
    now += 120_000;
    await launcher.check();
    assert.equal(alerts, 1);
  } finally {
    await launcher.stop();
  }
});
