import { recordRestart, watchdogDecision, type WatchdogState } from './policy.ts';

export interface WatchedChild {
  stop(): Promise<void>;
  shutdown?(): Promise<void>;
}

export interface WatchdogOptions {
  day(now: number): string;
  inSession(now: number): boolean;
  start(onHeartbeat: () => void, onExit: () => void, onReady: () => void): WatchedChild;
  alert(): void;
  log(message: string): void;
  halt(): void;
  now(): number;
}

export function createWatchdog(options: WatchdogOptions) {
  let state: WatchdogState = { startedDay: null, stopped: true, halted: false, lastHeartbeat: 0, restarts: [] };
  let child: WatchedChild | null = null;
  let generation = 0;
  let checking = false;
  let terminating: Promise<void> | null = null;
  let ready = false;
  let deadline: ReturnType<typeof setTimeout> | null = null;
  let checkNow: () => Promise<void> = async () => {};
  function scheduleDeadline(): void {
    if (deadline) clearTimeout(deadline);
    deadline = setTimeout(() => { void checkNow().catch(error => options.log(`Watchdog check failed: ${String(error)}`)); }, 120_000);
    deadline.unref();
  }

  function launch(): void {
    const current = ++generation;
    child = options.start(
      () => { if (current === generation && !state.stopped) { state.lastHeartbeat = options.now(); scheduleDeadline(); } },
      () => { if (current === generation) child = null; },
      () => { if (current === generation && !state.stopped) { ready = true; state.lastHeartbeat = options.now(); scheduleDeadline(); } },
    );
  }

  const controller = {
    start(): void {
      if (!state.stopped || child) throw new Error('Engine already started');
      const now = options.now();
      state = { startedDay: options.day(now), stopped: false, halted: false, lastHeartbeat: now, restarts: [] };
      ready = false;
      options.log('Engine started');
      launch();
    },
    async check(): Promise<void> {
      if (checking || !ready) return;
      checking = true;
      try {
        const now = options.now();
        const decision = watchdogDecision(state, now, options.day(now), options.inSession(now));
        if (decision === 'wait') return;
        if (decision === 'halt') {
          state.halted = true;
          options.halt();
          options.log('Restart limit reached; HALT set');
          return;
        }
        options.alert();
        const current = ++generation;
        const oldChild = child;
        if (oldChild) {
          terminating = oldChild.stop();
          try {
            await terminating;
          } catch (error) {
            state.halted = true;
            options.halt();
            throw error;
          } finally {
            terminating = null;
          }
          if (child === oldChild) child = null;
        }
        if (state.stopped || current !== generation || state.startedDay !== options.day(options.now())) return;
        state = recordRestart(state, options.now());
        if (!state.halted) scheduleDeadline();
        if (state.halted) options.halt();
        options.log(state.halted ? 'Third restart; HALT set' : 'Restarting engine');
        launch();
      } finally {
        checking = false;
      }
    },
    disarm(): void {
      if (deadline) clearTimeout(deadline);
      state.stopped = true;
      ++generation;
    },
    async stop(): Promise<void> {
      if (deadline) clearTimeout(deadline);
      state.stopped = true;
      ++generation;
      if (terminating) await terminating;
      const oldChild = child;
      child = null;
      if (oldChild?.shutdown) await oldChild.shutdown();
      else await oldChild?.stop();
      options.log('Engine stopped');
    },
  };
  checkNow = controller.check;
  return controller;
}
