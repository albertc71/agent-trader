import fs from 'node:fs';
import path from 'node:path';

// npm also loads this preload. Only the foreground CLI owns the shutdown handler.
if (process.argv[1] === path.resolve('scripts/start.ts')) {
  const timer = setInterval(() => {
    if (fs.existsSync(process.env.PLATFORM_STOP) && process.listenerCount('SIGINT')) {
      clearInterval(timer);
      process.emit('SIGINT');
    }
  }, 100);
  timer.unref();
}
