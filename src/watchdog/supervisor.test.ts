// Intent: the approved plan's engine watchdog - a heartbeat checked every 30 seconds during the engine's
// sessions; missing for 2 minutes, the engine is force-stopped and started again with a notification;
// three restarts within an hour switch HALT on and stop the restarts; it never starts an engine nobody
// started that London day, and stops when the engine is stopped on purpose. The three an hour are the
// engine's, counted across npm start runs and desktop app openings on its data folder.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createWatchdog, type EngineHandle } from './supervisor.ts';
import { inEngineSession, londonDay } from './local.ts';

// Monday 7 December 2026, 14:45 in London: the London session runs to 16:30 and New York's is open.
const IN_SESSION = Date.parse('2026-12-07T14:45:00.000Z');
// Three minutes before London opens on the same Monday, with New York shut.
const BEFORE_OPEN = Date.parse('2026-12-07T07:57:00.000Z');
// Fifteen seconds before London midnight that Monday.
const BEFORE_MIDNIGHT = Date.parse('2026-12-07T23:59:45.000Z');

type KillMode = 'instant' | 'held' | 'fails';
interface StandIn extends EngineHandle { id: number; alive: boolean; reap?: () => void }
type Call =
  | { kind: 'launch'; id: number; byPerson: boolean; mono: number }
  | { kind: 'kill'; id: number; mono: number }
  | { kind: 'alert'; restart: number; halted: boolean }
  | { kind: 'halt'; reason: string }
  | { kind: 'gone'; code: number | null }
  | { kind: 'log'; line: string };

type HostFailure = 'halt' | 'alert' | 'launch' | 'read-kept' | 'keep';
// The restart record in an engine's data folder, as times on the wall clock.
interface KeptRestarts { times: number[] }

// The real supervisor with stand-in engines and clocks. The engine's clock runs with the monotonic one
// from base, as a live engine's and the wall clock do; the London day and sessions are the hosts' own.
// Each host step named in throwing throws, as a full disk, a missing notifier or a refused process start
// does. kept is the data folder's restart record, shared by a launcher opened again on that folder.
function harness(base: number, killMode: KillMode, throwing: HostFailure[] = [], kept: KeptRestarts = { times: [] }) {
  let mono = 0;
  let nextId = 1;
  let byPerson = false;
  const engines: StandIn[] = [];
  const calls: Call[] = [];
  const held: { engine: StandIn; resolve: () => void; reject: (error: Error) => void }[] = [];
  // The restart record as each launch found it, the launches that throw included.
  const keptAtLaunch: number[][] = [];
  const watchdog = createWatchdog<StandIn>({
    launch() {
      keptAtLaunch.push([...kept.times]);
      if (!byPerson && throwing.includes('launch')) throw new Error('spawn EAGAIN');
      const engine: StandIn = {
        id: nextId++,
        alive: true,
        kill: () => {
          calls.push({ kind: 'kill', id: engine.id, mono });
          if (killMode === 'instant') {
            exit(engine, null);
            return Promise.resolve();
          }
          return new Promise<void>((resolve, reject) => held.push({ engine, resolve, reject }));
        },
      };
      engines.push(engine);
      calls.push({ kind: 'launch', id: engine.id, byPerson, mono });
      return engine;
    },
    monotonic: () => mono,
    londonDay,
    inSession: inEngineSession,
    alert: (restart, halted) => {
      if (throwing.includes('alert')) throw new Error('no notifier');
      calls.push({ kind: 'alert', restart, halted });
    },
    log: line => calls.push({ kind: 'log', line }),
    halt: reason => {
      if (throwing.includes('halt')) throw new Error('ENOSPC: no space left on device');
      calls.push({ kind: 'halt', reason });
    },
    gone: code => calls.push({ kind: 'gone', code }),
    keptRestarts: () => {
      if (throwing.includes('read-kept')) throw new Error('EIO: i/o error, read');
      return kept.times.map(time => base + mono - time);
    },
    keepRestarts: ago => {
      if (throwing.includes('keep')) throw new Error('ENOSPC: no space left on device');
      kept.times = ago.map(age => base + mono - age);
    },
  });
  function exit(engine: StandIn, code: number | null) {
    engine.alive = false;
    watchdog.exit(engine, code);
  }
  return {
    watchdog,
    calls,
    engines,
    held,
    keptAtLaunch,
    get mono() { return mono; },
    wall: () => base + mono,
    advance(ms: number) { mono += ms; },
    current: () => engines.at(-1) ?? null,
    exit,
    start() {
      byPerson = true;
      try { return watchdog.start(); } finally { byPerson = false; }
    },
  };
}

