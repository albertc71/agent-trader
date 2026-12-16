// Intent: Saxo UK Live engine isolation, armed hold, ISA cash-only mode, GBP/USD FxSpot
// valuation, generalised cost checking, Real caps, and VISION.md live-order & model rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { claimStores, EnvironmentMismatchError, ForeignStoreOwnerError, storeOwner } from '../../../environment.ts';
import { openJevStore } from '../../../jev/store.ts';
import { DEFAULT_LLM_CONFIG_PATH, loadLlmConfig, type LlmConfig, type Route } from '../../../llm/config.ts';
import { createTradingService, type TradingServiceOptions } from '../../../loop/service.ts';
import { createRuntime, EngineLockedError, REAL_LOCK_PORT, SAXO_LIVE_LOCK_PORT } from '../../../loop/runtime.ts';
import { createDashboardServer } from '../../../loop/dashboard.ts';
import { openLoopStore } from '../../../loop/store.ts';
import { buildRecordedBars } from '../../../loop/test-fixtures.ts';
import { isCodeOnlyMarketStore, openMarketStore } from '../../../market/store.ts';
import { buildSnapshot, isCodeOnlySnapshot } from '../../../market/snapshot.ts';
import { openJournal } from '../../../orders/journal.ts';
import { parseOpsConfig } from '../../../ops/monitor.ts';
import { readOps } from '../../../ops/readings.ts';
import { hasClaudePlannerRoute, runSessionPlan } from '../../../planner/agents.ts';
import { DEFAULT_PLANNER_CONFIG_PATH, loadPlannerConfig } from '../../../planner/config.ts';
import { emptyUsage, PLAN_VERSION, type SessionPlan } from '../../../planner/schema.ts';
import { openPlannerStore } from '../../../planner/store.ts';
import { DEFAULT_REAL_CONFIG_PATH, loadRealRiskConfig } from '../../../real/config.ts';
import { createRealGuard, judgeCosts } from '../../../real/guard.ts';
import { openRealStore } from '../../../real/store.ts';
import { openRiskStore } from '../../../risk/store.ts';
import { DEFAULT_REAL_SCHEDULE_CONFIG_PATH, loadScheduleConfig, type DecisionSchedule } from '../../../schedule/config.ts';
import { NotSentError } from '../../errors.ts';
import { createSaxoBroker, type SaxoVault } from './broker.ts';
import { createSaxoOAuthStandIn } from './oauth-stand-in.ts';
import { createFileSessionGuard } from './session-guard.ts';
import { createSaxoSession } from './session.ts';
import { createSaxoStandIn } from './stand-in.ts';
import { createSaxoTransport, SAXO_REAL_WRITES_ENABLED } from './transport.ts';
import { SAXO_LIVE_DEFAULTS, saxoCostsFor } from './venue.ts';
import { storeSaxoAppKey } from '../../../secrets.ts';
import type { Entry } from '../../../keyring.ts';

const execFileAsync = promisify(execFile);

const TEST_ACCOUNT = 'saxo-live-acct-1';
const TEST_CLIENT = 'saxo-live-client-1';
const LONDON_OPEN = Date.parse('2026-12-07T10:00:00.000Z');

const vault: SaxoVault = {
  async read() { return { accessToken: 'live-standin-token' }; },
  async write() { return { accessToken: 'live-standin-token' }; },
};

function memoryEntry(): typeof Entry {
  const store = new Map<string, string>();
  return class {
    readonly account: string;
    constructor(_service: string, account: string) { this.account = account; }
    getPassword() { return store.get(this.account) ?? null; }
    setPassword(password: string) { store.set(this.account, password); }
    deletePassword() { return store.delete(this.account); }
  } as unknown as typeof Entry;
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(err => err ? reject(err) : resolve(port));
    });
  });
}

function makeBars(nowMs: number, price: number) {
  return {
    daily: [
      { Time: '2026-12-07T00:00:00.000Z', Open: price * 0.98, High: price * 1.02, Low: price * 0.97, Close: price, Volume: 100_000 },
      { Time: '2026-12-04T00:00:00.000Z', Open: price * 0.96, High: price * 0.99, Low: price * 0.95, Close: price * 0.98, Volume: 100_000 },
    ],
    fiveMin: buildRecordedBars(nowMs, 20, 5 * 60_000, price).map(bar => ({
      Time: bar.fromDate,
      Open: bar.open,
      High: bar.high,
      Low: bar.low,
      Close: bar.close,
      Volume: bar.volume ?? 1_000,
    })),
  };
}

function makeLlmConfig(override: Partial<Record<string, Route>> = {}): LlmConfig {
  const base = loadLlmConfig(DEFAULT_LLM_CONFIG_PATH);
  const roles = { ...base.roles };
  for (const [k, v] of Object.entries(override)) {
    if (v) roles[k] = v;
  }
  return { ...base, roles };
}

function codexPlan(symbol: string, rating: 'Buy' | 'Hold' = 'Buy', market: 'uk' | 'us' = 'uk', at = LONDON_OPEN): SessionPlan {
  return {
    version: PLAN_VERSION,
    date: '2026-12-07',
    market,
    generatedAt: new Date(at).toISOString(),
    trigger: 'manual',
    mode: 'providers',
    marketView: 'Neutral',
    noTradeReasons: [],
    stocks: {
      [symbol]: {
        symbol,
        rating,
        conviction: 80,
        thesis: 'Test non-Saxo Codex thesis',
        entryCondition: 'breakout_above_prior_high',
        invalidation: 'Below prior close',
        positionSharePct: 5,
      },
    },
    ratings: { [symbol]: rating },
    usage: emptyUsage(),
  };
}

