import { createWatchdog, type WatchdogOptions } from '../../src/watchdog/supervisor.ts';

export type Answer = { ok: true; value: unknown } | { ok: false; message: string };

export interface EngineProcess {
  postMessage(message: { id: number; name: string; input: unknown }): void;
  kill(): boolean | void;
  on(event: 'message', listener: (answer: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
}

export function createRequests(options: { fork: () => EngineProcess; quit: () => void; watchdog: Omit<WatchdogOptions, 'start'> }) {
  let worker: EngineProcess | null = null;
  let quitting = false;
  let started = false;
  let nextId = 1;
  const pending = new Map<number, (answer: Answer) => void>();

  function settle(id: number, answer: Answer): void {
    pending.get(id)?.(answer);
    pending.delete(id);
    if (quitting && !pending.size) options.quit();
  }

  const watchdog = createWatchdog({
    ...options.watchdog,
    start(onHeartbeat, onExit, onReady) {
      const child = options.fork();
      worker = child;
      let exited = false;
      const exit = new Promise<void>(resolve => {
        child.on('exit', code => {
          exited = true;
          if (worker === child) worker = null;
          onExit();
          for (const id of [...pending.keys()]) settle(id, { ok: false, message: `The agent-trader engine stopped (exit code ${code}).` });
          resolve();
        });
      });
      child.on('message', value => {
        const message = value as ({ type?: unknown; id?: unknown } & Partial<Answer>) | null;
        if (message?.type === 'ready') onReady();
        else if (message?.type === 'heartbeat') onHeartbeat();
        else if (typeof message?.id === 'number') settle(message.id, message as Answer);
      });
      return { async stop() { if (!exited && child.kill() === false) throw new Error('Could not stop the unresponsive engine'); await exit; } };
    },
  });
  const timer = setInterval(() => { void watchdog.check().catch(error => options.watchdog.log(`Watchdog check failed: ${String(error)}`)); }, 30_000);
  timer.unref();

  return {
    checkWatchdog(): Promise<void> { return watchdog.check(); },
    request(name: unknown, input: unknown): Promise<Answer> {
      if (typeof name !== 'string') return Promise.resolve({ ok: false, message: 'Unknown agent-trader request' });
      if (quitting) return Promise.resolve({ ok: false, message: 'agent-trader is closing.' });
      if (!started) { started = true; watchdog.start(); }
      if (!worker) return Promise.resolve({ ok: false, message: 'The agent-trader engine is stopped.' });
      const id = nextId++;
      const answer = new Promise<Answer>(resolve => pending.set(id, resolve));
      worker.postMessage({ id, name, input });
      return answer;
    },
    beginQuit(): boolean {
      if (!quitting) {
        quitting = true;
        clearInterval(timer);
        watchdog.disarm();
        if (worker) {
          const id = nextId++;
          pending.set(id, () => undefined);
          worker.postMessage({ id, name: 'trader.stop', input: {} });
        }
      }
      return pending.size > 0;
    },
    stop(): void { void watchdog.stop().catch(error => options.watchdog.log(`Watchdog stop failed: ${String(error)}`)); },
  };
}
