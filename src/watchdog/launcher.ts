// npm start's side of the engine watchdog: runs the engine as a child process, passes its heartbeats
// to the supervisor, and starts it again with the same arguments when the supervisor says so.
import { fork, type ChildProcess } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { createWatchdog, type EngineHandle } from './supervisor.ts';
import { engineMessage } from './messages.ts';
import { inEngineSession, londonDay, notifyRestart, restartNotice, watchdogFiles } from './local.ts';

// How long a killed engine may take to be reaped before the watchdog gives up on it.
const KILL_WAIT_MS = 10_000;
// npm passes its own copy of each Ctrl+C on to npm start's process within a millisecond of the
// terminal's, so a second signal this soon after the first is the same press.
export const SAME_PRESS_MS = 250;

export interface LauncherOptions {
  program: string;
  args: string[];
  cwd?: string;
  // The engine's output goes to the launcher's, so its dashboard address and off code show as before.
  output?: 'inherit' | 'ignore';
  monotonic?: () => number;
  // Each watchdog line, beside its copy in the engine's data folder.
  echo?: (line: string) => void;
  notify?: (notice: { title: string; body: string }, onError: (message: string) => void) => void;
  // The engine has exited and no restart will follow; code is its exit code, null for a signal.
  onGone(code: number | null): void;
}

export interface LaunchedEngine extends EngineHandle {
  child: ChildProcess;
  exited: Promise<number | null>;
}

export function createLauncher(options: LauncherOptions) {
  const args = [...options.args];
  const monotonic = options.monotonic ?? (() => performance.now());
  let firstSignal: number | null = null;
  let files: ReturnType<typeof watchdogFiles> | null = null;
  let label = 'Demo';
  // A line the data folder cannot take still reaches the console, and the restart goes ahead.
  const log = (line: string) => {
    options.echo?.(line);
    try {
      files?.log(line);
    } catch (error) {
      options.echo?.(`${files?.logPath} cannot be written: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  // The first engine's port is kept for every restart, so a start on port 0 or a PORT setting keeps the
  // dashboard where it first opened. Options end at a `--`, so the port goes before one.
  function pinPort(port: number): void {
    let end = args.indexOf('--');
    if (end < 0) end = args.length;
    for (let index = end - 1; index >= 0; index--) {
      const taken = args[index] === '--port' ? Math.min(2, end - index) : args[index].startsWith('--port=') ? 1 : 0;
      args.splice(index, taken);
      end -= taken;
    }
    args.splice(end, 0, '--port', String(port));
  }

  const watchdog = createWatchdog<LaunchedEngine>({
    launch() {
      // Not detached: on Windows the engine is then in the launcher's job, which Windows ends with the
      // launcher, so an engine whose launcher is ended abruptly, even a frozen one, ends with it.
      const child = fork(options.program, args, { cwd: options.cwd, stdio: options.output === 'ignore' ? ['ignore', 'ignore', 'ignore', 'ipc'] : ['inherit', 'inherit', 'inherit', 'ipc'] });
      const exited = new Promise<number | null>(resolve => {
        child.once('exit', code => resolve(code));
        // A fork that cannot start at all exits with no code.
        child.once('error', () => { if (child.exitCode === null && child.signalCode === null && child.pid === undefined) resolve(null); });
      });
      const engine: LaunchedEngine = {
        child,
        exited,
        async kill() {
          child.kill('SIGKILL');
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([exited, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`process ${child.pid} did not exit`)), KILL_WAIT_MS); })]);
          } finally {
            clearTimeout(timer);
          }
        },
      };
      child.on('message', value => {
        const message = engineMessage(value);
        if (!message) return;
        if (message.type === 'ready') {
          if (!files) {
            files = watchdogFiles(message.dataDir);
            label = message.label;
          }
          if (message.port !== undefined) pinPort(message.port);
          watchdog.ready(engine, message.at);
        } else if (message.type === 'beat') watchdog.beat(engine, message.at);
        else watchdog.stopping(engine);
      });
      void exited.then(code => watchdog.exit(engine, code));
      return engine;
    },
    monotonic,
    londonDay,
    inSession: inEngineSession,
    alert(restart, halted) {
      (options.notify ?? notifyRestart)(restartNotice(label, restart, halted), log);
    },
    log,
    halt(reason) {
      files?.halt(reason);
    },
    keptRestarts: () => files?.keptRestarts() ?? [],
    keepRestarts(ago) {
      files?.keepRestarts(ago);
    },
    gone(code) {
      options.onGone(code);
    },
  });

  return {
    watchdog,
    args: () => [...args],
    logPath: () => files?.logPath ?? null,
    start: () => watchdog.start(),
    check: () => watchdog.check(),
    stop,
    forceStop,
    // Ctrl+C or SIGTERM sent to npm start: the first is a person's stop, and a second press forces it.
    signal(): void {
      const now = monotonic();
      if (firstSignal === null) {
        firstSignal = now;
        stop();
      } else if (now - firstSignal >= SAME_PRESS_MS) forceStop();
    },
  };

  // A person's stop: the engine is asked to stop in its own time, as Ctrl+C asks it.
  function stop(): void {
    const engine = watchdog.stop();
    if (engine?.child.connected) engine.child.send('shutdown');
  }

  // A second stop: the engine is ended at once.
  function forceStop(): void {
    watchdog.stop()?.child.kill('SIGKILL');
  }
}
