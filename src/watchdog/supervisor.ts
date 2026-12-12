// The engine watchdog's decisions: from an engine's heartbeats and exits, and a person's starts and
// stops, when to force-stop that engine and start it again. Processes, files and notifications belong
// to the host that runs it (npm start's launcher or the desktop app's main process), so every order of
// these events can be run against this code with stand-in engines and clocks.

// The engine reports a heartbeat this often while its process runs; the watchdog checks as often.
export const BEAT_EVERY_MS = 30_000;
export const CHECK_EVERY_MS = 30_000;
export const MISSING_AFTER_MS = 120_000;
export const RESTART_WINDOW_MS = 3_600_000;
export const RESTART_LIMIT = 3;

export interface EngineHandle {
  // Ends the engine at once, frozen or busy, and resolves once it has exited; rejects when it has not.
  kill(): Promise<void>;
}

export interface WatchdogHost<E extends EngineHandle> {
  // Starts the engine again with the account, data folder, port and settings it was first started with.
  launch(): E;
  // Milliseconds on a clock that only moves forward: silences and the restart hour are measured on it.
  monotonic(): number;
  // The London day, and whether one of the engine's markets is in its regular session, at a time in
  // milliseconds on the engine's own clock, which on recorded answers is the recording's.
  londonDay(at: number): string;
  inSession(at: number): boolean;
  alert(restart: number, halted: boolean): void;
  log(line: string): void;
  // Switches HALT on in the engine's data folder, where every engine started on that folder reads it.
  halt(reason: string): void;
  // The engine has exited and no restart will follow.
  gone(code: number | null): void;
}

// idle: nobody has started the engine, or a person's start failed before the engine was ready.
// starting: a person started it; it is watched once it reports ready, and not started again if it fails first.
// halted: the restart limit was reached; ended: its heartbeat went missing on a day nobody started it.
// Neither restarts it again; only a person's start does.
export type WatchdogPhase = 'idle' | 'starting' | 'watching' | 'restarting' | 'halted' | 'ended' | 'stopped';

