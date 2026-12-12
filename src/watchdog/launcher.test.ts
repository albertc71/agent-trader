// Intent: the approved plan's engine watchdog, checked on a stand-in engine that hangs, crashes and
// crash-loops - restarted on its own data folder and port after 2 minutes without a heartbeat, HALT on
// before the third restart within an hour, counted across npm start runs on that folder, never started
// again once stopped on purpose, on a day nobody started it, or after a start that failed. Real child
// processes; only the monotonic clocks are stand-ins.
import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ChildProcess } from 'node:child_process';
import { createLauncher } from './launcher.ts';

const program = fileURLToPath(new URL('./stand-in.ts', import.meta.url));
// Monday 7 December 2026, 14:45 in London, inside the London and New York sessions.
const READY_AT = Date.parse('2026-12-07T14:45:00.000Z');

// data: the folder of an earlier npm start, for one run again on it.
function setup(t: { after(fn: () => Promise<void>): void }, tail: string[] = ['--port', '0'], data = join(mkdtempSync(join(tmpdir(), 'agent-trader-launcher-')), 'data')) {
  const root = dirname(data);
  let now = 0;
  const notices: { title: string; body: string }[] = [];
  const lines: string[] = [];
  let gone: (code: number | null) => void = () => {};
  const goneCode = new Promise<number | null>(resolve => { gone = resolve; });
  const launcher = createLauncher({
    program,
    args: [data, String(READY_AT), ...tail],
    output: 'ignore',
    monotonic: () => now,
    echo: line => lines.push(line),
    notify: notice => notices.push(notice),
    onGone: code => gone(code),
  });
  t.after(async () => {
    launcher.forceStop();
    const engine = launcher.watchdog.engine;
    if (engine) await engine.exited;
    rmSync(root, { recursive: true, force: true });
  });
  const starts = () => existsSync(join(data, 'starts.jsonl'))
    ? readFileSync(join(data, 'starts.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { pid: number; args: string[]; halt: boolean })
    : [];
  return {
    data, launcher, notices, lines, goneCode, starts,
    advance(ms: number) { now += ms; },
    child: (): ChildProcess => launcher.watchdog.engine!.child,
    // The engine's next ready report; asked for as soon as it is started, before any message can arrive.
    ready: (child: ChildProcess) => next(child, 'ready'),
    // Freezes the engine and waits until it says it is frozen, so no heartbeat can follow.
    hang: (child: ChildProcess) => {
      const hanging = next(child, 'hanging');
      child.send({ do: 'hang' });
      return hanging;
    },
    log: () => readFileSync(join(data, 'watchdog.log'), 'utf8'),
  };
}

async function next(child: ChildProcess, type: string): Promise<void> {
  for (;;) {
    const [message] = await once(child, 'message') as [{ type?: string }];
    if (message.type === type) return;
  }
}

const exitOf = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : once(child, 'exit').then(() => undefined);

test('a hung engine is force-stopped and started again on its data folder and first port, with one notification', async t => {
  const s = setup(t);
  const first = s.launcher.start().child;
  await s.ready(first);
  await s.hang(first);
  s.advance(119_000);
  await s.launcher.check();
  assert.equal(s.starts().length, 1);
  s.advance(1_000);
  await s.launcher.check();
  const second = s.child();
  await s.ready(second);
  assert.notEqual(first.signalCode ?? first.exitCode, null, 'the hung engine has exited');
  const starts = s.starts();
  assert.equal(starts.length, 2);
  assert.notEqual(starts[1].pid, starts[0].pid);
  // The first engine was started on port 0 and reported the port it took; the restart asks for that port.
  assert.deepEqual(starts.map(start => start.args), [['--port', '0'], ['--port', '43210']]);
  assert.deepEqual(s.notices.map(notice => notice.title), ['agent-trader Demo engine restarting']);
  assert.match(s.log(), /No heartbeat for 120 s: force-stopping the engine to start it again\.\n.*Started the engine again \(restart 1 of 3 within an hour\)\.\n$/);
});

test('heartbeats every 30 seconds from the engine keep it from being restarted', async t => {
  const s = setup(t);
  const engine = s.launcher.start().child;
  await s.ready(engine);
  for (let beat = 1; beat <= 10; beat++) {
    s.advance(30_000);
    const delivered = next(engine, 'beat');
    engine.send({ do: 'beat', at: READY_AT + beat * 30_000 });
    await delivered;
    await s.launcher.check();
  }
  assert.equal(s.starts().length, 1);
  assert.deepEqual(s.notices, []);
});

test('a restart keeps the arguments after the port, and a trailing -- stays last', async t => {
  const s = setup(t, ['--port', '0', '--env', 'demo', '--']);
  const first = s.launcher.start().child;
  await s.ready(first);
  await s.hang(first);
  s.advance(120_000);
  await s.launcher.check();
  await s.ready(s.child());
  assert.deepEqual(s.starts().map(start => start.args), [['--port', '0', '--env', 'demo', '--'], ['--env', 'demo', '--port', '43210', '--']]);
});

test('one Ctrl+C that npm also passes on within a millisecond stops the engine once, in its own time', async t => {
  const s = setup(t);
  const engine = s.launcher.start().child;
  await s.ready(engine);
  s.launcher.signal();
  s.advance(0.1);
  s.launcher.signal();
  assert.equal(engine.killed, false, 'the engine was not force-stopped');
  assert.equal(await s.goneCode, 0);
  assert.equal(engine.exitCode, 0);
});

test('a second Ctrl+C a moment after the first force-stops an engine that has not stopped', async t => {
  const s = setup(t);
  const engine = s.launcher.start().child;
  await s.ready(engine);
  await s.hang(engine);
  s.launcher.signal();
  s.advance(250);
  s.launcher.signal();
  assert.equal(engine.killed, true, 'the engine was force-stopped');
  assert.equal(await s.goneCode, null);
  assert.equal(engine.signalCode, 'SIGKILL');
});

test('an engine that crash-loops is restarted three times, HALT on before the third start, and not a fourth', async t => {
  const s = setup(t);
  let engine = s.launcher.start().child;
  await s.ready(engine);
  for (let restart = 1; restart <= 3; restart++) {
    engine.send({ do: 'crash' });
    await exitOf(engine);
    s.advance(120_000);
    await s.launcher.check();
    engine = s.child();
    await s.ready(engine);
  }
  assert.deepEqual(s.starts().map(start => start.halt), [false, false, false, true]);
  assert.equal(s.notices.length, 3);
  assert.match(s.notices[2].body, /HALT is now on/);
  assert.match(readFileSync(join(s.data, 'HALT'), 'utf8'), /saved 3 restarts of this engine within an hour/);
  // The engine started with HALT on crashes too; the watchdog lets npm start end with its code.
  engine.send({ do: 'crash' });
  assert.equal(await s.goneCode, 1);
  s.advance(600_000);
  await s.launcher.check();
  assert.equal(s.starts().length, 4);
});

test('npm start run again on the same data folder counts the restarts of the past hour: after two, its first is the third, with HALT on', async t => {
  const first = setup(t);
  let engine = first.launcher.start().child;
  await first.ready(engine);
  for (let restart = 1; restart <= 2; restart++) {
    engine.send({ do: 'crash' });
    await exitOf(engine);
    first.advance(120_000);
    await first.launcher.check();
    engine = first.child();
    await first.ready(engine);
  }
  first.launcher.signal();
  assert.equal(await first.goneCode, 0);

  const again = setup(t, ['--port', '0'], first.data);
  engine = again.launcher.start().child;
  await again.ready(engine);
  engine.send({ do: 'crash' });
  await exitOf(engine);
  again.advance(120_000);
  await again.launcher.check();
  await again.ready(again.child());
  assert.deepEqual(again.starts().map(start => start.halt), [false, false, false, false, true]);
  assert.equal(again.notices.length, 1);
  assert.match(again.notices[0].body, /Restart 3 of 3 within an hour: HALT is now on/);
  assert.match(readFileSync(join(again.data, 'HALT'), 'utf8'), /saved 3 restarts of this engine within an hour/);
});

test('a person\'s stop lets the engine stop in its own time, and nothing starts after it', async t => {
  const s = setup(t);
  const engine = s.launcher.start().child;
  await s.ready(engine);
  s.launcher.stop();
  assert.equal(await s.goneCode, 0);
  assert.equal(engine.exitCode, 0);
  s.advance(600_000);
  await s.launcher.check();
  assert.equal(s.starts().length, 1);
  assert.match(s.log(), /Stopped on purpose; the watchdog stops\.\n$/);
});

test('an engine stopped on its own Ctrl+C is not started again', async t => {
  const s = setup(t);
  const engine = s.launcher.start().child;
  await s.ready(engine);
  engine.send({ do: 'stop-self' });
  assert.equal(await s.goneCode, 0);
  s.advance(600_000);
  await s.launcher.check();
  assert.equal(s.starts().length, 1);
  assert.match(s.log(), /The engine is stopping on purpose; the watchdog stops with it\.\n$/);
});

test('an engine silent on a London day after the day it was started is left alone', async t => {
  const s = setup(t);
  const engine = s.launcher.start().child;
  await s.ready(engine);
  // The engine ran on past midnight into Tuesday, still in session there, then hung.
  engine.send({ do: 'beat', at: READY_AT + 24 * 3_600_000 });
  await once(engine, 'message');
  await s.hang(engine);
  s.advance(150_000);
  await s.launcher.check();
  assert.equal(s.starts().length, 1);
  assert.deepEqual(s.notices, []);
  assert.match(s.log(), /No heartbeat for 150 s, but nobody started this engine on 2026-12-08, so it is not started again\.\n$/);
});

test('a start that fails before the engine is ready is not tried again, and its exit code is kept', async t => {
  const s = setup(t, ['fail']);
  s.launcher.start();
  assert.equal(await s.goneCode, 1);
  s.advance(600_000);
  await s.launcher.check();
  assert.equal(s.starts().length, 1);
  assert.match(s.lines.join('\n'), /exited with code 1 before it was ready; a start that fails is not retried/);
});
