// Intent: the approved plan's engine watchdog - a heartbeat checked every 30 seconds during the engine's
// sessions; missing for 2 minutes, the engine is force-stopped and started again with a notification;
// three restarts within an hour switch HALT on and stop the restarts; it never starts an engine nobody
// started that London day, and stops when the engine is stopped on purpose.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createWatchdog, type EngineHandle } from './supervisor.ts';
import { inEngineSession, londonDay } from './local.ts';

// Monday 7 December 2026, 14:45 in London: the London session runs to 16:30 and New York's is open.
const IN_SESSION = Date.parse('2026-12-07T14:45:00.000Z');
// Three minutes before London opens on the same Monday, with New York shut.
const BEFORE_OPEN = Date.parse('2026-12-07T07:57:00.000Z');

type KillMode = 'instant' | 'held' | 'fails';
interface StandIn extends EngineHandle { id: number; alive: boolean; reap?: () => void }
type Call =
  | { kind: 'launch'; id: number; byPerson: boolean; mono: number }
  | { kind: 'kill'; id: number; mono: number }
  | { kind: 'alert'; restart: number; halted: boolean }
  | { kind: 'halt'; reason: string }
  | { kind: 'gone'; code: number | null }
  | { kind: 'log'; line: string };

// The real supervisor with stand-in engines and clocks. The engine's clock runs with the monotonic one
// from base, as a live engine's does; the London day and sessions are the hosts' own.
function harness(base: number, killMode: KillMode) {
  let mono = 0;
  let nextId = 1;
  let byPerson = false;
  const engines: StandIn[] = [];
  const calls: Call[] = [];
  const held: { engine: StandIn; resolve: () => void; reject: (error: Error) => void }[] = [];
  const watchdog = createWatchdog<StandIn>({
    launch() {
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
    alert: (restart, halted) => calls.push({ kind: 'alert', restart, halted }),
    log: line => calls.push({ kind: 'log', line }),
    halt: reason => calls.push({ kind: 'halt', reason }),
    gone: code => calls.push({ kind: 'gone', code }),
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

// The events of the bounded check below, each applied only where it can happen.
const EVENTS = ['start', 'personRestart', 'ready', 'beat', 'crash', 'exit0', 'stopping', 'stop', 'wait', 'gap', 'night', 'reap'] as const;
type Event = typeof EVENTS[number];

// What the rules say, worked out from the events alone, not from the supervisor's state.
interface Expect {
  // The London day of the ready that followed the latest person's start, once it has come.
  armedDay: string | null;
  awaitingReady: boolean;
  stopped: boolean;
  ended: boolean;
  halted: boolean;
  // Monotonic time of the current engine's launch or its latest ready or beat.
  lastAlive: number;
  // Engine-clock reading of the latest ready or beat, and the monotonic time it came.
  lastAt: number;
  lastAtMono: number;
  restarts: number[];
  // A restart decided at a check whose old engine has not yet exited.
  restartPending: boolean;
}

// Answers false when the last event cannot happen in the state the others leave.
async function run(base: number, killMode: KillMode, events: Event[]): Promise<boolean> {
  const h = harness(base, killMode);
  const x: Expect = { armedDay: null, awaitingReady: false, stopped: false, ended: false, halted: false, lastAlive: 0, lastAt: 0, lastAtMono: 0, restarts: [], restartPending: false };
  const trace: string[] = [];
  const fail = (message: string) => assert.fail(`${message}\nbase ${new Date(base).toISOString()}, kill ${killMode}, events: ${trace.join(' ')}`);
  let goneSinceLaunch = false;
  let seen = 0;

  // Every new call of the host since the last event, held against the rules.
  const audit = (decision: { due: boolean; at: number } | null) => {
    const fresh = h.calls.slice(seen);
    seen = h.calls.length;
    for (const [index, call] of fresh.entries()) {
      if (call.kind === 'launch') {
        if (h.engines.slice(0, -1).some(engine => engine.alive)) fail('an engine was started while another still ran');
        goneSinceLaunch = false;
        if (call.byPerson) continue;
        if (x.stopped) fail('the engine was started again after it was stopped on purpose');
        if (x.halted || x.ended) fail('the engine was started again after the watchdog had given up on it');
        if (x.armedDay === null || x.awaitingReady) fail('the engine was started again before the person\'s start was ready');
        const previous = fresh[index - 1];
        if (previous?.kind !== 'alert') fail('a restart came without its notification just before it');
        x.restarts = x.restarts.filter(t => h.mono - t < 3_600_000);
        x.restarts.push(h.mono);
        if (x.restarts.length > 3) fail('more than three restarts within an hour');
        if (x.restarts.length === 3) {
          const halt = fresh.slice(0, index).findLastIndex(c => c.kind === 'halt');
          if (halt < 0) fail('the third restart within an hour started the engine without HALT switched on first');
          x.halted = true;
        }
        x.lastAlive = h.mono;
        x.restartPending = false;
      } else if (call.kind === 'kill') {
        if (!decision?.due) fail('the engine was force-stopped when no restart was due');
      } else if (call.kind === 'halt') {
        const third = x.restarts.filter(t => h.mono - t < 3_600_000).length === 2;
        if (!third && killMode !== 'fails') fail('HALT was switched on before a third restart within an hour');
      } else if (call.kind === 'gone') {
        if (h.engines.some(engine => engine.alive)) fail('the engine was reported gone while it still ran');
        if (goneSinceLaunch) fail('the engine was reported gone twice');
        goneSinceLaunch = true;
      }
    }
    if (decision?.due && killMode === 'instant' && !fresh.some(call => call.kind === 'launch')) fail('a restart was due at this check and none came');
    const noRestart = x.stopped || x.halted || x.ended || (!x.awaitingReady && x.armedDay === null);
    if (!h.engines.some(engine => engine.alive) && noRestart && !x.restartPending && !goneSinceLaunch) fail('the engine is gone with no restart to follow, and the host was not told');
    if (decision && !decision.due && fresh.some(call => call.kind === 'launch' || call.kind === 'kill')) fail('the engine was restarted at a check where no restart was due');
  };

  // Whether the rules call for a restart at a check now.
  const due = (): { due: boolean; at: number } => {
    const at = x.lastAt + (h.mono - x.lastAtMono);
    const watching = x.armedDay !== null && !x.awaitingReady && !x.stopped && !x.halted && !x.ended && !x.restartPending;
    if (!watching || h.mono - x.lastAlive < 120_000) return { due: false, at };
    if (londonDay(at) !== x.armedDay) {
      x.ended = true;
      return { due: false, at };
    }
    return { due: inEngineSession(at), at };
  };

  const alive = () => {
    const engine = h.current();
    return engine?.alive ? engine : null;
  };
  const report = () => {
    x.lastAlive = h.mono;
    x.lastAt = h.wall();
    x.lastAtMono = h.mono;
  };

  for (const event of events) {
    trace.push(event);
    const engine = alive();
    let decision: { due: boolean; at: number } | null = null;
    switch (event) {
      case 'start':
        if (engine || x.restartPending || x.stopped) return false;
        h.start();
        Object.assign(x, { armedDay: null, awaitingReady: true, stopped: false, ended: false, halted: false, lastAlive: h.mono, restarts: [] });
        break;
      case 'personRestart':
        if (!engine || x.stopped || x.restartPending) return false;
        h.watchdog.restartedByPerson();
        Object.assign(x, { awaitingReady: true, halted: false, ended: false, restarts: [] });
        break;
      case 'ready':
        if (!engine) return false;
        h.watchdog.ready(engine, h.wall());
        report();
        if (x.awaitingReady && !x.stopped && !x.restartPending) {
          x.awaitingReady = false;
          x.armedDay = londonDay(h.wall());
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
        if (x.awaitingReady) Object.assign(x, { awaitingReady: false, armedDay: null });
        else if (event === 'exit0' && x.armedDay !== null) x.stopped = true;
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
        decision = due();
        if (decision.due) x.restartPending = true;
        void h.watchdog.check();
        break;
      case 'reap': {
        const kill = h.held.shift();
        if (!kill) return false;
        if (killMode === 'fails') {
          kill.reject(new Error('stand-in did not exit'));
          x.halted = true;
          x.restartPending = false;
        } else {
          h.exit(kill.engine, null);
          kill.resolve();
          if (x.stopped) x.restartPending = false;
        }
        break;
      }
    }
    await settle();
    audit(decision);
  }
  return true;
}

// Every sequence of the events above up to the bound that can happen, from each starting time and each
// way a force-stop can go; every prefix is run too.
async function explore(depth: number): Promise<number> {
  let runs = 0;
  for (const base of [IN_SESSION, BEFORE_OPEN]) {
    for (const killMode of ['instant', 'held', 'fails'] as const) {
      const walk = async (prefix: Event[]): Promise<void> => {
        runs++;
        if (!(await run(base, killMode, prefix)) || prefix.length === depth) return;
        for (const event of EVENTS) await walk([...prefix, event]);
      };
      await walk(['start']);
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
