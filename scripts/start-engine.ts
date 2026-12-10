// Starts agent-trader as one foreground service on 127.0.0.1: scheduler, eToro and news pollers,
// Jev lane, planner, strategy rules, sizer, risk engine, broker adapter, SQLite journal, minute
// reconciliation, and the local dashboard. Nothing starts at sign-in or runs in the background.
// --env picks the account for the whole run: demo, the default, or real, which keeps its own data
// folder (data-real), port (3001), risk config (config/risk-real.json) and eToro keys. A Real engine
// reads the account and asks eToro's costs, but places, cancels, closes and edits no order unless it
// is started with --arm-real-orders, which the pilot gives only after eToro has said yes.
// --real-lock-port moves a recorded Real run's computer-wide lock off its fixed port, so test runs
// that start this script side by side do not refuse each other; a live Real or Demo start refuses it.
import { parseArgs } from 'node:util';
import { createDashboardServer } from '../src/loop/dashboard.ts';
import { assertFixturesDataDir, createRuntime, EngineLockedError, launchLockPort } from '../src/loop/runtime.ts';
import { DEFAULT_LLM_CONFIG_PATH } from '../src/llm/config.ts';
import { DEFAULT_PLANNER_CONFIG_PATH } from '../src/planner/config.ts';
import { DEFAULT_CONFIG_PATH } from '../src/risk/config.ts';
import { DEFAULT_REAL_CONFIG_PATH } from '../src/real/config.ts';
import { ENVIRONMENT_DEFAULTS, EnvironmentMismatchError, parseEnvironment } from '../src/environment.ts';
import { DEFAULT_REAL_SCHEDULE_CONFIG_PATH, DEFAULT_SCHEDULE_CONFIG_PATH } from '../src/schedule/config.ts';
import { inRegularHours } from '../src/market/sessions.ts';

let parentGone = false;
let disconnectShutdown: (() => void) | null = null;
process.on('disconnect', () => {
  parentGone = true;
  disconnectShutdown?.();
});

const { values } = parseArgs({
  options: {
    env: { type: 'string' },
    data: { type: 'string' },
    port: { type: 'string' },
    'risk-config': { type: 'string' },
    'planner-config': { type: 'string', default: DEFAULT_PLANNER_CONFIG_PATH },
    'schedule-config': { type: 'string' },
    'max-order-cents': { type: 'string' },
    fixtures: { type: 'string' },
    'arm-real-orders': { type: 'boolean', default: false },
    'real-lock-port': { type: 'string' },
  },
});

const environment = parseEnvironment(values.env);
const defaults = ENVIRONMENT_DEFAULTS[environment];

// PORT moves only the Demo engine, as it always has, so a Real engine never takes the Demo port by
// an environment variable left set.
const port = Number(values.port ?? (environment === 'demo' ? process.env.PORT : undefined) ?? defaults.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error('--port must be an integer from 0 to 65535');
}

if (values['arm-real-orders'] && environment !== 'real') throw new Error('--arm-real-orders needs --env real');

const dataDir = values.data ?? defaults.dataDir;
assertFixturesDataDir(dataDir, defaults.dataDir, values.fixtures);
const machineLockPort = launchLockPort(values['real-lock-port'], environment, values.fixtures);

// Takes the data folder's engine.lock first, and for Real the computer's one Real lock: a second
// engine on the same folder, such as the desktop app's, or a second live Real engine anywhere, is
// refused here, naming the process that holds the folder or, for the Real lock, its loopback port. A
// recorded Real run given --real-lock-port takes its Real lock on that port instead.
const runtime = await createRuntime({
  environment,
  dataDir,
  riskConfigPath: values['risk-config'] ?? (environment === 'real' ? DEFAULT_REAL_CONFIG_PATH : DEFAULT_CONFIG_PATH),
  plannerConfigPath: values['planner-config'],
  llmConfigPath: DEFAULT_LLM_CONFIG_PATH,
  scheduleConfigPath: values['schedule-config'] ?? (environment === 'real' ? DEFAULT_REAL_SCHEDULE_CONFIG_PATH : DEFAULT_SCHEDULE_CONFIG_PATH),
  maxOrderCents: values['max-order-cents'] !== undefined ? Number(values['max-order-cents']) : null,
  fixturesPath: values.fixtures,
  armRealOrders: values['arm-real-orders'],
  machineLockPort,
}).catch((error: unknown) => {
  if (!(error instanceof EngineLockedError) && !(error instanceof EnvironmentMismatchError)) throw error;
  console.error(error.message);
  process.exit(1);
});
const { service } = runtime;

const dashboard = createDashboardServer(service, { environment });
const address = await dashboard.listen(port);
console.log(`agent-trader ${defaults.label} dashboard listening on ${address.url}`);
console.log(`Kill switch off code for this run: ${dashboard.offCode}`);
if (environment === 'real') console.log(values['arm-real-orders'] ? 'Real order writes are ARMED for this run' : 'Real order writes are held: this run reads the account and places no order');

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) {
    console.log(`Force exiting (${signal})...`);
    process.exit(1);
  }
  stopping = true;
  console.log(`Stopping agent-trader (${signal})...`);
  await service.stop();
  await dashboard.close();
  await runtime.close();
}

disconnectShutdown = () => { void shutdown('launcher disconnected').finally(() => process.exit(0)); };
if (parentGone) {
  await shutdown('launcher disconnected');
  process.exit(0);
}
process.on('SIGINT', () => { shutdown('SIGINT').finally(() => process.exit(0)); });
process.on('SIGTERM', () => { shutdown('SIGTERM').finally(() => process.exit(0)); });
process.on('message', message => {
  if (message === 'shutdown') void shutdown('launcher').finally(() => process.exit(0));
});

let lastReportedTick: string | null = null;
const heartbeat = setInterval(() => {
  const now = new Date().toISOString();
  const tick = service.getState().status.lastTickAt;
  const inSession = inRegularHours('UK', now) || inRegularHours('US', now);
  if (!inSession || (tick !== null && tick !== lastReportedTick)) {
    lastReportedTick = tick;
    process.send?.({ type: 'heartbeat' });
  }
}, 30_000);
heartbeat.unref();
process.send?.({ type: 'ready', port: address.port });
await service.start();