const settle = async () => { for (let turn = 0; turn < 8; turn++) await null; };

test('a heartbeat missing for 2 minutes in session restarts the engine once, with one notification; 1 ms less does not', async () => {
  const h = harness(IN_SESSION, 'instant');
  const first = h.start();
  h.watchdog.ready(first, h.wall());
  h.advance(119_999);
  await h.watchdog.check();
  assert.equal(h.engines.length, 1);
  h.advance(1);
  await h.watchdog.check();
  assert.deepEqual(h.calls.filter(call => call.kind !== 'log'), [
    { kind: 'launch', id: 1, byPerson: true, mono: 0 },
    { kind: 'kill', id: 1, mono: 120_000 },
    { kind: 'alert', restart: 1, halted: false },
    { kind: 'launch', id: 2, byPerson: false, mono: 120_000 },
  ]);
  assert.equal(h.watchdog.phase, 'watching');
});

test('heartbeats every 30 seconds keep the engine running however long it runs', async () => {
  const h = harness(IN_SESSION, 'instant');
  const engine = h.start();
  h.watchdog.ready(engine, h.wall());
  for (let beat = 0; beat < 240; beat++) {
    h.advance(30_000);
    h.watchdog.beat(engine, h.wall());
    await h.watchdog.check();
  }
  assert.equal(h.engines.length, 1);
});

test('the third restart within an hour switches HALT on before it starts the engine, and no fourth follows', async () => {
  const h = harness(IN_SESSION, 'instant');
  h.watchdog.ready(h.start(), h.wall());
  for (let gap = 0; gap < 4; gap++) {
    h.advance(120_000);
    await h.watchdog.check();
  }
  const kept = h.calls.filter(call => call.kind === 'launch' || call.kind === 'halt' || call.kind === 'alert');
  assert.deepEqual(kept.map(call => call.kind), ['launch', 'alert', 'launch', 'alert', 'launch', 'halt', 'alert', 'launch']);
  assert.deepEqual(kept.filter(call => call.kind === 'alert'), [
    { kind: 'alert', restart: 1, halted: false },
    { kind: 'alert', restart: 2, halted: false },
    { kind: 'alert', restart: 3, halted: true },
  ]);
  assert.equal(h.watchdog.phase, 'halted');
});

test('restarts more than an hour apart are not counted together', async () => {
  const h = harness(IN_SESSION - 3 * 3_600_000, 'instant');
  h.watchdog.ready(h.start(), h.wall());
  for (const wait of [120_000, 40 * 60_000, 30 * 60_000]) {
    h.advance(wait);
    await h.watchdog.check();
  }
  // At 11:47, 12:27 and 12:57 London: the first is over an hour old at the third.
  assert.deepEqual(h.calls.filter(call => call.kind === 'alert'), [
    { kind: 'alert', restart: 1, halted: false },
    { kind: 'alert', restart: 2, halted: false },
    { kind: 'alert', restart: 2, halted: false },
  ]);
  assert.equal(h.calls.some(call => call.kind === 'halt'), false);
});

test('an engine silent outside its sessions is restarted once a session opens that day', async () => {
  const h = harness(BEFORE_OPEN, 'instant');
  h.watchdog.ready(h.start(), h.wall());
  h.advance(150_000);
  await h.watchdog.check();
  assert.equal(h.engines.length, 1);
  h.advance(30_000);
  await h.watchdog.check();
  assert.equal(h.engines.length, 2);
});

test('an engine silent on a London day after the one it was started on is not started again', async () => {
  const h = harness(IN_SESSION, 'instant');
  const engine = h.start();
  h.watchdog.ready(engine, h.wall());
  h.watchdog.beat(engine, h.wall() + 24 * 3_600_000);
  h.advance(120_000);
  await h.watchdog.check();
  assert.equal(h.engines.length, 1);
  assert.equal(h.watchdog.phase, 'ended');
});

