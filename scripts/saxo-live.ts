// Runs the isolated Saxo UK Live engine against local stand-ins (--stand-in) with its own data
// folder (data-saxo-live), dashboard port (3005), machine lock port (47305), store owner stamp
// (saxo-live), and config/risk-saxo-live.json caps. Sends no order unless --arm-real-orders is given,
// and never contacts a live Saxo server.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createSaxoOAuthStandIn } from '../src/broker/adapters/saxo/oauth-stand-in.ts';
import { createSaxoStandIn } from '../src/broker/adapters/saxo/stand-in.ts';
import { SAXO_ACCOUNT_MODES, SAXO_LIVE_DEFAULTS, type SaxoAccountMode } from '../src/broker/adapters/saxo/venue.ts';
import { createDashboardServer } from '../src/loop/dashboard.ts';
import { createRuntime, EngineLockedError, SAXO_LIVE_LOCK_PORT } from '../src/loop/runtime.ts';
import { DEFAULT_LLM_CONFIG_PATH } from '../src/llm/config.ts';
import { DEFAULT_PLANNER_CONFIG_PATH } from '../src/planner/config.ts';
import { DEFAULT_SAXO_LIVE_CONFIG_PATH } from '../src/real/config.ts';
import { DEFAULT_SAXO_LIVE_SCHEDULE_CONFIG_PATH } from '../src/schedule/config.ts';
import { EnvironmentMismatchError } from '../src/environment.ts';
import { Entry } from '../src/keyring.ts';
import { storeSaxoAppKey } from '../src/secrets.ts';

const { values } = parseArgs({
  options: {
    'stand-in': { type: 'boolean', default: false },
    script: { type: 'string' },
    'account-mode': { type: 'string', default: SAXO_LIVE_DEFAULTS.accountMode },
    'account-key': { type: 'string', default: 'saxo-live-acct-1' },
    'client-key': { type: 'string', default: 'saxo-live-client-1' },
    data: { type: 'string' },
    port: { type: 'string' },
    'lock-port': { type: 'string' },
    'risk-config': { type: 'string' },
    'planner-config': { type: 'string' },
    'schedule-config': { type: 'string' },
    'arm-real-orders': { type: 'boolean', default: false },
    once: { type: 'boolean', default: false },
  },
  strict: true,
});

if (!values['stand-in']) {
  console.error('Saxo UK Live is built and verified against local stand-ins only; pass --stand-in to run offline.');
  process.exit(1);
}

const accountMode = values['account-mode'] as SaxoAccountMode;
if (!(SAXO_ACCOUNT_MODES as readonly string[]).includes(accountMode)) {
  throw new Error(`--account-mode must be ${SAXO_ACCOUNT_MODES.join(' or ')}`);
}
const port = Number(values.port ?? SAXO_LIVE_DEFAULTS.port);
const lockPort = Number(values['lock-port'] ?? SAXO_LIVE_LOCK_PORT);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port must be an integer from 0 to 65535');
if (!Number.isInteger(lockPort) || lockPort < 1 || lockPort > 65535) throw new Error('--lock-port must be an integer from 1 to 65535');

const dataDir = values.data ?? SAXO_LIVE_DEFAULTS.dataDir;
const accountKey = values['account-key']!;
const clientKey = values['client-key']!;
const script = values.script
  ? JSON.parse(readFileSync(values.script, 'utf8')) as Parameters<typeof createSaxoStandIn>[0]
  : {};

const standIn = createSaxoStandIn({
  accountKey,
  clientKey,
  accountSubType: accountMode === 'isa' ? 'UKISA' : 'Normal',
  currency: accountMode === 'isa' ? 'GBP' : 'USD',
  cashBalance: 1_000,
  ...script,
});
const oauth = createSaxoOAuthStandIn({ appKey: 'standin-saxo-live-app-key', tokenPrefix: 'live' });
const standInOrigin = await standIn.start();
const oauthOrigin = await oauth.start();

