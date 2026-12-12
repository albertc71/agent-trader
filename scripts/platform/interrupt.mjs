import fs from 'node:fs';
import path from 'node:path';

// npm and the forked engine also load this preload. Signal only the watchdog launcher
// so the engine receives one shutdown over IPC and records the launcher as its source.
if (process.argv[1] === path.resolve('scripts/start.ts')) {
  const timer = setInterval(() => {
    if (fs.existsSync(process.env.PLATFORM_STOP) && process.listenerCount('SIGINT')) {
      clearInterval(timer);
      process.emit('SIGINT');
    }
  }, 100);
  timer.unref();
}