test('a start that fails before the engine is ready is not retried', async () => {
  const h = harness(IN_SESSION, 'instant');
  h.exit(h.start(), 1);
  h.advance(600_000);
  await h.watchdog.check();
  assert.equal(h.engines.length, 1);
  assert.deepEqual(h.calls.at(-1), { kind: 'gone', code: 1 });
});

test('an engine started before London midnight and ready after it is not started again on the new day', async () => {
  const h = harness(BEFORE_MIDNIGHT, 'instant');
  const engine = h.start();
  h.advance(30_000);
  h.watchdog.ready(engine, h.wall());
  // Silent from 00:00:15 on Tuesday until New York's session opens at 14:30.
  h.advance(14.5 * 3_600_000);
  await h.watchdog.check();
  assert.equal(h.engines.length, 1);
  assert.equal(h.watchdog.phase, 'ended');
});

test('the hour counts a restart when its engine starts, not when its force-stop was asked for', async () => {
  const h = harness(IN_SESSION, 'held');
  h.watchdog.ready(h.start(), h.wall());
  const restart = async (wait: number, reapAfter = 0) => {
    h.advance(wait);
    const checking = h.watchdog.check();
    await settle();
    h.advance(reapAfter);
    const kill = h.held.shift()!;
    h.exit(kill.engine, null);
    kill.resolve();
    await checking;
  };
  await restart(120_000);
  await restart(120_000);
  // The third force-stop is asked for 59 min 59 s after the first restart and its engine ends 2 s later,
  // so the first restart is over an hour old when the third starts.
  await restart(3_599_000 - 120_000, 2_000);
  assert.deepEqual(h.calls.filter(call => call.kind === 'alert'), [
    { kind: 'alert', restart: 1, halted: false },
    { kind: 'alert', restart: 2, halted: false },
    { kind: 'alert', restart: 2, halted: false },
  ]);
  assert.equal(h.calls.some(call => call.kind === 'halt'), false);
});

test('a third restart whose HALT cannot be switched on starts nothing, and the host is told the engine is gone', async () => {
  const h = harness(IN_SESSION, 'instant', ['halt']);
  h.watchdog.ready(h.start(), h.wall());
  for (let gap = 0; gap < 3; gap++) {
    h.advance(120_000);
    await h.watchdog.check();
  }
  assert.deepEqual(h.calls.filter(call => call.kind === 'launch').length, 3);
  assert.deepEqual(h.calls.filter(call => call.kind === 'alert').map(call => call.kind === 'alert' && call.restart), [1, 2]);
  assert.deepEqual(h.calls.at(-1), { kind: 'gone', code: null });
  assert.equal(h.watchdog.phase, 'halted');
  assert.ok(h.calls.some(call => call.kind === 'log' && call.line === 'HALT could not be switched on: ENOSPC: no space left on device.'));
});

test('a notification that cannot be shown does not hold the restart', async () => {
  const h = harness(IN_SESSION, 'instant', ['alert']);
  h.watchdog.ready(h.start(), h.wall());
  h.advance(120_000);
  await h.watchdog.check();
  assert.equal(h.engines.length, 2);
  assert.equal(h.watchdog.phase, 'watching');
});

test('a restart whose engine cannot be started leaves the watchdog for a person to start the engine', async () => {
  const h = harness(IN_SESSION, 'instant', ['launch']);
  h.watchdog.ready(h.start(), h.wall());
  h.advance(120_000);
  await h.watchdog.check();
  assert.equal(h.watchdog.phase, 'idle');
  assert.deepEqual(h.calls.at(-1), { kind: 'gone', code: null });
  h.advance(600_000);
  await h.watchdog.check();
  assert.equal(h.engines.length, 1);
  h.watchdog.ready(h.start(), h.wall());
  assert.equal(h.watchdog.phase, 'watching');
});

