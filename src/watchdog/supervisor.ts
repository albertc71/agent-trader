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
  // Switches HALT on in the engine's data folder, where every engine started on that folder reads it;
  // throws when it cannot.
  halt(reason: string): void;
  // The watchdog's own restarts of this engine within the past hour, each counted from its save, which
  // comes before its engine starts, whether or not that engine then starts. They are kept in its data
  // folder so that a watch begun after npm start or the desktop app is opened again counts them, each as
  // milliseconds before now; reading throws when the record is there but cannot be read, keeping when
  // it cannot be written.
  keptRestarts(): number[];
  keepRestarts(ago: number[]): void;
  // The engine has exited and no restart will follow.
  gone(code: number | null): void;
}

// idle: nobody has started the engine, or a person's start failed before the engine was ready, or a
// restart could not be saved or could not start it.
// starting: a person started it; it is watched once it reports ready, and not started again if it fails first.
// halted: the restart limit was reached, or HALT went on because a restart could not go ahead; ended:
// its heartbeat went missing on a day nobody started it. Neither restarts it again; only a person's start does.
// stopped: stopped on purpose; an engine still running then is only ever ended, once silent.
export type WatchdogPhase = 'idle' | 'starting' | 'watching' | 'restarting' | 'halted' | 'ended' | 'stopped';

