// Starts agent-trader as one foreground service on 127.0.0.1, with the arguments scripts/start-engine.ts
// takes, and watches it: during the engine's sessions, when its heartbeat is missing for two minutes,
// it shows a notification and starts the engine again on the same account, data folder and port, and
// on the third restart within an hour it switches HALT on first and restarts it no more. It restarts
// only an engine started on the current London day, and never one stopped on purpose. Nothing starts
// at sign-in or runs in the background.
import { fileURLToPath } from 'node:url';
import { createLauncher } from '../src/watchdog/launcher.ts';
import { CHECK_EVERY_MS } from '../src/watchdog/supervisor.ts';

const launcher = createLauncher({
  program: fileURLToPath(new URL('./start-engine.ts', import.meta.url)),
  args: process.argv.slice(2),
  echo: line => console.log(`watchdog: ${line}`),
  onGone(code) {
    clearInterval(checks);
    process.exitCode = code ?? 1;
  },
});
const checks = setInterval(() => {
  launcher.check().catch((error: unknown) => console.error(`watchdog: the check failed: ${error instanceof Error ? error.message : String(error)}`));
}, CHECK_EVERY_MS);
launcher.start();

// Ctrl+C reaches the engine too; the engine's own second Ctrl+C forces its exit, and so does a second
// stop sent to this process alone.
let stops = 0;
const stop = () => {
  if (stops++ === 0) launcher.stop();
  else launcher.forceStop();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