test('a person\'s restart inside a frozen engine leaves it watched; its ready report starts a new watch in which the hour\'s restarts still count', async () => {
  const h = harness(IN_SESSION, 'instant');
  h.watchdog.ready(h.start(), h.wall());
  h.advance(120_000);
  await h.watchdog.check();
  h.watchdog.ready(h.current()!, h.wall());
  // Restart engine pressed: the engine is frozen and never reports ready.
  h.watchdog.restartedByPerson();
  h.advance(120_000);
  await h.watchdog.check();
  assert.equal(h.engines.length, 3);
  // Restart engine pressed on the engine now running, which restarts and reports ready.
  h.watchdog.restartedByPerson();
  h.watchdog.ready(h.current()!, h.wall());
  h.advance(120_000);
  await h.watchdog.check();
  assert.deepEqual(h.calls.filter(call => call.kind === 'alert'), [
    { kind: 'alert', restart: 1, halted: false },
    { kind: 'alert', restart: 2, halted: false },
    { kind: 'alert', restart: 3, halted: true },
  ]);
  assert.equal(h.watchdog.phase, 'halted');
});

test('a person\'s start of a crashed engine keeps the hour\'s restarts counted', async () => {
  const h = harness(IN_SESSION, 'instant');
  h.watchdog.ready(h.start(), h.wall());
  for (let gap = 0; gap < 2; gap++) {
    h.advance(120_000);
    await h.watchdog.check();
    h.watchdog.ready(h.current()!, h.wall());
  }
  // The engine crashes and Restart engine starts it before the watchdog does.
  h.exit(h.current()!, 1);
  h.watchdog.ready(h.start(), h.wall());
  h.advance(120_000);
  await h.watchdog.check();
  assert.deepEqual(h.calls.filter(call => call.kind === 'alert').at(-1), { kind: 'alert', restart: 3, halted: true });
  assert.equal(h.calls.filter(call => call.kind === 'halt').length, 1);
  assert.equal(h.watchdog.phase, 'halted');
});

test('after three restarts within an hour, an engine a person started again that hour is not restarted when it crashes; the person\'s next start is not held', async () => {
  const h = harness(IN_SESSION, 'instant');
  h.watchdog.ready(h.start(), h.wall());
  for (let gap = 0; gap < 3; gap++) {
    h.advance(120_000);
    await h.watchdog.check();
    h.watchdog.ready(h.current()!, h.wall());
  }
  assert.equal(h.watchdog.phase, 'halted');
  // The third engine crashes; Restart engine starts it, and it crashes again 30 s after its ready report.
  h.exit(h.current()!, 1);
  h.watchdog.ready(h.start(), h.wall());
  h.advance(30_000);
  h.exit(h.current()!, 1);
  h.advance(120_000);
  await h.watchdog.check();
  h.advance(30_000);
  await h.watchdog.check();
  assert.deepEqual(h.calls.filter(call => call.kind === 'launch').map(call => (call as { byPerson: boolean }).byPerson), [true, false, false, false, true]);
  assert.equal(h.calls.filter(call => call.kind === 'alert').length, 3);
  assert.deepEqual(h.calls.at(-1), { kind: 'gone', code: null });
  assert.equal(h.watchdog.phase, 'halted');
  h.watchdog.ready(h.start(), h.wall());
  assert.equal(h.engines.length, 6);
  assert.equal(h.watchdog.phase, 'watching');
});

test('npm start or the desktop app opened again on the same data folder counts the restarts kept from the past hour: after two, its first is the third, with HALT on, and an hour on they no longer count', async () => {
  const kept: KeptRestarts = { times: [] };
  const first = harness(IN_SESSION, 'instant', [], kept);
  first.watchdog.ready(first.start(), first.wall());
  for (let gap = 0; gap < 2; gap++) {
    first.advance(120_000);
    await first.watchdog.check();
    first.watchdog.ready(first.current()!, first.wall());
  }
  first.watchdog.stop();
  first.exit(first.current()!, 0);

  const again = harness(first.wall() + 60_000, 'instant', [], kept);
  again.watchdog.ready(again.start(), again.wall());
  again.exit(again.current()!, 1);
  again.advance(120_000);
  await again.watchdog.check();
  assert.deepEqual(again.calls.filter(call => call.kind === 'alert'), [{ kind: 'alert', restart: 3, halted: true }]);
  assert.equal(again.calls.filter(call => call.kind === 'halt').length, 1);
  assert.equal(again.watchdog.phase, 'halted');

  // From 15:52 London, an hour after the third restart at 14:52.
  const later = harness(again.wall() + 3_600_000, 'instant', [], kept);
  later.watchdog.ready(later.start(), later.wall());
  later.advance(120_000);
  await later.watchdog.check();
  assert.deepEqual(later.calls.filter(call => call.kind === 'alert'), [{ kind: 'alert', restart: 1, halted: false }]);
});

