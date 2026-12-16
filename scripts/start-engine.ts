// The engine npm start runs, as one foreground process on 127.0.0.1: scheduler, eToro and news
// pollers, Jev lane, planner, strategy rules, sizer, risk engine, broker adapter, SQLite journal,
// minute reconciliation, and the local dashboard. scripts/start.ts starts it and restarts it when its
// heartbeat goes missing; it also runs on its own, with the same arguments, and then nothing watches it.
// --env picks the account for the whole run: demo, the default, or real, which keeps its own data
// folder (data-real), port (3001), risk config (config/risk-real.json) and eToro keys unless
// --broker saxo selects Saxo Live (data-saxo-live, port 3005, config/risk-saxo-live.json, requiring
// --fixtures). A Real engine reads the account and costs, but places, cancels, closes and edits no
// order unless it is started with --arm-real-orders.
// --real-lock-port moves a recorded Real run's computer-wide lock off its fixed port, so test runs
// that start this script side by side do not refuse each other; a live Real or Demo start refuses it.
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createDashboardServer } from '../src/loop/dashboard.ts';
import { assertFixturesDataDir, createRuntime, EngineLockedError, launchLockPort, REAL_LOCK_PORT, SAXO_LIVE_LOCK_PORT } from '../src/loop/runtime.ts';
import { DEFAULT_LLM_CONFIG_PATH } from '../src/llm/config.ts';
import { DEFAULT_PLANNER_CONFIG_PATH } from '../src/planner/config.ts';
import { DEFAULT_CONFIG_PATH } from '../src/risk/config.ts';
import { DEFAULT_REAL_CONFIG_PATH, DEFAULT_SAXO_LIVE_CONFIG_PATH } from '../src/real/config.ts';
import { ENVIRONMENT_DEFAULTS, EnvironmentMismatchError, parseEnvironment } from '../src/environment.ts';
import { SAXO_ACCOUNT_MODES, SAXO_LIVE_DEFAULTS, type SaxoAccountMode } from '../src/broker/adapters/saxo/venue.ts';
import { DEFAULT_REAL_SCHEDULE_CONFIG_PATH, DEFAULT_SAXO_LIVE_SCHEDULE_CONFIG_PATH, DEFAULT_SCHEDULE_CONFIG_PATH } from '../src/schedule/config.ts';
import { beatEvery, type EngineMessage } from '../src/watchdog/messages.ts';

const tell = (message: EngineMessage) => { if (process.connected) process.send!(message); };

// The launcher's stop, or its channel closing because the launcher is gone, can come while the engine
// is still starting; it is kept and acted on once there is an engine to stop.
let stopAsked: string | null = null;
let stopNow: ((reason: string) => void) | null = null;
const askStop = (reason: string) => {
  stopAsked ??= reason;
  stopNow?.(reason);
};
process.on('message', message => { if (message === 'shutdown') askStop('launcher'); });
process.on('disconnect', () => askStop('launcher gone'));

