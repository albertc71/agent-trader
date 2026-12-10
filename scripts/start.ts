import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ENVIRONMENT_DEFAULTS, parseEnvironment } from '../src/environment.ts';
import { assertFixturesDataDir } from '../src/loop/runtime.ts';
import { inRegularHours } from '../src/market/sessions.ts';
import { localTime } from '../src/market/indicators.ts';
import { createLauncher } from '../src/watchdog/launcher.ts';
import { notifyWindows, watchdogFiles } from '../src/watchdog/local.ts';

const args = process.argv.slice(2);
const { values } = parseArgs({ args, strict: false, options: { env: { type: 'string' }, data: { type: 'string' }, fixtures: { type: 'string' } } });
const environment = parseEnvironment(values.env as string | undefined);
const defaultData = ENVIRONMENT_DEFAULTS[environment].dataDir;
const data = resolve(typeof values.data === 'string' ? values.data : defaultData);
assertFixturesDataDir(data, resolve(defaultData), typeof values.fixtures === 'string' ? values.fixtures : undefined);
const files = watchdogFiles(data);
let ready = false;
let stopping = false;
const launcher = createLauncher({
  program: fileURLToPath(new URL('./start-engine.ts', import.meta.url)), args, cwd: process.cwd(), inheritOutput: true,
  now: Date.now,
  day: now => localTime(new Date(now).toISOString(), 'Europe/London').date,
  inSession: now => { const at = new Date(now).toISOString(); return inRegularHours('UK', at) || inRegularHours('US', at); },
  log: files.log, halt: files.halt, alert: () => notifyWindows(environment, files.log),
  onMessage: value => {
    const message = value as { type?: unknown; port?: unknown } | null;
    if (message?.type !== 'ready' || typeof message.port !== 'number') return;
    ready = true;
    for (let index = args.length - 1; index >= 0; index--) {
      if (args[index] === '--port') args.splice(index, 2);
      else if (args[index].startsWith('--port=')) args.splice(index, 1);
    }
    args.push('--port', String(message.port));
  },
  onExit: () => { if (!ready && !stopping) { process.exitCode = 1; void shutdown(); } },
});
launcher.start();
const timer = setInterval(() => { void launcher.check().catch(error => files.log(`Watchdog check failed: ${String(error)}`)); }, 30_000);
async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  await launcher.stop();
}
process.on('SIGINT', () => { void shutdown(); });
process.on('SIGTERM', () => { void shutdown(); });