test('a restart record that cannot be read is taken as three restarts this hour: the watchdog starts the engine no more that hour, and a person\'s start still goes ahead', async () => {
  const h = harness(IN_SESSION, 'instant', ['read-kept']);
  h.watchdog.ready(h.start(), h.wall());
  h.exit(h.current()!, 1);
  h.advance(120_000);
  await h.watchdog.check();
  assert.equal(h.engines.length, 1);
  assert.equal(h.watchdog.phase, 'halted');
  assert.deepEqual(h.calls.at(-1), { kind: 'gone', code: null });
  assert.ok(h.calls.some(call => call.kind === 'log' && call.line === 'The watchdog\'s record of its restarts in the past hour cannot be read (EIO: i/o error, read), so it takes that hour to hold 3 and does not start this engine again for an hour; only a person\'s start does.'));
  h.watchdog.ready(h.start(), h.wall());
  assert.equal(h.engines.length, 2);
  assert.equal(h.watchdog.phase, 'watching');
});

test('a restart that cannot be saved in the watchdog\'s record is not made: the engine is left to a person\'s start, which still goes ahead', async () => {
  const h = harness(IN_SESSION, 'instant', ['keep']);
  h.watchdog.ready(h.start(), h.wall());
  h.advance(120_000);
  await h.watchdog.check();
  assert.equal(h.engines.length, 1);
  assert.equal(h.watchdog.phase, 'idle');
  assert.equal(h.calls.some(call => call.kind === 'alert' || call.kind === 'halt'), false);
  assert.deepEqual(h.calls.at(-1), { kind: 'gone', code: null });
  assert.ok(h.calls.some(call => call.kind === 'log' && call.line === 'This restart could not be saved in the watchdog\'s record (ENOSPC: no space left on device), so the engine is not started again: npm start or the desktop app opened again would not count it. Only a person\'s start starts it now.'));
  h.advance(600_000);
  await h.watchdog.check();
  assert.equal(h.engines.length, 1);
  h.watchdog.ready(h.start(), h.wall());
  assert.equal(h.engines.length, 2);
  assert.equal(h.watchdog.phase, 'watching');
});

test('a restart is saved in the watchdog\'s record before its engine starts, so one whose engine cannot be started still counts, there and in this watch', async () => {
  const kept: KeptRestarts = { times: [] };
  const h = harness(IN_SESSION, 'instant', ['launch'], kept);
  h.watchdog.ready(h.start(), h.wall());
  h.advance(120_000);
  await h.watchdog.check();
  assert.equal(h.engines.length, 1);
  assert.deepEqual(h.keptAtLaunch, [[], [IN_SESSION + 120_000]]);
  h.watchdog.ready(h.start(), h.wall());
  h.advance(120_000);
  await h.watchdog.check();
  assert.deepEqual(h.calls.filter(call => call.kind === 'alert'), [
    { kind: 'alert', restart: 1, halted: false },
    { kind: 'alert', restart: 2, halted: false },
  ]);
});

test('an engine whose force-stop ends after the last session closes is not started until a session opens that day, which is none', async () => {
  // Monday 20:57 London: New York's session closes at 21:00.
  const h = harness(Date.parse('2026-12-07T20:57:00.000Z'), 'held');
  h.watchdog.ready(h.start(), h.wall());
  h.advance(120_000);
  const checking = h.watchdog.check();
  await settle();
  assert.equal(h.held.length, 1);
  // The frozen engine takes until 21:01 to end.
  h.advance(120_000);
  const kill = h.held.shift()!;
  h.exit(kill.engine, null);
  kill.resolve();
  await checking;
  assert.equal(h.engines.length, 1);
  assert.equal(h.calls.some(call => call.kind === 'alert'), false);
  assert.equal(h.watchdog.phase, 'watching');
  // Tuesday's sessions belong to a day nobody started the engine on.
  h.advance(12 * 3_600_000);
  await h.watchdog.check();
  assert.equal(h.engines.length, 1);
  assert.equal(h.watchdog.phase, 'ended');
  assert.deepEqual(h.calls.at(-1), { kind: 'gone', code: null });
});