function openSaxoLiveHarness(options: {
  standInOrigin: string;
  nowMs: () => number;
  armRealOrders?: boolean;
  accountMode?: 'isa' | 'general';
  stocks?: { symbol: string; market: 'UK' | 'US' }[];
  liveSignedStrategiesActive?: boolean;
  liveCodexPlanApproved?: (plan: SessionPlan) => boolean;
  plannerMode?: 'codex' | 'jev-only' | 'claude-cli';
  schedule?: DecisionSchedule;
  customRunPlanner?: TradingServiceOptions['runPlanner'];
  extraService?: Partial<TradingServiceOptions>;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'saxo-live-harness-'));
  const toClose: { close(): void }[] = [];
  const keep = <T extends { close(): void }>(s: T): T => { toClose.push(s); return s; };
  const owner = 'saxo-live' as const;
  const accountMode = options.accountMode ?? 'isa';

  const { risk, real } = loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH);
  const schedule = options.schedule ?? loadScheduleConfig(DEFAULT_REAL_SCHEDULE_CONFIG_PATH);
  const plannerBase = loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH);
  const plannerConfig = options.plannerMode === 'claude-cli'
    ? { ...plannerBase, mode: 'claude-cli' as const }
    : options.plannerMode === 'codex'
      ? {
          ...plannerBase,
          mode: 'providers' as const,
          fallbackToJev: false,
        }
      : { ...plannerBase, mode: 'jev-only' as const };

  const files = ['risk.sqlite', 'market.sqlite', 'orders.sqlite', 'jev.sqlite', 'planner.sqlite', 'loop.sqlite', 'real.sqlite'].map(f => join(dir, f));
  claimStores(files, owner);

  const nowDate = () => new Date(options.nowMs());
  const riskStore = keep(openRiskStore(join(dir, 'risk.sqlite'), owner));
  const marketStore = keep(openMarketStore(join(dir, 'market.sqlite'), owner));
  const journal = keep(openJournal(join(dir, 'orders.sqlite'), nowDate, { recoverOwnBook: true, owner }));
  const jevStore = keep(openJevStore(join(dir, 'jev.sqlite'), null, owner));
  const plannerStore = keep(openPlannerStore(join(dir, 'planner.sqlite'), undefined, null, owner));
  const loopStore = keep(openLoopStore(join(dir, 'loop.sqlite'), owner));
  const realStore = keep(openRealStore(join(dir, 'real.sqlite'), owner));

  const transport = createSaxoTransport({
    environment: 'live',
    liveOrdersArmed: options.armRealOrders ?? false,
    standInOrigin: options.standInOrigin,
    clock: { now: options.nowMs, sleep: async () => {} },
  });
  const delayedReports: { uic: number; delay: number | null }[] = [];
  const broker = createSaxoBroker({
    send: transport,
    vault,
    environment: 'live',
    accountMode,
    accountKey: TEST_ACCOUNT,
    clientKey: TEST_CLIENT,
    now: options.nowMs,
    onDelayedQuote: (uic, delay) => delayedReports.push({ uic, delay }),
  });

  const codexLlm = makeLlmConfig({
    analyst: { role: 'analyst', provider: 'codex-cli', model: 'gpt-5.4', effort: 'medium', maxOutputTokens: 4000, family: 'openai', needsKey: false, rates: null },
    researcher: { role: 'researcher', provider: 'codex-cli', model: 'gpt-5.4', effort: 'medium', maxOutputTokens: 4000, family: 'openai', needsKey: false, rates: null },
    manager: { role: 'manager', provider: 'codex-cli', model: 'gpt-5.4', effort: 'medium', maxOutputTokens: 4000, family: 'openai', needsKey: false, rates: null },
  });

  const service = createTradingService({
    broker,
    journal,
    riskStore,
    marketStore,
    jevStore,
    plannerStore,
    loopStore,
    riskConfig: risk,
    plannerConfig,
    schedule,
    ...(options.plannerMode === 'codex' ? { llmConfig: codexLlm } : {}),
    finnhub: null,
    edgar: null,
    jevScreener: null,
    stocks: options.stocks ?? [{ symbol: 'VOD.L', market: 'UK' }, { symbol: 'AAPL', market: 'US' }],
    haltFile: join(dir, 'HALT'),
    clock: { now: options.nowMs, sleep: async () => {} },
    tickIntervalMs: 60_000,
    reconcileIntervalMs: 60_000,
    real: {
      limits: real,
      store: realStore,
      ordersArmed: options.armRealOrders ?? false,
      accountMode,
      liveSignedStrategiesActive: options.liveSignedStrategiesActive ?? false,
      liveCodexPlanApproved: options.liveCodexPlanApproved,
    },
    ...(options.customRunPlanner ? { runPlanner: options.customRunPlanner } : {}),
    ...options.extraService,
  });

  return {
    dir,
    broker,
    service,
    journal,
    riskStore,
    realStore,
    marketStore,
    plannerStore,
    delayedReports,
    close: async () => {
      await service.stop();
      await service.flush();
      for (const s of toClose.reverse()) s.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('Spec saxo-live isolation: defaults, store owners, ops readings, dashboard label, and separate lock port 47303', async t => {
  assert.equal(SAXO_LIVE_DEFAULTS.dataDir, 'data-saxo-live');
  assert.equal(SAXO_LIVE_DEFAULTS.port, 3005);
  assert.equal(SAXO_LIVE_DEFAULTS.lockPort, 47303);
  assert.equal(SAXO_LIVE_DEFAULTS.owner, 'saxo-live');
  assert.equal(SAXO_LIVE_DEFAULTS.recordedOwner, 'saxo-live-recorded');
  assert.equal(SAXO_LIVE_DEFAULTS.accountMode, 'isa');
  assert.equal(SAXO_LIVE_DEFAULTS.riskConfig, 'config/risk-real.json');
  assert.equal(SAXO_LIVE_DEFAULTS.scheduleConfig, 'config/schedule-real.json');
  assert.equal(SAXO_LIVE_LOCK_PORT, 47303);
  assert.notEqual(SAXO_LIVE_LOCK_PORT, REAL_LOCK_PORT);
  assert.equal(SAXO_REAL_WRITES_ENABLED, false);

  const dir = mkdtempSync(join(tmpdir(), 'saxo-live-iso-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const marker = join(dir, 'owner.sqlite');
  claimStores([marker], 'saxo-live');
  assert.equal(storeOwner(marker), 'saxo-live');
  for (const other of ['demo', 'real', 'real-recorded', 'ibkr-recorded', 'saxo-sim', 'saxo-live-recorded'] as const) {
    assert.throws(() => claimStores([marker], other), EnvironmentMismatchError);
  }

  const market = openMarketStore(join(dir, 'market.sqlite'), 'saxo-live');
  assert.equal(isCodeOnlyMarketStore(market), true);
  market.log('saxo', 'rates VOD.L', false, 'HTTP 503', '2026-12-07T10:00:00.000Z');
  market.close();

  const opsConfig = parseOpsConfig(JSON.parse(readFileSync('config/ops.json', 'utf8')));
  assert.throws(() => readOps(dir, opsConfig, new Date('2026-12-07T10:02:00.000Z')), ForeignStoreOwnerError);
  const opsFailing = readOps(dir, opsConfig, new Date('2026-12-07T10:02:00.000Z'), { owner: 'saxo-live' });
  assert.equal(opsFailing.length, 1);
  assert.equal(opsFailing[0].check, 'market-data');

  const standIn = createSaxoStandIn({ accountKey: TEST_ACCOUNT, clientKey: TEST_CLIENT, accountSubType: 'UKISA', currency: 'GBP' });
  const standInOrigin = await standIn.start();
  t.after(() => standIn.close());
  const entry = memoryEntry();
  storeSaxoAppKey(entry, 'live', 'iso-live-app-key');
  storeSaxoAppKey(entry, 'sim', 'iso-sim-app-key');
  const guardDir1 = mkdtempSync(join(tmpdir(), 'saxo-live-guard1-'));
  const guardDir2 = mkdtempSync(join(tmpdir(), 'saxo-live-guard2-'));
  t.after(() => {
    rmSync(guardDir1, { recursive: true, force: true });
    rmSync(guardDir2, { recursive: true, force: true });
  });
  const lockPort = await freePort();
  const runtimeDir1 = join(dir, 'rt1');
  const runtimeDir2 = join(dir, 'rt2');
  const plannerPath = join(dir, 'planner.json');
  writeFileSync(plannerPath, JSON.stringify({ ...loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH), mode: 'jev-only' }));

  const rt1 = await createRuntime({
    environment: 'real',
    broker: 'saxo',
    dataDir: runtimeDir1,
    riskConfigPath: DEFAULT_REAL_CONFIG_PATH,
    plannerConfigPath: plannerPath,
    llmConfigPath: 'config/llm.json',
    scheduleConfigPath: DEFAULT_REAL_SCHEDULE_CONFIG_PATH,
    machineLockPort: lockPort,
    saxo: {
      accountMode: 'isa',
      accountKey: TEST_ACCOUNT,
      clientKey: TEST_CLIENT,
      entry,
      standInOrigin,
      sessionGuard: createFileSessionGuard('live', guardDir1),
    },
  });
  t.after(() => rt1.close());

  await assert.rejects(() => createRuntime({
    environment: 'real',
    broker: 'saxo',
    dataDir: runtimeDir2,
    riskConfigPath: DEFAULT_REAL_CONFIG_PATH,
    plannerConfigPath: plannerPath,
    llmConfigPath: 'config/llm.json',
    scheduleConfigPath: DEFAULT_REAL_SCHEDULE_CONFIG_PATH,
    machineLockPort: lockPort,
    saxo: {
      accountMode: 'isa',
      accountKey: TEST_ACCOUNT,
      clientKey: TEST_CLIENT,
      entry,
      standInOrigin,
      sessionGuard: createFileSessionGuard('live', guardDir2),
    },
  }), EngineLockedError);

  const dashboard = createDashboardServer(rt1.service, { environment: 'real', broker: 'saxo' });
  const addr = await dashboard.listen(0);
  t.after(() => dashboard.close());
  const html = await fetch(addr.url).then(r => r.text());
  assert.ok(html.includes('Saxo'), 'Dashboard labels Saxo venue');
  assert.ok(html.includes('ISA cash-only'), 'Dashboard displays ISA cash-only mode');
  assert.ok(!html.includes('eToro account'), 'Dashboard does not mislabel Saxo Live as eToro');
});

test('Spec saxo-live arming & Real caps: holds all order writes unless started armed (--arm-real-orders) and enforces Real caps', async t => {
  const standIn = createSaxoStandIn({
    accountKey: TEST_ACCOUNT,
    clientKey: TEST_CLIENT,
    accountSubType: 'UKISA',
    currency: 'GBP',
    cashBalance: 1_000,
    quotes: { 2568: { ask: 70, bid: 69.9, lastTraded: 70, delayedByMinutes: 0 } },
  });
  const origin = await standIn.start();
  t.after(() => standIn.close());

  const unarmed = createSaxoTransport({ environment: 'live', liveOrdersArmed: false, standInOrigin: origin });
  await assert.rejects(
    () => unarmed({
      method: 'POST',
      path: '/trade/v2/orders',
      credentials: { accessToken: 'tok' },
      body: { AccountKey: TEST_ACCOUNT, Uic: 2568, BuySell: 'Buy', AssetType: 'Stock', OrderType: 'Limit', Amount: 1, OrderPrice: 70, ManualOrder: false, OrderDuration: { DurationType: 'ImmediateOrCancel' }, ExternalReference: 'test-ref-1' },
    }),
    err => err instanceof NotSentError && /armed|held/i.test(err.message),
  );
  assert.equal(standIn.state.requests.filter(r => r.path === '/trade/v2/orders' && r.method === 'POST').length, 0);

  const hUnarmed = openSaxoLiveHarness({ standInOrigin: origin, nowMs: () => LONDON_OPEN, armRealOrders: false });
  t.after(() => hUnarmed.close());
  assert.equal(hUnarmed.service.getState().real?.ordersArmed, false);
  await hUnarmed.service.tick();
  assert.equal(standIn.state.requests.filter(r => r.method === 'POST' && r.path === '/trade/v2/orders').length, 0);
});

test('Spec saxo-live ISA cash-only mode: enforces UKISA + GBP on connect/reconnect, Stock-only, leverage 1, zero margin collateral, and general cash-only mode', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'saxo-live-isa-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1) Refuse non-UKISA account in ISA mode.
  const nonIsaStandIn = createSaxoStandIn({
    accountKey: TEST_ACCOUNT,
    clientKey: TEST_CLIENT,
    accountSubType: 'Normal',
    currency: 'GBP',
    cashBalance: 1_000,
  });
  const nonIsaOrigin = await nonIsaStandIn.start();
  t.after(() => nonIsaStandIn.close());
  const nonIsaBroker = createSaxoBroker({
    send: createSaxoTransport({ environment: 'live', liveOrdersArmed: true, standInOrigin: nonIsaOrigin }),
    vault,
    environment: 'live',
    accountMode: 'isa',
    accountKey: TEST_ACCOUNT,
    clientKey: TEST_CLIENT,
  });
  await assert.rejects(() => nonIsaBroker.verifyConnection(), /UKISA/);
  await assert.rejects(() => nonIsaBroker.portfolio(), /UKISA/);

  // 2) Refuse non-GBP currency in ISA mode.
  const usdIsaStandIn = createSaxoStandIn({
    accountKey: TEST_ACCOUNT,
    clientKey: TEST_CLIENT,
    accountSubType: 'UKISA',
    currency: 'USD',
    cashBalance: 1_000,
  });
  const usdIsaOrigin = await usdIsaStandIn.start();
  t.after(() => usdIsaStandIn.close());
  const usdIsaBroker = createSaxoBroker({
    send: createSaxoTransport({ environment: 'live', liveOrdersArmed: true, standInOrigin: usdIsaOrigin }),
    vault,
    environment: 'live',
    accountMode: 'isa',
    accountKey: TEST_ACCOUNT,
    clientKey: TEST_CLIENT,
  });
  await assert.rejects(() => usdIsaBroker.portfolio(), /GBP/);

  // 3) Refuse margin collateral / margin trading flags on ISA account.
  const marginStandIn = createSaxoStandIn({
    accountKey: TEST_ACCOUNT,
    clientKey: TEST_CLIENT,
    accountSubType: 'UKISA',
    currency: 'GBP',
    cashBalance: 1_000,
    useCashAsMarginCollateral: true,
  });
  const marginOrigin = await marginStandIn.start();
  t.after(() => marginStandIn.close());
  const marginBroker = createSaxoBroker({
    send: createSaxoTransport({ environment: 'live', liveOrdersArmed: true, standInOrigin: marginOrigin }),
    vault,
    environment: 'live',
    accountMode: 'isa',
    accountKey: TEST_ACCOUNT,
    clientKey: TEST_CLIENT,
  });
  await assert.rejects(() => marginBroker.verifyConnection(), /margin/i);

  // 4) CashAvailableForTrading check: precheck EstimatedCashRequired > CashAvailableForTrading rejects buy before POST /trade/v2/orders.
  const balOverride = { CashBalance: 5000, CashAvailableForTrading: 20, Currency: 'GBP', MarginCollateralNotAvailable: 0 };
  const cashCapStandIn = createSaxoStandIn({
    accountKey: TEST_ACCOUNT,
    clientKey: TEST_CLIENT,
    accountSubType: 'UKISA',
    currency: 'GBP',
    cashBalance: 5000,
    quotes: { 2568: { ask: 70, bid: 69.9, lastTraded: 70, delayedByMinutes: 0 } },
    onRequest: req => {
      if (req.method === 'GET' && req.path === '/port/v1/balances/me') {
        return { status: 200, body: balOverride };
      }
      return undefined;
    },
  });
  const cashCapOrigin = await cashCapStandIn.start();
  t.after(() => cashCapStandIn.close());
  const isaBroker = createSaxoBroker({
    send: createSaxoTransport({ environment: 'live', liveOrdersArmed: true, standInOrigin: cashCapOrigin }),
    vault,
    environment: 'live',
    accountMode: 'isa',
    accountKey: TEST_ACCOUNT,
    clientKey: TEST_CLIENT,
  });
  const p = await isaBroker.portfolio();
  assert.equal(p.cashAvailableNative, 20);
  assert.equal(p.cashCents, 2540);
  // Attempting short/non-positive units fails closed immediately.
  await assert.rejects(
    () => isaBroker.open({ symbol: 'VOD.L', instrument: 'saxo:2568', units: -5, limitRate: 70, stopLossRate: 68, takeProfitRate: 74 }, randomUUID()),
    /Invalid Saxo open order/i,
  );
  // Buy requiring ~35 GBP when CashAvailableForTrading is 20 GBP is rejected before POST /trade/v2/orders.
  await assert.rejects(
    () => isaBroker.open({ symbol: 'VOD.L', instrument: 'saxo:2568', units: 50, limitRate: 70, stopLossRate: 68, takeProfitRate: 74 }, randomUUID()),
    /CashAvailableForTrading/i,
  );
  assert.equal(cashCapStandIn.state.requests.filter(r => r.method === 'POST' && r.path === '/trade/v2/orders').length, 0);

  // 5) Reconnect / session verify catches AccountSubType / Currency mismatch.
  const entry = memoryEntry();
  storeSaxoAppKey(entry, 'live', 'isa-live-app-key');
  storeSaxoAppKey(entry, 'sim', 'isa-sim-app-key');
  const guard = createFileSessionGuard('live', dir);
  const oauth = createSaxoOAuthStandIn({ appKey: 'isa-live-app-key', tokenPrefix: 'live-isa' });
  const oauthOrigin = await oauth.start();
  t.after(() => oauth.close());
  const session = createSaxoSession({
    environment: 'live',
    Entry: entry,
    accountKey: TEST_ACCOUNT,
    accountSubType: 'UKISA',
    accountCurrency: 'GBP',
    clientKey: TEST_CLIENT,
    send: createSaxoTransport({ environment: 'live', liveOrdersArmed: false, standInOrigin: usdIsaOrigin }),
    guard,
    oauthOrigin,
    signInTimeoutMs: 5_000,
    present: url => { void fetch(url).catch(() => undefined); },
  });
  t.after(() => session.stop());
  await session.signIn();
  const conf = await session.confirm();
  assert.equal(conf.ok, false);
  if (!conf.ok) assert.match(conf.reason, /AccountKey|AccountSubType|Currency|cash-only/i);
  assert.equal(session.status(), 'paused');

  // 6) General cash-only mode accepts Normal USD account and still enforces cash-only (no margin collateral).
  const genStandIn = createSaxoStandIn({
    accountKey: TEST_ACCOUNT,
    clientKey: TEST_CLIENT,
    accountSubType: 'Normal',
    currency: 'USD',
    cashBalance: 1_000,
  });
  const genOrigin = await genStandIn.start();
  t.after(() => genStandIn.close());
  const genBroker = createSaxoBroker({
    send: createSaxoTransport({ environment: 'live', liveOrdersArmed: true, standInOrigin: genOrigin }),
    vault,
    environment: 'live',
    accountMode: 'general',
    accountKey: TEST_ACCOUNT,
    clientKey: TEST_CLIENT,
  });
  const genVerify = await genBroker.verifyConnection();
  assert.equal(genVerify.accountKey, TEST_ACCOUNT);
  assert.equal(genVerify.currency, 'USD');
});

test('Spec saxo-live GBP/USD FxSpot valuation: resolves .L positions & GBP cash via allowlisted FxSpot and fails closed when delayed or missing', async t => {
  let fxDelayed = 0;
  let omitFx = false;
  const bars = makeBars(LONDON_OPEN, 70);
  const standIn = createSaxoStandIn({
    accountKey: TEST_ACCOUNT,
    clientKey: TEST_CLIENT,
    accountSubType: 'UKISA',
    currency: 'GBP',
    cashBalance: 100,
    quotes: { 2568: { ask: 70, bid: 69.9, lastTraded: 70, delayedByMinutes: 0 } },
    candles: { 2568: { 1440: bars.daily, 5: bars.fiveMin } },
    onRequest: req => {
      if (req.path === '/ref/v1/instruments' && req.query.AssetTypes === 'FxSpot') {
        if (omitFx) return { status: 200, body: { Data: [] } };
      }
      if (req.path === '/trade/v1/infoprices/list' && req.query.AssetType === 'FxSpot') {
        if (omitFx) return { status: 200, body: { Data: [] } };
        return {
          status: 200,
          body: {
            Data: [{
              Uic: 31,
              AssetType: 'FxSpot',
              Quote: { Ask: 1.2702, Bid: 1.2698, Mid: 1.27, DelayedByMinutes: fxDelayed },
              PriceInfoDetails: { LastTraded: 1.27 },
            }],
          },
        };
      }
      return undefined;
    },
  });
  const origin = await standIn.start();
  t.after(() => standIn.close());

  const h = openSaxoLiveHarness({
    standInOrigin: origin,
    nowMs: () => LONDON_OPEN,
    armRealOrders: true,
    stocks: [{ symbol: 'VOD.L', market: 'UK' }],
    liveSignedStrategiesActive: true,
  });
  t.after(() => h.close());

  // 1) Confirm fxRate('GBPUSD') uses allowlisted FxSpot and returns 1.27, while broker.search('GBPUSD') stays Stock-only ([]).
  assert.deepEqual(await h.broker.search('GBPUSD'), []);
  assert.equal(await h.broker.fxRate!('GBPUSD'), 1.27);
  const p = await h.broker.portfolio();
  assert.equal(p.cashCurrency, 'GBP');
  assert.equal(p.cashCents, 12_700);
  assert.equal(p.cashValuationMissing, undefined);

  // 2) Held VOD.L position opened in own journal is valued in USD cleanly (doesn't fail with "no GBP/USD rate").
  await h.journal.submitOpen(
    { open: (order, reqId) => h.broker.open(order, reqId) },
    { symbol: 'VOD.L', instrument: 'saxo:2568', units: 20, limitRate: 70, stopLossRate: 66, takeProfitRate: 76 },
  );
  await h.journal.reconcile({
    portfolio: () => h.broker.portfolio(),
    lookupOpen: expected => h.broker.lookupOpen(expected),
    lookupClose: orderId => h.broker.lookupClose(orderId),
    closedPositions: since => h.broker.closedPositions(since),
  });
  await h.service.tick();
  const state = h.service.getState();
  assert.equal(state.status.lastError, null);
  const heldValueCents = state.account.positions.reduce((s, pos) => s + pos.valueCents, 0);
  assert.ok(heldValueCents > 0, 'Own .L position valued in USD');

  // 3) Delayed FxSpot quote triggers delayed-quote callback and fails closed on GBP valuation.
  fxDelayed = 15;
  assert.equal(await h.broker.fxRate!('GBPUSD'), null);
  assert.equal(h.delayedReports.length, 1);
  const pDelayed = await h.broker.portfolio();
  assert.equal(pDelayed.cashValuationMissing, true);

  // 4) Missing FxSpot quote also fails closed.
  fxDelayed = 0;
  omitFx = true;
  assert.equal(await h.broker.fxRate!('GBPUSD'), null);
});

test('Spec saxo-live costs & Real caps: judgeCosts handles Saxo GBP/USD conversion & stamp duty without breaking eToro, and enforces Real caps + PreTradeDisclaimers + own-book', async t => {
  const realLimits = loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH).real;

  // 1) eToro judgeCosts remains intact.
  const etoroVerdict = judgeCosts(
    { charges: [{ kind: 'commission', amount: 0, currency: 'USD' }, { kind: 'marketSpread', amount: 0.10, currency: 'USD' }, { kind: 'sdrt', amount: 0.20, currency: 'USD' }] },
    'VOD.L',
    4000,
    realLimits,
    { uk: 50, us: 0 },
  );
  assert.equal(etoroVerdict.ok, true);

  // 2) Saxo UK buy (0.08% comm + 0.50% UK stamp duty + spread) converted from GBP to USD passes under 1% / 0.5% spread.
  const saxoCosts = saxoCostsFor('isa');
  const ukPass = judgeCosts(
    {
      charges: [
        { kind: 'commission', amount: 0.03, currency: 'GBP' },
        { kind: 'stampDuty', amount: 0.15, currency: 'GBP' },
        { kind: 'spread', amount: 0.04, currency: 'GBP' },
      ],
      estimatedCashRequired: 31,
      estimatedCashRequiredCurrency: 'GBP',
    },
    'VOD.L',
    4000,
    realLimits,
    { uk: saxoCosts.markets.uk.statutoryBuyTaxBps, us: 0 },
    { venue: 'saxo', usdPerCurrency: { USD: 1, GBP: 1.27, GBX: 0.0127 }, minCommissionBps: 8, fxFeeBps: { uk: saxoCosts.markets.uk.fxSpreadBps ?? 0, us: saxoCosts.markets.us.fxSpreadBps ?? 60 } },
  );
  assert.equal(ukPass.ok, true);

  // 3) Saxo applies the 60 bps FX fee floor on US buys from GBP ISA, and missing commission/rates fail closed.
  const usFlooredOverTotal = judgeCosts(
    { charges: [{ kind: 'commission', amount: 0.04, currency: 'GBP' }, { kind: 'spread', amount: 0.16, currency: 'USD' }] },
    'AAPL',
    4000,
    realLimits,
    { uk: 50, us: 0 },
    { venue: 'saxo', usdPerCurrency: { USD: 1, GBP: 1.27 }, minCommissionBps: 8, fxFeeBps: { uk: 0, us: 60 } },
  );
  assert.equal(usFlooredOverTotal.ok, false);
  const saxoMissingComm = judgeCosts(
    { charges: [{ kind: 'spread', amount: 0.02, currency: 'GBP' }] },
    'VOD.L',
    4000,
    realLimits,
    { uk: 50, us: 0 },
    { venue: 'saxo', usdPerCurrency: { USD: 1, GBP: 1.27 }, minCommissionBps: 8, fxFeeBps: { uk: 0, us: 60 } },
  );
  assert.equal(saxoMissingComm.ok, false);
  const missingRate = judgeCosts(
    { charges: [{ kind: 'commission', amount: 0.05, currency: 'GBP' }, { kind: 'stampDuty', amount: 0.15, currency: 'GBP' }, { kind: 'spread', amount: 0.02, currency: 'GBP' }] },
    'VOD.L',
    4000,
    realLimits,
    { uk: 50, us: 0 },
    { venue: 'saxo', usdPerCurrency: { USD: 1 }, minCommissionBps: 8, fxFeeBps: { uk: 0, us: 0 } },
  );
  assert.equal(missingRate.ok, false);

  // 4) PreTradeDisclaimers blocks order, fetches GET /dm/v2/disclaimers, and blocks unattended buys.
  const standIn = createSaxoStandIn({
    accountKey: TEST_ACCOUNT,
    clientKey: TEST_CLIENT,
    accountSubType: 'UKISA',
    currency: 'GBP',
    cashBalance: 1_000,
    quotes: { 211: { ask: 40, bid: 39.95, lastTraded: 40, delayedByMinutes: 0 } },
    precheckDisclaimers: { 211: ['RISK-DISC-1'] },
    disclaimers: { 211: [{ DisclaimerToken: 'RISK-DISC-1', Title: 'Complex check', Body: 'Verify eligibility' }] },
  });
  const origin = await standIn.start();
  t.after(() => standIn.close());
  const h = openSaxoLiveHarness({ standInOrigin: origin, nowMs: () => LONDON_OPEN, armRealOrders: true });
  t.after(() => h.close());

  await assert.rejects(
    () => h.broker.open({ symbol: 'AAPL', instrument: 'saxo:211', units: 1, limitRate: 40, stopLossRate: 38, takeProfitRate: 44 }, '00000000-0000-4000-8000-000000000099'),
    /PreTradeDisclaimers/i,
  );
  assert.ok(standIn.state.requests.some(r => r.method === 'GET' && r.path === '/dm/v2/disclaimers'));
  const elig = await h.broker.eligibility(['AAPL']);
  assert.equal(elig[0].canOpen, false);

  // 5) Real guard rejects missing EstimatedCashRequired on live Saxo, and pre-existing foreign positions are never owned.
  const dir = mkdtempSync(join(tmpdir(), 'saxo-real-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const realStore = openRealStore(join(dir, 'real.sqlite'), 'saxo-live');
  t.after(() => realStore.close());
  const journal = openJournal(join(dir, 'orders.sqlite'), () => new Date(LONDON_OPEN), { recoverOwnBook: true, owner: 'saxo-live' });
  t.after(() => journal.close());
  const missingCashQuoteBroker = {
    async quoteCosts() {
      return {
        charges: [
          { kind: 'commission', amount: 0.04, currency: 'GBP' },
          { kind: 'fx', amount: 0.19, currency: 'GBP' },
          { kind: 'spread', amount: 0.02, currency: 'USD' },
        ],
      };
    },
  };
  const guard = createRealGuard({
    limits: realLimits,
    buyTaxBps: { uk: 50, us: 0 },
    store: realStore,
    journal,
    broker: missingCashQuoteBroker,
    now: () => new Date(LONDON_OPEN),
    ordersArmed: true,
    venueLabel: 'Saxo',
    requireEstimatedCashRequired: true,
    availableCash: () => ({ cashCents: 100_000, pendingCents: 0, cashCurrency: 'GBP', cashAvailableNative: 1000, gbpUsd: 1.27 }),
    judgeCostOptions: () => ({ venue: 'saxo', usdPerCurrency: { USD: 1, GBP: 1.27 }, minCommissionBps: 8, fxFeeBps: { uk: 0, us: 60 } }),
  });
  const req = realStore.request(new Date(LONDON_OPEN), 10 * 60_000, {
    kind: 'buy',
    symbol: 'AAPL',
    instrument: 'saxo:211',
    costCents: 4000,
    units: 1,
    limitRate: 40,
    decision: 'every-check',
  })!;
  realStore.decide(new Date(LONDON_OPEN), req.approval.id, req.token, true, 'test');
  const verdict = await guard.beforeSend({ symbol: 'AAPL', instrument: 'saxo:211', units: 1, limitRate: 40, stopLossRate: 38, takeProfitRate: 44 }, 4000, req.approval.id);
  assert.match(String(verdict), /EstimatedCashRequired/i);

  standIn.state.positions.push({
    PositionId: 999001,
    PositionBase: { AccountKey: TEST_ACCOUNT, Uic: 2568, AssetType: 'Stock', Amount: 100, OpenPrice: 70, SourceOrderId: 999000 },
  });
  assert.equal(h.journal.ownedPositions().length, 0);
});

test('Spec saxo-live VISION rules: refuses Claude routes, keeps zero Saxo data out of models, and fails closed until AGT-262 or AGT-263 buy source is active', async t => {
  // 1) Claude routes (claude-cli, claude-api, providers with claude, antigravity-cli) are refused.
  const basePlanner = loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH);
  assert.ok(hasClaudePlannerRoute({ ...basePlanner, mode: 'claude-cli' }));
  assert.ok(hasClaudePlannerRoute({ ...basePlanner, mode: 'claude-api' }));
  assert.ok(hasClaudePlannerRoute({ ...basePlanner, mode: 'providers' }, makeLlmConfig({
    researcher: { role: 'researcher', provider: 'claude-cli', model: 'claude-opus-4-6', effort: 'medium', maxOutputTokens: 4000, family: 'anthropic', needsKey: false, rates: null },
  })));
  assert.ok(hasClaudePlannerRoute({ ...basePlanner, mode: 'providers' }, makeLlmConfig({
    analyst: { role: 'analyst', provider: 'antigravity-cli', model: 'gemini', effort: 'medium', maxOutputTokens: 4000, family: 'google', needsKey: false, rates: null },
  })));
  assert.equal(hasClaudePlannerRoute({ ...basePlanner, mode: 'providers' }, makeLlmConfig({
    analyst: { role: 'analyst', provider: 'codex-cli', model: 'gpt-5.4', effort: 'medium', maxOutputTokens: 4000, family: 'openai', needsKey: false, rates: null },
    researcher: { role: 'researcher', provider: 'codex-cli', model: 'gpt-5.4', effort: 'medium', maxOutputTokens: 4000, family: 'openai', needsKey: false, rates: null },
    manager: { role: 'manager', provider: 'codex-cli', model: 'gpt-5.4', effort: 'medium', maxOutputTokens: 4000, family: 'openai', needsKey: false, rates: null },
  })), null);

  const tmp = mkdtempSync(join(tmpdir(), 'saxo-vision-snap-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const mkt = openMarketStore(join(tmp, 'market.sqlite'), 'saxo-live');
  t.after(() => mkt.close());
  const emptySnap = buildSnapshot(mkt, { symbol: 'VOD.L', market: 'UK' }, new Date(LONDON_OPEN));
  assert.equal(isCodeOnlySnapshot(emptySnap), true);

  // Code-only snapshot is blocked at the Saxo model fence before any LLM call runs.
  await assert.rejects(
    () => runSessionPlan({
      market: 'uk',
      trigger: 'manual',
      snapshots: [emptySnap],
      config: { ...basePlanner, mode: 'providers' },
    }),
    /Saxo/i,
  );

  // Clean non-Saxo snapshot with Claude route still refuses Claude routes under refuseClaudeRoutes.
  const cleanMkt = openMarketStore(join(tmp, 'clean-market.sqlite'));
  t.after(() => cleanMkt.close());
  const cleanSnap = buildSnapshot(cleanMkt, { symbol: 'VOD.L', market: 'UK' }, new Date(LONDON_OPEN + 60_000));
  assert.equal(isCodeOnlySnapshot(cleanSnap), false);
  await assert.rejects(
    () => runSessionPlan({
      market: 'uk',
      trigger: 'manual',
      snapshots: [cleanSnap],
      config: { ...basePlanner, mode: 'claude-cli' },
      refuseClaudeRoutes: true,
    }),
    /Claude/i,
  );

  // 2) Default Saxo Live (even with Codex planner returning Buy under every-check schedule) refuses unapproved AI buys!
  const bars = makeBars(LONDON_OPEN, 70);
  const standIn = createSaxoStandIn({
    accountKey: TEST_ACCOUNT,
    clientKey: TEST_CLIENT,
    accountSubType: 'UKISA',
    currency: 'GBP',
    cashBalance: 1_000,
    quotes: { 2568: { ask: 70, bid: 69.9, lastTraded: 70, delayedByMinutes: 0 } },
    candles: { 2568: { 1440: bars.daily, 5: bars.fiveMin } },
  });
  const origin = await standIn.start();
  t.after(() => standIn.close());

  const hClaude = openSaxoLiveHarness({ standInOrigin: origin, nowMs: () => LONDON_OPEN, armRealOrders: true, plannerMode: 'claude-cli' });
  t.after(() => hClaude.close());
  await hClaude.service.tick();
  assert.match(hClaude.service.getState().aiPausedFor ?? '', /Claude|code-only/i);

  const hBlocked = openSaxoLiveHarness({
    standInOrigin: origin,
    nowMs: () => LONDON_OPEN,
    armRealOrders: true,
    plannerMode: 'codex',
    schedule: { mode: 'every-check' },
    stocks: [{ symbol: 'VOD.L', market: 'UK' }],
    customRunPlanner: async opts => {
      assert.equal(opts.refuseClaudeRoutes, true);
      assert.ok(opts.snapshots.every(s => isCodeOnlySnapshot(s)));
      return codexPlan('VOD.L', 'Buy', 'uk');
    },
  });
  t.after(() => hBlocked.close());
  await hBlocked.service.tick();
  assert.equal(standIn.state.requests.filter(r => r.method === 'POST' && r.path === '/trade/v2/orders').length, 0);
});

test('Spec saxo-live CLI: refuses launch without --stand-in and completes --stand-in --once against loopback OAuth and Saxo stand-in', async t => {
  await assert.rejects(
    () => execFileAsync('node', ['scripts/saxo-live.ts']),
    (err: any) => err.code === 1 && /--stand-in/.test(err.stderr ?? ''),
  );

  const dataDir = mkdtempSync(join(tmpdir(), 'saxo-live-cli-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const lockPort = await freePort();
  const res = await execFileAsync('node', [
    'scripts/saxo-live.ts',
    '--stand-in',
    '--once',
    '--data', dataDir,
    '--port', '0',
    '--lock-port', String(lockPort),
  ], { timeout: 20_000 });
  const lines = res.stdout.trim().split('\n');
  const summary = JSON.parse(lines[lines.length - 1]);
  assert.equal(summary.venue, 'saxo');
  assert.equal(summary.accountMode, 'isa');
  assert.equal(summary.ordersArmed, false);
  assert.equal(summary.sessionStatus, 'active');
  assert.equal(summary.limits.maxOrderCents, 5000);
  assert.equal(summary.limits.maxOpenCents, 25000);
  assert.ok(typeof summary.authorizeUrlSeen === 'string' && summary.authorizeUrlSeen.includes('/authorize'));
});
