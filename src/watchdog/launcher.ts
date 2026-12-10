import { fork, type ChildProcess } from 'node:child_process';
import { createWatchdog, type WatchdogOptions } from './supervisor.ts';

export type LauncherOptions = Omit<WatchdogOptions, 'start'> & {
  program: string;
  args: string[];
  cwd: string;
  inheritOutput?: boolean;
  onMessage?(message: unknown): void;
  onExit?(): void;
};

export function createLauncher(options: LauncherOptions) {
  const watchdog = createWatchdog({
    ...options,
    start(onHeartbeat, onExit, onReady) {
      const child: ChildProcess = fork(options.program, options.args, { cwd: options.cwd, stdio: options.inheritOutput ? ['inherit', 'inherit', 'inherit', 'ipc'] : ['ignore', 'ignore', 'ignore', 'ipc'] });
      let exited = false;
      const exit = new Promise<void>((resolve) => {
        child.once('exit', () => { exited = true; onExit(); options.onExit?.(); resolve(); });
        child.once('error', () => { exited = true; onExit(); options.onExit?.(); resolve(); });
      });
      child.on('message', (message: unknown) => {
        if ((message as { type?: unknown } | null)?.type === 'heartbeat') onHeartbeat();
        if ((message as { type?: unknown } | null)?.type === 'ready') onReady();
        options.onMessage?.(message);
      });
      return {
        async stop() {
          if (!exited && !child.kill()) throw new Error('Could not stop the unresponsive engine');
          await exit;
        },
        async shutdown() {
          if (!exited && child.connected) child.send('shutdown');
          await exit;
        },
      };
    },
  });
  return watchdog;
}