test('an engine stopped on purpose that stays silent for 2 minutes is force-stopped, with nothing started and HALT left alone', async () => {
  const h = harness(IN_SESSION, 'fails');
  const engine = h.start();
  h.watchdog.ready(engine, h.wall());
  h.watchdog.stop();
  h.advance(119_999);
  await h.watchdog.check();
  assert.equal(h.calls.some(call => call.kind === 'kill'), false);
  h.advance(1);
  const checking = h.watchdog.check();
  await settle();
  h.held.shift()!.reject(new Error('stand-in did not exit'));
  await checking;
  assert.deepEqual(h.calls.filter(call => call.kind !== 'log'), [
    { kind: 'launch', id: 1, byPerson: true, mono: 0 },
    { kind: 'kill', id: 1, mono: 120_000 },
  ]);
  assert.equal(h.watchdog.phase, 'stopped');
});

// The events of the bounded check below, each applied only where it can happen: a person's start, stop
// and Restart engine; the engine's ready report, heartbeat, crash, exit with 0 and stopping report; 30 s,
// 2 min and 12 h passing, each with a check; and the end of a force-stop the harness holds.
const EVENTS = ['start', 'personRestart', 'ready', 'beat', 'crash', 'exit0', 'stopping', 'stop', 'wait', 'gap', 'night', 'reap'] as const;
type Event = typeof EVENTS[number];

// The engine's sessions and London days in the week the bounded check runs in, typed from the exchanges'
// published hours rather than read from the code the hosts use. From Monday 7 to Sunday 13 December 2026
// London keeps GMT, so its day is the UTC date; London trades 08:00 to 16:30 and New York (EST) 14:30 to
// 21:00 UTC on weekdays, and neither has a holiday or early close that week.
const WEEK_FROM = Date.parse('2026-12-07T00:00:00.000Z');
const WEEK_TO = Date.parse('2026-12-14T00:00:00.000Z');
const DAY_MS = 86_400_000;
function expectedDay(at: number): string {
  if (at < WEEK_FROM || at >= WEEK_TO) throw new Error(`${new Date(at).toISOString()} is outside the typed week; lower the bound`);
  return new Date(at).toISOString().slice(0, 10);
}
function expectedInSession(at: number): boolean {
  const weekday = Math.floor((at - WEEK_FROM) / DAY_MS) < 5 && expectedDay(at) !== '';
  const minute = ((at - WEEK_FROM) % DAY_MS) / 60_000;
  return weekday && minute >= 8 * 60 && minute < 21 * 60;
}

// What the rules say, worked out from the events alone, not from the supervisor's state.
interface Expect {
  // The London day of the latest person's start or Restart engine, once its engine has reported ready.
  armedDay: string | null;
  // The engine clock's reading at that person's start or Restart engine.
  startAt: number;
  awaitingReady: boolean;
  // The engine a person restarted inside its own process, until it reports ready or ends.
  renewing: StandIn | null;
  stopped: boolean;
  ended: boolean;
  halted: boolean;
  // A force-stop failed while a restart was under way, which needs HALT on.
  haltDue: boolean;
  // Monotonic time of the current engine's launch or its latest ready or beat.
  lastAlive: number;
  // Engine-clock reading of the latest ready or beat, and the monotonic time it came.
  lastAt: number;
  lastAtMono: number;
  restarts: number[];
  // A restart decided at a check whose old engine has not yet exited.
  restartPending: boolean;
}

// What an event must do: force-stop the engine to start it again, force-stop a silent engine stopped on
// purpose, or start the engine in its place.
interface Decision { restart: boolean; stopKill: boolean; launch: boolean }