export function createWatchdog<E extends EngineHandle>(host: WatchdogHost<E>) {
  let phase: WatchdogPhase = 'idle';
  let engine: E | null = null;
  // The London day of the person's start this watch belongs to, on the engine's clock.
  let day = '';
  // When that start was asked for, on the monotonic clock: the engine reports its clock only once it is
  // ready, which can be after London midnight, so the day is read at the start, carried back from there.
  let startedMono = 0;
  // A running engine a person restarted inside its own process: until its ready report confirms the
  // restart, the watch it had goes on, so a frozen engine asked to restart is still restarted.
  let renewing: E | null = null;
  let lastAlive = 0;
  // The engine clock's last reading and the monotonic time it came, so the engine's time can be
  // carried forward while it is silent.
  let lastAt = 0;
  let lastAtMono = 0;
  // The watchdog's own restarts within the past hour, each from its save, on the monotonic clock. A
  // person's start or Restart engine adds none and clears none: the limit is the engine's, not one
  // watch's, so after three the watchdog starts it no more that hour even when a person has started it
  // since, here or in an earlier npm start or desktop app on its data folder. That record is read at the
  // first watch, when npm start's launcher first knows the data folder; no launch comes before it.
  let restarts: number[] = [];
  let keptRead = false;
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
    renewing = null;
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
  const why = (error: unknown) => error instanceof Error ? error.message : String(error);

  // Whether the silent engine may be started again now, read on the engine's clock carried through its
  // silence; when it may not, the phase and the log say why.
  function mayStart(): boolean {
    const now = host.monotonic();
    const silent = seconds(now - lastAlive);
    const at = lastAt + (now - lastAtMono);
    const today = host.londonDay(at);
    if (today !== day) {
      phase = 'ended';
      host.log(`No heartbeat for ${silent} s, but nobody started this engine on ${today}, so it is not started again.`);
      if (!engine) gone(null);
      return false;
    }
    if (!host.inSession(at)) {
      phase = 'watching';
      if (!waitLogged) host.log(`No heartbeat for ${silent} s outside the engine's sessions; it is started again if still silent once a session opens today.`);
      waitLogged = true;
      return false;
    }
    return true;
  }

  function switchHalt(reason: string): boolean {
    try {
      host.halt(reason);
      return true;
    } catch (error) {
      host.log(`HALT could not be switched on: ${why(error)}.`);
      return false;
    }
  }

  return {
    get phase(): WatchdogPhase { return phase; },
    get engine(): E | null { return engine; },

    // A person starts the engine: npm start, or the desktop app's first request or its Restart engine while no engine runs.
    start(): E {
      if (engine || phase === 'restarting' || phase === 'stopped') throw new Error('The engine is already running or was stopped on purpose');
      phase = 'starting';
      startedMono = host.monotonic();
      return launch();
    },

    // A person restarts the running engine inside its own process, as the desktop app's Restart engine
    // does: its next ready report starts a new watch for that day.
    restartedByPerson(): void {
      if (!engine || phase === 'restarting' || phase === 'stopped') return;
      renewing = engine;
      startedMono = host.monotonic();
    },

    ready(from: E, at: number): void {
      if (from !== engine) return;
      alive(at);
      if (phase !== 'starting' && from !== renewing) return;
      if (phase === 'restarting' || phase === 'stopped') return;
      renewing = null;
      phase = 'watching';
      day = host.londonDay(at - (host.monotonic() - startedMono));
      host.log(`Watching the engine a person started on ${day}: it is started again when its heartbeat is missing for ${seconds(MISSING_AFTER_MS)} s during its sessions that day.`);
      if (keptRead) return;
      keptRead = true;
      const now = host.monotonic();
      try {
        restarts = host.keptRestarts().map(ago => now - ago);
      } catch (error) {
        // An unknown count could already be three, so the hour is taken as full.
        restarts = Array<number>(RESTART_LIMIT).fill(now);
        host.log(`The watchdog's record of its restarts in the past hour cannot be read (${why(error)}), so it takes that hour to hold ${RESTART_LIMIT} and does not start this engine again for an hour; only a person's start does.`);
      }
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
      renewing = null;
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
      const now = host.monotonic();
      const silent = now - lastAlive;
      if (silent < MISSING_AFTER_MS) return;
      // A stop on purpose finishes even when the engine can no longer stop itself, and starts nothing.
      if (phase === 'stopped') {
        if (!engine) return;
        host.log(`No heartbeat for ${seconds(silent)} s while the engine stops on purpose: force-stopping it, and nothing is started.`);
        await engine.kill().catch((error: unknown) => host.log(`The engine could not be stopped (${why(error)}).`));
        return;
      }
      if (phase !== 'watching' || !mayStart()) return;
      if (restarts.filter(t => now - t < RESTART_WINDOW_MS).length >= RESTART_LIMIT) {
        phase = 'halted';
        host.log(`No heartbeat for ${seconds(silent)} s, but the watchdog has saved ${RESTART_LIMIT} restarts of this engine within the past hour, each counted whether or not its engine then started, so it does not start it again; only a person's start does.`);
        if (!engine) gone(null);
        return;
      }
      phase = 'restarting';
      waitLogged = false;
      host.log(`No heartbeat for ${seconds(silent)} s: force-stopping the engine to start it again.`);
      const old = engine;
      if (old) {
        try {
          await old.kill();
        } catch (error) {
          host.log(`The engine could not be stopped (${why(error)}).`);
          // A stop on purpose while the old engine was ending wins, and leaves HALT as it was.
          if (phase !== 'restarting') return;
          phase = 'halted';
          if (switchHalt('the engine watchdog could not stop an engine whose heartbeat was missing')) host.log('HALT is on and nothing is started.');
          return;
        }
      }
      if (phase !== 'restarting') return;
      // The force-stop can end after the sessions have closed or the London day has turned, and the
      // rules hold for the engine started in its place.
      if (!mayStart()) return;
      // The hour counts each restart from its save, after the force-stop and just before its launch, so a
      // slow force-stop moves none across its edge.
      const savedAt = host.monotonic();
      const counted = [...restarts.filter(t => savedAt - t < RESTART_WINDOW_MS), savedAt];
      // Saved before the engine starts, so that npm start or the desktop app opened again counts this
      // restart even when this process ends with it; a restart the record cannot hold is not made.
      try {
        host.keepRestarts(counted.map(t => savedAt - t));
      } catch (error) {
        phase = 'idle';
        host.log(`This restart could not be saved in the watchdog's record (${why(error)}), so the engine is not started again: npm start or the desktop app opened again would not count it. Only a person's start starts it now.`);
        gone(null);
        return;
      }
      // A restart counts from its save, as in the record, whether or not its engine then starts.
      restarts = counted;
      const count = restarts.length;
      const last = count >= RESTART_LIMIT;
      if (last && !switchHalt(`the engine watchdog saved ${count} restarts of this engine within an hour`)) {
        phase = 'halted';
        host.log(`Restart ${count} within an hour needs HALT on first, so the engine is not started again.`);
        gone(null);
        return;
      }
      try {
        host.alert(count, last);
      } catch (error) {
        host.log(`The restart notification could not be shown (${why(error)}); the restart goes ahead.`);
      }
      try {
        launch();
      } catch (error) {
        phase = last ? 'halted' : 'idle';
        host.log(`The engine could not be started again (${why(error)}); this restart still counts, and only a person's start starts it now.`);
        gone(null);
        return;
      }
      phase = last ? 'halted' : 'watching';
      host.log(last
        ? `Started the engine again with HALT on: ${count} restarts within an hour, so the watchdog starts it no more.`
        : `Started the engine again (restart ${count} of ${RESTART_LIMIT} within an hour).`);
    },
  };
}

export type Watchdog<E extends EngineHandle> = ReturnType<typeof createWatchdog<E>>;