export function createWatchdog<E extends EngineHandle>(host: WatchdogHost<E>) {
  let phase: WatchdogPhase = 'idle';
  let engine: E | null = null;
  // The London day of the person's start this watch belongs to, read on the engine's clock when it was ready.
  let day = '';
  let lastAlive = 0;
  // The engine clock's last reading and the monotonic time it came, so the engine's time can be
  // carried forward while it is silent.
  let lastAt = 0;
  let lastAtMono = 0;
  let restarts: number[] = [];
  let waitLogged = false;
  // Whether the host has been told that this engine is gone for good; a launch clears it.
  let goneTold = false;

  function gone(code: number | null): void {
    if (goneTold) return;
    goneTold = true;
    host.gone(code);
  }

  function launch(): E {
    goneTold = false;
    engine = host.launch();
    lastAlive = host.monotonic();
    return engine;
  }

  function alive(at: number): void {
    const now = host.monotonic();
    lastAlive = now;
    lastAt = at;
    lastAtMono = now;
    waitLogged = false;
  }

  const seconds = (ms: number) => Math.round(ms / 1000);

  return {
    get phase(): WatchdogPhase { return phase; },
    get engine(): E | null { return engine; },

    // A person starts the engine: npm start, or the desktop app's first request or its Try again.
    start(): E {
      if (engine || phase === 'restarting' || phase === 'stopped') throw new Error('The engine is already running or was stopped on purpose');
      phase = 'starting';
      return launch();
    },

    // A person restarts the running engine inside its own process, as the desktop app's Restart engine
    // does: its next ready report starts a new watch for that day, with no restarts counted yet.
    restartedByPerson(): void {
      if (!engine || phase === 'restarting' || phase === 'stopped') return;
      phase = 'starting';
    },

    ready(from: E, at: number): void {
      if (from !== engine) return;
      alive(at);
      if (phase !== 'starting') return;
      phase = 'watching';
      day = host.londonDay(at);
      restarts = [];
      host.log(`Watching the engine a person started on ${day}: it is started again when its heartbeat is missing for ${seconds(MISSING_AFTER_MS)} s during its sessions that day.`);
    },

    beat(from: E, at: number): void {
      if (from === engine) alive(at);
    },

    // The engine is stopping on purpose, such as on its own Ctrl+C.
    stopping(from: E): void {
      if (from !== engine || phase === 'stopped') return;
      phase = 'stopped';
      host.log('The engine is stopping on purpose; the watchdog stops with it.');
    },

    exit(from: E, code: number | null): void {
      if (from !== engine) return;
      engine = null;
      if (phase === 'restarting') return;
      if (phase === 'watching') {
        // An engine leaves with 0 only from a stop asked for: its signals, the launcher's or a closed channel.
        if (code !== 0) {
          host.log(`The engine exited with ${code === null ? 'a signal' : `code ${code}`}; it is started again if no heartbeat comes for ${seconds(MISSING_AFTER_MS)} s.`);
          return;
        }
        phase = 'stopped';
        host.log('The engine stopped on purpose; the watchdog stops with it.');
      } else if (phase === 'starting') {
        phase = 'idle';
        host.log(`The engine exited with ${code === null ? 'a signal' : `code ${code}`} before it was ready; a start that fails is not retried.`);
      }
      gone(code);
    },

    // A person stops the engine on purpose. Answers the engine still running, which the host asks to
    // stop in its own time; nothing is started after this.
    stop(): E | null {
      if (phase !== 'stopped') {
        phase = 'stopped';
        host.log('Stopped on purpose; the watchdog stops.');
        if (!engine) gone(null);
      }
      return engine;
    },

    async check(): Promise<void> {
      if (phase !== 'watching') return;
      const now = host.monotonic();
      const silent = now - lastAlive;
      if (silent < MISSING_AFTER_MS) return;
      const at = lastAt + (now - lastAtMono);
      const today = host.londonDay(at);
      if (today !== day) {
        phase = 'ended';
        host.log(`No heartbeat for ${seconds(silent)} s, but nobody started this engine on ${today}, so it is not started again.`);
        if (!engine) gone(null);
        return;
      }
      if (!host.inSession(at)) {
        if (!waitLogged) host.log(`No heartbeat for ${seconds(silent)} s outside the engine's sessions; it is started again if still silent once a session opens today.`);
        waitLogged = true;
        return;
      }
      restarts = restarts.filter(t => now - t < RESTART_WINDOW_MS);
      restarts.push(now);
      const count = restarts.length;
      const last = count >= RESTART_LIMIT;
      phase = 'restarting';
      host.log(`No heartbeat for ${seconds(silent)} s: force-stopping the engine for restart ${count} of ${RESTART_LIMIT} within an hour.`);
      const old = engine;
      if (old) {
        try {
          await old.kill();
        } catch (error) {
          if (phase === 'restarting') phase = 'halted';
          host.halt('the engine watchdog could not stop an engine whose heartbeat was missing');
          host.log(`The engine could not be stopped (${error instanceof Error ? error.message : String(error)}); HALT is on and nothing is started.`);
          return;
        }
      }
      // A stop on purpose while the old engine was ending wins.
      if (phase !== 'restarting') return;
      if (last) host.halt(`the engine watchdog restarted this engine ${count} times within an hour`);
      host.alert(count, last);
      launch();
      waitLogged = false;
      phase = last ? 'halted' : 'watching';
      host.log(last
        ? `Started the engine again with HALT on: ${count} restarts within an hour, so the watchdog starts it no more.`
        : `Started the engine again (restart ${count} of ${RESTART_LIMIT} within an hour).`);
    },
  };
}

export type Watchdog<E extends EngineHandle> = ReturnType<typeof createWatchdog<E>>;