// Answers false when the last event cannot happen in the state the others leave.
async function run(base: number, killMode: KillMode, events: Event[]): Promise<boolean> {
  const h = harness(base, killMode);
  const x: Expect = { armedDay: null, startAt: 0, awaitingReady: false, renewing: null, stopped: false, ended: false, halted: false, haltDue: false, lastAlive: 0, lastAt: 0, lastAtMono: 0, restarts: [], restartPending: false };
  const trace: string[] = [];
  const fail = (message: string) => assert.fail(`${message}\nbase ${new Date(base).toISOString()}, kill ${killMode}, events: ${trace.join(' ')}`);
  let launched = false;
  let told = false;
  let seen = 0;

  // Every new call of the host since the last event, held against the rules.
  const audit = (decision: Decision | null) => {
    const fresh = h.calls.slice(seen);
    seen = h.calls.length;
    for (const [index, call] of fresh.entries()) {
      if (call.kind === 'launch') {
        if (h.engines.slice(0, -1).some(engine => engine.alive)) fail('an engine was started while another still ran');
        launched = true;
        told = false;
        if (call.byPerson) continue;
        if (x.stopped) fail('the engine was started again after it was stopped on purpose');
        if (x.halted || x.ended) fail('the engine was started again after the watchdog had given up on it');
        if (x.armedDay === null || x.awaitingReady) fail('the engine was started again before the person\'s start was ready');
        const at = x.lastAt + (h.mono - x.lastAtMono);
        if (expectedDay(at) !== x.armedDay || !expectedInSession(at)) fail('the engine was started again outside its sessions or on a day nobody started it');
        const previous = fresh[index - 1];
        if (previous?.kind !== 'alert') fail('a restart came without its notification just before it');
        x.restarts = x.restarts.filter(t => h.mono - t < 3_600_000);
        x.restarts.push(h.mono);
        if (x.restarts.length > 3) fail('the engine was started again a fourth time within an hour');
        if (x.restarts.length >= 3) {
          const halt = fresh.slice(0, index).findLastIndex(c => c.kind === 'halt');
          if (halt < 0) fail('the third restart within an hour started the engine without HALT switched on first');
          x.halted = true;
        }
        x.lastAlive = h.mono;
        x.restartPending = false;
        x.renewing = null;
      } else if (call.kind === 'kill') {
        if (!decision?.restart && !decision?.stopKill) fail('the engine was force-stopped when neither a restart nor the end of a stop was due');
      } else if (call.kind === 'halt') {
        if (x.haltDue) {
          x.haltDue = false;
          continue;
        }
        const third = x.restarts.filter(t => h.mono - t < 3_600_000).length >= 2;
        if (!third) fail('HALT was switched on before a third restart within an hour');
      } else if (call.kind === 'gone') {
        if (h.engines.some(engine => engine.alive)) fail('the engine was reported gone while it still ran');
        if (told) fail('the engine was reported gone twice');
        told = true;
      }
    }
    if (x.haltDue) fail('a force-stop failed during a restart and HALT was not switched on');
    if (decision?.launch && !fresh.some(call => call.kind === 'launch')) fail('a restart was due and none came');
    if (decision?.stopKill && !fresh.some(call => call.kind === 'kill')) fail('a silent engine stopped on purpose was not force-stopped');
    const noRestart = x.stopped || x.halted || x.ended || (!x.awaitingReady && x.armedDay === null);
    if (launched && !h.engines.some(engine => engine.alive) && noRestart && !x.restartPending && !told) fail('the engine is gone with no restart to follow, and the host was not told');
    if (decision && !decision.launch && fresh.some(call => call.kind === 'launch')) fail('the engine was started again where no restart was due');
  };

  const alive = () => {
    const engine = h.current();
    return engine?.alive ? engine : null;
  };

  // Whether the silent engine may be started in its place now; a day nobody started it on ends the watch.
  const mayStart = (): boolean => {
    const at = x.lastAt + (h.mono - x.lastAtMono);
    if (expectedDay(at) !== x.armedDay) {
      x.ended = true;
      return false;
    }
    return expectedInSession(at);
  };

  // What the rules call for at a check now. An engine that still runs is force-stopped first, and the
  // engine in its place is started at once only when that force-stop ends at once.
  const decide = (): Decision => {
    const silent = h.mono - x.lastAlive >= 120_000;
    if (x.stopped) return { restart: false, stopKill: silent && alive() !== null, launch: false };
    const watching = x.armedDay !== null && !x.awaitingReady && !x.halted && !x.ended && !x.restartPending;
    if (!watching || !silent || !mayStart()) return { restart: false, stopKill: false, launch: false };
    // Three restarts within the past hour end the restarts, a person's start since included.
    if (x.restarts.filter(t => h.mono - t < 3_600_000).length >= 3) {
      x.halted = true;
      return { restart: false, stopKill: false, launch: false };
    }
    return { restart: true, stopKill: false, launch: killMode === 'instant' || alive() === null };
  };

  const report = () => {
    x.lastAlive = h.mono;
    x.lastAt = h.wall();
    x.lastAtMono = h.mono;
  };

  for (const event of events) {
    trace.push(event);
    const engine = alive();
    let decision: Decision | null = null;
    switch (event) {
      case 'start':
        if (engine || x.restartPending || x.stopped) return false;
        h.start();
        Object.assign(x, { armedDay: null, startAt: h.wall(), awaitingReady: true, renewing: null, ended: false, halted: false, lastAlive: h.mono });
        break;
      case 'personRestart':
        if (!engine || x.stopped || x.restartPending) return false;
        h.watchdog.restartedByPerson();
        Object.assign(x, { renewing: engine, startAt: h.wall() });
        break;
      case 'ready':
        if (!engine) return false;
        h.watchdog.ready(engine, h.wall());
        report();
        if ((x.awaitingReady || x.renewing === engine) && !x.stopped && !x.restartPending) {
          Object.assign(x, { armedDay: expectedDay(x.startAt), awaitingReady: false, renewing: null, halted: false, ended: false });
        }
        break;
      case 'beat':
        if (!engine) return false;
        h.watchdog.beat(engine, h.wall());
        report();
        break;
      case 'crash':
      case 'exit0':
        if (!engine || h.held.some(kill => kill.engine === engine)) return false;
        h.exit(engine, event === 'crash' ? 1 : 0);
        x.renewing = null;
        if (x.awaitingReady) Object.assign(x, { awaitingReady: false, armedDay: null });
        // An engine that leaves with 0 while watched was stopped on purpose.
        else if (event === 'exit0' && x.armedDay !== null && !x.halted && !x.ended) x.stopped = true;
        break;
      case 'stopping':
        if (!engine) return false;
        h.watchdog.stopping(engine);
        x.stopped = true;
        break;
      case 'stop':
        if (x.stopped) return false;
        h.watchdog.stop();
        x.stopped = true;
        break;
      case 'wait':
      case 'gap':
      case 'night':
        h.advance(event === 'wait' ? 30_000 : event === 'gap' ? 120_000 : 12 * 3_600_000);
        decision = decide();
        if (decision.restart) x.restartPending = true;
        void h.watchdog.check();
        break;
      case 'reap': {
        const kill = h.held.shift();
        if (!kill) return false;
        if (killMode === 'fails') {
          kill.reject(new Error('stand-in did not exit'));
          // A restart whose old engine would not end needs HALT; a stop on purpose leaves HALT as it was.
          if (x.restartPending && !x.stopped) Object.assign(x, { halted: true, haltDue: true });
          x.restartPending = false;
          decision = { restart: false, stopKill: false, launch: false };
        } else {
          h.exit(kill.engine, null);
          kill.resolve();
          // The engine in its place starts only if it may start now, when the force-stop has ended.
          const launch = x.restartPending && !x.stopped && mayStart();
          if (!launch) x.restartPending = false;
          decision = { restart: false, stopKill: false, launch };
        }
        break;
      }
    }
    await settle();
    audit(decision);
  }
  return true;
}

// Every sequence of the events above up to the bound that can happen, from before any start, from each
// starting time and each way a force-stop can go; every prefix is run too.
async function explore(depth: number): Promise<number> {
  let runs = 0;
  for (const base of [IN_SESSION, BEFORE_OPEN, BEFORE_MIDNIGHT]) {
    for (const killMode of ['instant', 'held', 'fails'] as const) {
      const walk = async (prefix: Event[]): Promise<void> => {
        runs++;
        if (!(await run(base, killMode, prefix)) || prefix.length === depth) return;
        for (const event of EVENTS) await walk([...prefix, event]);
      };
      await walk([]);
    }
  }
  return runs;
}

const BOUND = Number(process.env.WATCHDOG_BOUND ?? 6);

test(`every order of up to ${BOUND} events keeps the watchdog's rules`, async () => {
  const runs = await explore(BOUND);
  console.log(`${runs} event orders run`);
  assert.ok(runs > 0);
});