const { values } = parseArgs({
  options: {
    env: { type: 'string' },
    broker: { type: 'string', default: 'etoro' },
    'account-mode': { type: 'string' },
    'account-key': { type: 'string' },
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

const brokerKind = values.broker;
if (brokerKind !== 'etoro' && brokerKind !== 'saxo') {
  throw new Error('--broker must be etoro or saxo');
}
const accountMode = (values['account-mode'] ?? SAXO_LIVE_DEFAULTS.accountMode) as SaxoAccountMode;
if (values['account-mode'] !== undefined && !(SAXO_ACCOUNT_MODES as readonly string[]).includes(values['account-mode'])) {
  throw new Error(`--account-mode must be ${SAXO_ACCOUNT_MODES.join(' or ')}`);
}
const environment = parseEnvironment(values.env);
if (brokerKind === 'saxo' && environment !== 'real') {
  throw new Error('--broker saxo requires --env real');
}
if (brokerKind === 'saxo' && !values.fixtures) {
  throw new Error('Saxo UK Live is built and verified against local stand-ins or recorded fixtures only; run `npm run saxo:live -- --stand-in` or pass `--fixtures <file>`');
}
const defaults = brokerKind === 'saxo'
  ? { ...ENVIRONMENT_DEFAULTS.real, dataDir: SAXO_LIVE_DEFAULTS.dataDir, port: SAXO_LIVE_DEFAULTS.port, label: 'Saxo Live' }
  : ENVIRONMENT_DEFAULTS[environment];

// PORT moves only the Demo engine, as it always has, so a Real engine never takes the Demo port by
// an environment variable left set.
const port = Number(values.port ?? (environment === 'demo' && brokerKind === 'etoro' ? process.env.PORT : undefined) ?? defaults.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error('--port must be an integer from 0 to 65535');
}

if (values['arm-real-orders'] && environment !== 'real') throw new Error('--arm-real-orders needs --env real');

const dataDir = values.data ?? defaults.dataDir;
assertFixturesDataDir(dataDir, defaults.dataDir, values.fixtures);
const machineLockPort = launchLockPort(values['real-lock-port'], environment, values.fixtures, brokerKind === 'saxo' ? SAXO_LIVE_LOCK_PORT : REAL_LOCK_PORT);

// Takes the data folder's engine.lock first, and for Real the computer's one Real lock: a second
// engine on the same folder, such as the desktop app's, or a second live Real engine anywhere, is
// refused here, naming the process that holds the folder or, for the Real lock, its loopback port. A
// recorded Real run given --real-lock-port takes its Real lock on that port instead.
const runtime = await createRuntime({
  environment,
  broker: brokerKind,
  ...(brokerKind === 'saxo' ? { saxo: { accountMode, accountKey: values['account-key'] } } : {}),
  dataDir,
  riskConfigPath: values['risk-config'] ?? (brokerKind === 'saxo' ? DEFAULT_SAXO_LIVE_CONFIG_PATH : environment === 'real' ? DEFAULT_REAL_CONFIG_PATH : DEFAULT_CONFIG_PATH),
  plannerConfigPath: values['planner-config'],
  llmConfigPath: DEFAULT_LLM_CONFIG_PATH,
  scheduleConfigPath: values['schedule-config'] ?? (brokerKind === 'saxo' ? DEFAULT_SAXO_LIVE_SCHEDULE_CONFIG_PATH : environment === 'real' ? DEFAULT_REAL_SCHEDULE_CONFIG_PATH : DEFAULT_SCHEDULE_CONFIG_PATH),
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

const dashboard = createDashboardServer(service, { environment, broker: brokerKind });
const address = await dashboard.listen(port);
console.log(`agent-trader ${defaults.label} dashboard listening on ${address.url}`);
console.log(`Kill switch off code for this run: ${dashboard.offCode}`);
if (environment === 'real') console.log(values['arm-real-orders'] ? 'Real order writes are ARMED for this run' : 'Real order writes are held: this run reads the account and places no order');

// One stop, however many ask for it: Ctrl+C reaches this process and the launcher, which then asks too.
let stopped: Promise<void> | null = null;
function shutdown(reason: string): Promise<void> {
  stopped ??= (async () => {
    console.log(`Stopping agent-trader (${reason})...`);
    await service.stop();
    await dashboard.close();
    await runtime.close();
  })().finally(() => process.exit(0));
  return stopped;
}

// A second Ctrl+C or SIGTERM forces the exit; the launcher's stop never does, however often it comes.
let signals = 0;
function onSignal(signal: string) {
  if (signals++ > 0) {
    console.log(`Force exiting (${signal})...`);
    process.exit(1);
  }
  tell({ type: 'stopping' });
  void shutdown(signal);
}
process.on('SIGINT', () => onSignal('SIGINT'));
process.on('SIGTERM', () => onSignal('SIGTERM'));
stopNow = reason => { void shutdown(reason); };
if (stopAsked !== null) stopNow(stopAsked);
else {
  tell({ type: 'ready', at: runtime.now(), dataDir: resolve(dataDir), label: defaults.label, port: address.port });
  beatEvery(tell, runtime.now);
  await service.start();
}