// Stand-in runs keep ephemeral OAuth keys in memory so the real OS keyring is untouched.
const memoryStore = new Map<string, string>();
const MemoryEntry = class {
  readonly account: string;
  constructor(_service: string, account: string) { this.account = account; }
  getPassword() { return memoryStore.get(this.account) ?? null; }
  setPassword(password: string) { memoryStore.set(this.account, password); }
  deletePassword() { return memoryStore.delete(this.account); }
} as unknown as typeof Entry;

const tmpGuardDir = mkdtempSync(join(tmpdir(), 'saxo-live-standin-'));
storeSaxoAppKey(MemoryEntry, 'live', 'standin-saxo-live-app-key');
// Ensure SIM and LIVE separation check sees distinct SIM/LIVE entries in memory.
storeSaxoAppKey(MemoryEntry, 'sim', 'standin-saxo-sim-app-key');

const { createFileSessionGuard } = await import('../src/broker/adapters/saxo/session-guard.ts');
const sessionGuard = createFileSessionGuard('live', tmpGuardDir);

let authorizeUrlSeen: string | null = null;
const runtime = await createRuntime({
  environment: 'real',
  broker: 'saxo',
  dataDir,
  riskConfigPath: values['risk-config'] ?? DEFAULT_SAXO_LIVE_CONFIG_PATH,
  plannerConfigPath: values['planner-config'] ?? DEFAULT_PLANNER_CONFIG_PATH,
  llmConfigPath: DEFAULT_LLM_CONFIG_PATH,
  scheduleConfigPath: values['schedule-config'] ?? DEFAULT_SAXO_LIVE_SCHEDULE_CONFIG_PATH,
  armRealOrders: values['arm-real-orders'],
  machineLockPort: lockPort,
  saxo: {
    accountMode,
    accountKey,
    clientKey,
    entry: MemoryEntry,
    standInOrigin,
    oauthOrigin,
    sessionGuard,
    present: url => {
      authorizeUrlSeen = url;
      // Complete the local loopback OAuth PKCE redirect against the stand-in automatically.
      void fetch(url).catch(() => undefined);
    },
  },
}).catch(async (error: unknown) => {
  await oauth.close();
  await standIn.close();
  rmSync(tmpGuardDir, { recursive: true, force: true });
  if (!(error instanceof EngineLockedError) && !(error instanceof EnvironmentMismatchError)) throw error;
  console.error(error.message);
  process.exit(1);
});

const { service, saxoSession } = runtime;
const dashboard = createDashboardServer(service, { environment: 'real', broker: 'saxo' });
const address = await dashboard.listen(port);
console.log(`agent-trader Saxo Live (${accountMode}) dashboard listening on ${address.url}`);
console.log(`Kill switch off code for this run: ${dashboard.offCode}`);
console.log(values['arm-real-orders'] ? 'Saxo Live order writes are ARMED for this run' : 'Saxo Live order writes are held: reads account only');

async function cleanup() {
  await dashboard.close();
  await runtime.close();
  await oauth.close();
  await standIn.close();
  rmSync(tmpGuardDir, { recursive: true, force: true });
}

async function ensureSessionReady() {
  if (!saxoSession) return;
  await saxoSession.signIn();
  const confirmed = await saxoSession.confirm();
  if (!confirmed.ok) {
    throw new Error(`Saxo Live session confirmation failed: ${confirmed.reason}`);
  }
}

if (values.once) {
  await ensureSessionReady();
  await service.tick();
  const state = service.getState();
  console.log(JSON.stringify({
    venue: 'saxo',
    accountMode,
    ordersArmed: state.real?.ordersArmed ?? false,
    limits: state.real?.limits ?? null,
    aiPausedFor: state.aiPausedFor,
    sessionStatus: saxoSession?.status() ?? null,
    authorizeUrlSeen,
    lastError: state.status.lastError,
  }));
  await cleanup();
  process.exit(0);
}

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) process.exit(1);
  stopping = true;
  console.log(`Stopping Saxo Live engine (${signal})...`);
  await cleanup();
  process.exit(0);
}
process.on('SIGINT', () => { void shutdown('SIGINT'); });
process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
await ensureSessionReady();
await service.start();
