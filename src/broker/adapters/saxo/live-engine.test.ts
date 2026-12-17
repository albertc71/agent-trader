// Intent: Saxo UK Live engine isolation, armed hold, ISA cash-only mode, GBP/USD FxSpot
// valuation, generalised cost checking, Real caps, recorded mode, and VISION.md live-order & model rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chmodSync, mkdirSync } from 'node:fs';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { claimStores, ENVIRONMENT_DEFAULTS, EnvironmentMismatchError, ForeignStoreOwnerError, storeOwner } from '../../../environment.ts';
import { openJevStore } from '../../../jev/store.ts';
import { DEFAULT_LLM_CONFIG_PATH, loadLlmConfig, type LlmConfig, type Route } from '../../../llm/config.ts';
import { chartQuestion, createTradingService, type TradingServiceOptions } from '../../../loop/service.ts';
import { sizeProposalCents } from '../../../loop/strategy.ts';
import { acquireMachineLock, createRuntime, EngineLockedError, REAL_LOCK_PORT, SAXO_LIVE_LOCK_PORT } from '../../../loop/runtime.ts';
import { createDashboardServer } from '../../../loop/dashboard.ts';
import { openLoopStore } from '../../../loop/store.ts';
import { buildRecordedBars } from '../../../loop/test-fixtures.ts';
import { TIINGO_PRODUCTS, type FeedDataset } from '../../../market/clearance.ts';
import { isCodeOnlyMarketStore, openMarketStore } from '../../../market/store.ts';
import { buildSnapshot, isCodeOnlySnapshot } from '../../../market/snapshot.ts';
import { openJournal } from '../../../orders/journal.ts';
import { parseOpsConfig } from '../../../ops/monitor.ts';
import { readOps } from '../../../ops/readings.ts';
import { hasClaudePlannerRoute, isCodexPlanner, runSessionPlan } from '../../../planner/agents.ts';
import { DEFAULT_PLANNER_CONFIG_PATH, loadPlannerConfig } from '../../../planner/config.ts';
import { emptyUsage, PLAN_VERSION, type SessionPlan } from '../../../planner/schema.ts';
import { openPlannerStore } from '../../../planner/store.ts';
import { attributedStrategy } from '../../../lab/registry.ts';
import { climb, entryOf, KEYS, scratch, writeRegistry } from '../../../lab/test-registry.ts';
import { DEFAULT_SAXO_LIVE_CONFIG_PATH, loadRealRiskConfig } from '../../../real/config.ts';
import { createRealGuard, judgeCosts } from '../../../real/guard.ts';
import { openRealStore } from '../../../real/store.ts';
import { openRiskStore } from '../../../risk/store.ts';
import { DEFAULT_SAXO_LIVE_SCHEDULE_CONFIG_PATH, loadScheduleConfig, type DecisionSchedule } from '../../../schedule/config.ts';
import { storeSaxoAppKey } from '../../../secrets.ts';
import type { Entry } from '../../../keyring.ts';
import { NotSentError } from '../../errors.ts';
import { cleanupStack } from '../../test-cleanup.ts';
import { createSaxoBroker, type SaxoVault } from './broker.ts';
import { createSaxoOAuthStandIn } from './oauth-stand-in.ts';
import { createFileSessionGuard } from './session-guard.ts';
import { createSaxoSession } from './session.ts';
import { createSaxoStandIn } from './stand-in.ts';
import { createSaxoTransport, SAXO_REAL_WRITES_ENABLED } from './transport.ts';
import { SAXO_LIVE_DEFAULTS, saxoCostsFor } from './venue.ts';
import { IBKR_LIVE_DEFAULTS } from '../ibkr/live-loop.ts';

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

function makeBars(nowMs: number, price: number, priorHigh = price * 0.94) {
  const fiveMin = buildRecordedBars(nowMs, 20, 5 * 60_000, price).map(bar => ({
    Time: bar.fromDate,
    Open: bar.open,
    High: bar.high,
    Low: bar.low,
    Close: bar.close,
    Volume: bar.volume ?? 1_000,
  }));
  return {
    daily: [
      { Time: '2026-12-07T00:00:00.000Z', Open: price * 0.99, High: price * 1.02, Low: price * 0.98, Close: price, Volume: 100_000 },
      { Time: '2026-12-04T00:00:00.000Z', Open: priorHigh * 0.97, High: priorHigh, Low: priorHigh * 0.94, Close: priorHigh * 0.98, Volume: 100_000 },
    ],
    fiveMin,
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

function preOpenCodexDraftPlan(symbol: string, rating: 'Buy' | 'Hold' = 'Buy', market: 'uk' | 'us' = 'us', draftAtMs = Date.parse('2026-12-07T14:15:00.000Z')): SessionPlan {
  return {
    version: PLAN_VERSION,
    date: '2026-12-07',
    market,
    generatedAt: new Date(draftAtMs).toISOString(),
    trigger: 'scheduled',
    mode: 'providers',
    liveCodexDraft: 'aac262c6-b2c1-400d-a972-afc8429c8cc1',
    marketView: 'Neutral',
    noTradeReasons: [],
    stocks: {
      [symbol]: {
        symbol,
        rating,
        conviction: 0.9,
        thesis: 'Test non-Saxo Codex draft thesis',
        entryCondition: 'breakout_above_prior_high',
        invalidation: 'Below prior close',
        positionSharePct: 5,
      },
    },
    ratings: { [symbol]: rating },
    usage: emptyUsage(),
  };
}

function tiingoFeedPlan(symbol: string, rating: 'Buy' | 'Hold' = 'Buy', market: 'uk' | 'us' = 'us', at = LONDON_OPEN): SessionPlan {
  const products = Object.fromEntries(Object.entries(TIINGO_PRODUCTS).map(([k, v]) => [k, v])) as Record<FeedDataset, string>;
  return {
    ...preOpenCodexDraftPlan(symbol, rating, market, at),
    liveCodexDraft: undefined,
    marketProvenance: {
      source: 'tiingo',
      generation: 'gen-2026-12-07',
      datasets: Object.keys(TIINGO_PRODUCTS) as FeedDataset[],
      products,
    },
  };
}

function openSaxoLiveHarness(options: {
  standInOrigin: string;
  nowMs: () => number;
  armRealOrders?: boolean;
  accountMode?: 'isa' | 'general';
  stocks?: { symbol: string; market: 'UK' | 'US' }[];
  liveBuySource?: 'signed-strategy' | 'approved-plan';
  plannerMode?: 'codex' | 'mixed-codex' | 'grok' | 'jev-only' | 'claude-cli';
  schedule?: DecisionSchedule;
  customRunPlanner?: TradingServiceOptions['runPlanner'];
  approvedStrategies?: TradingServiceOptions['approvedStrategies'];
  extraService?: Partial<TradingServiceOptions>;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'saxo-live-harness-'));
  const toClose: { close(): void }[] = [];
  const keep = <T extends { close(): void }>(s: T): T => { toClose.push(s); return s; };
  const owner = 'saxo-live' as const;
  const accountMode = options.accountMode ?? 'isa';

  const { risk, real } = loadRealRiskConfig(DEFAULT_SAXO_LIVE_CONFIG_PATH);
  const schedule = options.schedule ?? loadScheduleConfig(DEFAULT_SAXO_LIVE_SCHEDULE_CONFIG_PATH);
  const plannerBase = loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH);
  const plannerConfig = options.plannerMode === 'claude-cli'
    ? { ...plannerBase, mode: 'claude-cli' as const }
    : options.plannerMode === 'codex' || options.plannerMode === 'mixed-codex' || options.plannerMode === 'grok'
      ? { ...plannerBase, mode: 'providers' as const, fallbackToJev: false }
      : { ...plannerBase, mode: 'jev-only' as const };

  const files = ['risk.sqlite', 'market.sqlite', 'orders.sqlite', 'jev.sqlite', 'planner.sqlite', 'loop.sqlite', 'real.sqlite'].map(f => join(dir, f));
  claimStores(files, owner);

  let simElapsedMs = 0;
  const simNowMs = () => options.nowMs() + simElapsedMs;
  const simNowDate = () => new Date(simNowMs());
  const simClock = {
    now: simNowMs,
    sleep: async (ms: number) => { simElapsedMs += Math.max(0, ms); },
  };
  const nowDate = simNowDate;
  const riskStore = keep(openRiskStore(join(dir, 'risk.sqlite'), owner));
  const marketStore = keep(openMarketStore(join(dir, 'market.sqlite'), owner));
  const journal = keep(openJournal(join(dir, 'orders.sqlite'), simNowDate, { recoverOwnBook: true, owner }));
  const jevStore = keep(openJevStore(join(dir, 'jev.sqlite'), null, owner));
  const plannerStore = keep(openPlannerStore(join(dir, 'planner.sqlite'), undefined, null, owner));
  const loopStore = keep(openLoopStore(join(dir, 'loop.sqlite'), owner));
  const realStore = keep(openRealStore(join(dir, 'real.sqlite'), owner));

  const transport = createSaxoTransport({
    environment: 'live',
    liveOrdersArmed: options.armRealOrders ?? false,
    standInOrigin: options.standInOrigin,
    clock: simClock,
  });
  const delayedReports: { uic: number; delay: number | null }[] = [];
  const broker = createSaxoBroker({
    send: transport,
    vault,
    environment: 'live',
    accountMode,
    accountKey: TEST_ACCOUNT,
    clientKey: TEST_CLIENT,
    now: simNowMs,
    onDelayedQuote: (uic, delay) => delayedReports.push({ uic, delay }),
  });

  const codexLlm = makeLlmConfig({
    analyst: { role: 'analyst', provider: 'codex-cli', model: 'gpt-5.4', effort: 'medium', maxOutputTokens: 4000, family: 'openai', needsKey: false, rates: null },
    researcher: { role: 'researcher', provider: 'codex-cli', model: 'gpt-5.4', effort: 'medium', maxOutputTokens: 4000, family: 'openai', needsKey: false, rates: null },
    manager: { role: 'manager', provider: 'codex-cli', model: 'gpt-5.4', effort: 'medium', maxOutputTokens: 4000, family: 'openai', needsKey: false, rates: null },
  });
  const mixedCodexLlm = makeLlmConfig({
    analyst: { role: 'analyst', provider: 'codex-cli', model: 'gpt-5.4', effort: 'medium', maxOutputTokens: 4000, family: 'openai', needsKey: false, rates: null },
    researcher: { role: 'researcher', provider: 'codex-cli', model: 'gpt-5.4', effort: 'medium', maxOutputTokens: 4000, family: 'openai', needsKey: false, rates: null },
    manager: { role: 'manager', provider: 'openai', model: 'gpt-5.4', effort: 'medium', maxOutputTokens: 4000, family: 'openai', needsKey: true, rates: null },
  });
  const grokLlm = makeLlmConfig({
    analyst: { role: 'analyst', provider: 'grok-cli', model: 'grok-4', effort: 'medium', maxOutputTokens: 4000, family: 'xai', needsKey: false, rates: null },
    researcher: { role: 'researcher', provider: 'grok-cli', model: 'grok-4', effort: 'medium', maxOutputTokens: 4000, family: 'xai', needsKey: false, rates: null },
    manager: { role: 'manager', provider: 'grok-cli', model: 'grok-4', effort: 'medium', maxOutputTokens: 4000, family: 'xai', needsKey: false, rates: null },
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
    ...(options.plannerMode === 'codex'
      ? { llmConfig: codexLlm }
      : options.plannerMode === 'mixed-codex'
        ? { llmConfig: mixedCodexLlm }
        : options.plannerMode === 'grok'
          ? { llmConfig: grokLlm }
          : {}),
    finnhub: null,
    edgar: null,
    jevScreener: null,
    stocks: options.stocks ?? [{ symbol: 'VOD.L', market: 'UK' }, { symbol: 'AAPL', market: 'US' }],
    haltFile: join(dir, 'HALT'),
    clock: simClock,
    tickIntervalMs: 60_000,
    reconcileIntervalMs: 60_000,
    real: {
      limits: real,
      store: realStore,
      ordersArmed: options.armRealOrders ?? false,
      accountMode,
      ...(options.liveBuySource ? { liveBuySource: options.liveBuySource } : {}),
    },
    ...(options.customRunPlanner ? { runPlanner: options.customRunPlanner } : {}),
    ...(options.approvedStrategies ? { approvedStrategies: options.approvedStrategies } : {}),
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
    jevStore,
    plannerStore,
    loopStore,
    delayedReports,
    close: async () => {
      await service.stop();
      await service.flush();
      for (const s of toClose.reverse()) s.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('Spec saxo-live isolation: defaults, store owners, ops readings, dashboard API & HTML, and separate lock port 47305', async t => {
  assert.equal(SAXO_LIVE_DEFAULTS.dataDir, 'data-saxo-live');
  assert.equal(SAXO_LIVE_DEFAULTS.port, 3005);
  assert.equal(SAXO_LIVE_DEFAULTS.lockPort, 47305);
  assert.equal(SAXO_LIVE_DEFAULTS.owner, 'saxo-live');
  assert.equal(SAXO_LIVE_DEFAULTS.recordedOwner, 'saxo-live-recorded');
  assert.equal(SAXO_LIVE_DEFAULTS.accountMode, 'isa');
  assert.equal(SAXO_LIVE_DEFAULTS.riskConfig, 'config/risk-saxo-live.json');
  assert.equal(SAXO_LIVE_DEFAULTS.scheduleConfig, 'config/schedule-saxo-live.json');
  assert.equal(SAXO_LIVE_LOCK_PORT, 47305);
  assert.notEqual(SAXO_LIVE_LOCK_PORT, REAL_LOCK_PORT);
  assert.equal(SAXO_REAL_WRITES_ENABLED, false);

  const defer = cleanupStack(t);
  const dir = mkdtempSync(join(tmpdir(), 'saxo-live-iso-'));
  defer(() => rmSync(dir, { recursive: true, force: true }));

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
  defer(() => standIn.close());
  const entry = memoryEntry();
  storeSaxoAppKey(entry, 'live', 'iso-live-app-key');
  storeSaxoAppKey(entry, 'sim', 'iso-sim-app-key');
  const guardDir1 = mkdtempSync(join(tmpdir(), 'saxo-live-guard1-'));
  defer(() => rmSync(guardDir1, { recursive: true, force: true }));
  const guardDir2 = mkdtempSync(join(tmpdir(), 'saxo-live-guard2-'));
  defer(() => rmSync(guardDir2, { recursive: true, force: true }));
  const lockPort = await freePort();
  const runtimeDir1 = join(dir, 'rt1');
  const runtimeDir2 = join(dir, 'rt2');
  const plannerPath = join(dir, 'planner.json');
  writeFileSync(plannerPath, JSON.stringify({ ...loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH), mode: 'jev-only' }));

  const rt1 = await createRuntime({
    environment: 'real',
    broker: 'saxo',
    dataDir: runtimeDir1,
    riskConfigPath: DEFAULT_SAXO_LIVE_CONFIG_PATH,
    plannerConfigPath: plannerPath,
    llmConfigPath: 'config/llm.json',
    scheduleConfigPath: DEFAULT_SAXO_LIVE_SCHEDULE_CONFIG_PATH,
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
  defer(() => rt1.close());

  await assert.rejects(() => createRuntime({
    environment: 'real',
    broker: 'saxo',
    dataDir: runtimeDir2,
    riskConfigPath: DEFAULT_SAXO_LIVE_CONFIG_PATH,
    plannerConfigPath: plannerPath,
    llmConfigPath: 'config/llm.json',
    scheduleConfigPath: DEFAULT_SAXO_LIVE_SCHEDULE_CONFIG_PATH,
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
  defer(() => dashboard.close());
  const html = await fetch(addr.url).then(r => r.text());
  const apiState = await fetch(`${addr.url}/api/state`).then(r => r.json()) as Record<string, any>;
  assert.equal(apiState.real?.venue, 'saxo');
  assert.equal(apiState.real?.accountMode, 'isa');
  assert.ok(html.includes('<h3 id="costs-title">Saxo\'s quoted costs</h3>'), 'Dashboard static heading shows Saxo');
  assert.ok(!html.includes("eToro's quoted costs"), 'Dashboard static HTML does not leave eToro heading in Saxo mode');
});

test('Spec saxo-live coexistence: eToro Real, IBKR Live, and Saxo Live defaults are distinct and concurrent broker locks allow coexistence while refusing same-broker duplicates', async t => {
  assert.equal(new Set([ENVIRONMENT_DEFAULTS.real.dataDir, IBKR_LIVE_DEFAULTS.dataDir, SAXO_LIVE_DEFAULTS.dataDir]).size, 3, 'Live broker dataDirs must be distinct');
  assert.equal(new Set([ENVIRONMENT_DEFAULTS.real.port, IBKR_LIVE_DEFAULTS.port, SAXO_LIVE_DEFAULTS.port]).size, 3, 'Live broker dashboard ports must be distinct');
  assert.equal(
    new Set([REAL_LOCK_PORT, IBKR_LIVE_DEFAULTS.lockPort, SAXO_LIVE_LOCK_PORT]).size,
    3,
    `Live broker lock ports must be distinct (real=${REAL_LOCK_PORT}, ibkr=${IBKR_LIVE_DEFAULTS.lockPort}, saxo=${SAXO_LIVE_LOCK_PORT})`,
  );

  const [realTestPort, ibkrTestPort, saxoTestPort] = await Promise.all([freePort(), freePort(), freePort()]);
  assert.equal(new Set([realTestPort, ibkrTestPort, saxoTestPort]).size, 3);

  const realLock = await acquireMachineLock(realTestPort, 'eToro Real');
  t.after(() => realLock.release());
  const ibkrLock = await acquireMachineLock(ibkrTestPort, 'IBKR Live');
  t.after(() => ibkrLock.release());
  const saxoLock = await acquireMachineLock(saxoTestPort, 'Saxo Live');
  t.after(() => saxoLock.release());

  await assert.rejects(() => acquireMachineLock(realTestPort, 'eToro Real'), EngineLockedError);
  await assert.rejects(() => acquireMachineLock(ibkrTestPort, 'IBKR Live'), EngineLockedError);
  await assert.rejects(() => acquireMachineLock(saxoTestPort, 'Saxo Live'), EngineLockedError);
});

test('Spec saxo-live arming & Real caps: holds all order writes unless started armed, enforces $50 cap, first-10 approval, 5-rejection halt, and fails closed when cash is missing', async t => {
  const standIn = createSaxoStandIn({
    accountKey: TEST_ACCOUNT,
    clientKey: TEST_CLIENT,
    accountSubType: 'UKISA',
    currency: 'GBP',
    cashBalance: 1_000,
    quotes: { 2568: { ask: 70, bid: 69.9, lastTraded: 70, delayedByMinutes: 0 } },
  });
  const origin = await standIn.start();
  const defer = cleanupStack(t);
  defer(() => standIn.close());

  // 1) Unarmed transport refuses every order POST/PATCH/DELETE.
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

  // 2) Armed vs Real caps on RealGuard: $50 max order, first-10 approval, 5 rejections, and missing availableCash refusal.
  const realLimits = loadRealRiskConfig(DEFAULT_SAXO_LIVE_CONFIG_PATH).real;
  const dir = mkdtempSync(join(tmpdir(), 'saxo-caps-live-'));
  defer(() => rmSync(dir, { recursive: true, force: true }));
  const realStore = openRealStore(join(dir, 'real.sqlite'), 'saxo-live');
  defer(() => realStore.close());
  const journal = openJournal(join(dir, 'orders.sqlite'), () => new Date(LONDON_OPEN), { recoverOwnBook: true, owner: 'saxo-live' });
  defer(() => journal.close());

  const validQuote = {
    charges: [
      { kind: 'commission', amount: 0.03, currency: 'GBP' },
      { kind: 'stampDuty', amount: 0.14, currency: 'GBP' },
      { kind: 'spread', amount: 0.02, currency: 'GBP' },
    ],
    estimatedCashRequired: 20,
    estimatedCashRequiredCurrency: 'GBP',
  };

  let cashAvailableNow: { cashCents: number; pendingCents: number; cashCurrency: string | null; cashAvailableNative: number | null; gbpUsd: number | null } | null = null;
  const guard = createRealGuard({
    limits: realLimits,
    buyTaxBps: { uk: 50, us: 0 },
    store: realStore,
    journal,
    broker: { async quoteCosts() { return validQuote; } },
    now: () => new Date(LONDON_OPEN),
    ordersArmed: true,
    venueLabel: 'Saxo',
    requireEstimatedCashRequired: true,
    availableCash: () => cashAvailableNow,
    judgeCostOptions: () => ({ venue: 'saxo', usdPerCurrency: { USD: 1, GBP: 1.27, GBX: 0.0127 }, minCommissionBps: 8, fxFeeBps: { uk: 0, us: 60 } }),
  });

  // Missing availableCash() fails closed instead of skipping EstimatedCashRequired.
  const reqMissingCash = realStore.request(new Date(LONDON_OPEN), 10 * 60_000, {
    kind: 'buy', symbol: 'VOD.L', instrument: 'saxo:2568', costCents: 2500, units: 30, limitRate: 70, decision: 'every-check',
  })!;
  realStore.decide(new Date(LONDON_OPEN), reqMissingCash.approval.id, reqMissingCash.token, true, 'test');
  const cashNullVerdict = await guard.beforeSend({ symbol: 'VOD.L', instrument: 'saxo:2568', units: 30, limitRate: 70, stopLossRate: 67, takeProfitRate: 74 }, 2500, reqMissingCash.approval.id);
  assert.match(String(cashNullVerdict), /available cash could not be read/i);

  // Real maxOrderCents ($50) clamps an oversized proposal from Saxo Live's sizer before any order leaves.
  cashAvailableNow = { cashCents: 100_000, pendingCents: 0, cashCurrency: 'GBP', cashAvailableNative: 1000, gbpUsd: 1.27 };
  assert.equal(
    sizeProposalCents({ equityCents: 100_000, perStockPct: 25, conviction: 1, maxOrderCents: realLimits.maxOrderCents }),
    realLimits.maxOrderCents,
  );
  assert.equal(
    sizeProposalCents({ equityCents: 100_000, perStockPct: 25, conviction: 1, maxOrderCents: realLimits.maxOrderCents }),
    5000,
  );

  // Present cash + missing approval within first 10 -> refused.
  const unapprovedVerdict = await guard.beforeSend({ symbol: 'VOD.L', instrument: 'saxo:2568', units: 30, limitRate: 70, stopLossRate: 67, takeProfitRate: 74 }, 2500);
  assert.match(String(unapprovedVerdict), /approval/i);

  // Consume reqMissingCash's still-open approval now that cash is readable -> passes guard!
  const okVerdict = await guard.beforeSend({ symbol: 'VOD.L', instrument: 'saxo:2568', units: 30, limitRate: 70, stopLossRate: 67, takeProfitRate: 74 }, 2500, reqMissingCash.approval.id);
  assert.ok(typeof okVerdict === 'object' && okVerdict !== null && 'approvedUntil' in okVerdict);

  // 5 consecutive rejections trigger kill-switch halt inside guard.
  for (let i = 0; i < 5; i++) {
    const id = 95_000 + i;
    await journal.submitOpen({ open: async () => ({ orderId: id }) }, { symbol: 'VOD.L', instrument: 'saxo:2568', units: 1, limitRate: 70, stopLossRate: 67, takeProfitRate: 74 });
    await journal.reconcile({
      portfolio: async () => ({ cashCents: 100_000, heldOrders: [], positions: [] }),
      lookupOpen: async () => ({ state: 'rejected', executed: false }),
      lookupClose: async () => ({ state: 'pending' }),
      closedPositions: async () => [],
    });
  }
  const haltedVerdict = await guard.beforeSend({ symbol: 'VOD.L', instrument: 'saxo:2568', units: 30, limitRate: 70, stopLossRate: 67, takeProfitRate: 74 }, 2500);
  assert.match(String(haltedVerdict), /5 orders rejected by Saxo/i);
});

test('Spec saxo-live ISA cash-only mode: allows funded CollateralAvailable, enforces UKISA + GBP, held order currency check, and general mode', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'saxo-live-isa-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1) Refuse non-UKISA account in ISA mode.
  const nonIsaStandIn = createSaxoStandIn({ accountKey: TEST_ACCOUNT, clientKey: TEST_CLIENT, accountSubType: 'Normal', currency: 'GBP', cashBalance: 1_000 });
  const nonIsaOrigin = await nonIsaStandIn.start();
  t.after(() => nonIsaStandIn.close());
  const nonIsaBroker = createSaxoBroker({ send: createSaxoTransport({ environment: 'live', liveOrdersArmed: true, standInOrigin: nonIsaOrigin }), vault, environment: 'live', accountMode: 'isa', accountKey: TEST_ACCOUNT, clientKey: TEST_CLIENT });
  await assert.rejects(() => nonIsaBroker.verifyConnection(), /UKISA/);
  await assert.rejects(() => nonIsaBroker.portfolio(), /UKISA/);

  // 2) Refuse non-GBP currency in ISA mode.
  const usdIsaStandIn = createSaxoStandIn({ accountKey: TEST_ACCOUNT, clientKey: TEST_CLIENT, accountSubType: 'UKISA', currency: 'USD', cashBalance: 1_000 });
  const usdIsaOrigin = await usdIsaStandIn.start();
  t.after(() => usdIsaStandIn.close());
  const usdIsaBroker = createSaxoBroker({ send: createSaxoTransport({ environment: 'live', liveOrdersArmed: true, standInOrigin: usdIsaOrigin }), vault, environment: 'live', accountMode: 'isa', accountKey: TEST_ACCOUNT, clientKey: TEST_CLIENT });
  await assert.rejects(() => usdIsaBroker.portfolio(), /GBP/);

  // 3) Refuse margin flags on ISA account.
  const marginStandIn = createSaxoStandIn({ accountKey: TEST_ACCOUNT, clientKey: TEST_CLIENT, accountSubType: 'UKISA', currency: 'GBP', cashBalance: 1_000, useCashAsMarginCollateral: true });
  const marginOrigin = await marginStandIn.start();
  t.after(() => marginStandIn.close());
  const marginBroker = createSaxoBroker({ send: createSaxoTransport({ environment: 'live', liveOrdersArmed: true, standInOrigin: marginOrigin }), vault, environment: 'live', accountMode: 'isa', accountKey: TEST_ACCOUNT, clientKey: TEST_CLIENT });
  await assert.rejects(() => marginBroker.verifyConnection(), /margin/i);

  // Funded UKISA with non-zero CollateralAvailable succeeds; held order with unresolvable currency flags cashValuationMissing.
  const balOverride: Record<string, any> = { CashBalance: 5000, CashAvailableForTrading: 20, CollateralAvailable: 5000, InitialMargin: {}, Currency: 'GBP' };
  let injectUnknownHeldOrder = false;
  const cashCapStandIn = createSaxoStandIn({
    accountKey: TEST_ACCOUNT,
    clientKey: TEST_CLIENT,
    accountSubType: 'UKISA',
    currency: 'GBP',
    cashBalance: 5000,
    quotes: { 2568: { ask: 70, bid: 69.9, lastTraded: 70, delayedByMinutes: 0 } },
    onRequest: req => {
      if (req.method === 'GET' && req.path === '/port/v1/balances/me') return { status: 200, body: balOverride };
      if (injectUnknownHeldOrder && req.method === 'GET' && req.path === '/port/v1/orders/me') {
        return { status: 200, body: { Data: [{ OrderId: 8801, BuySell: 'Buy', Uic: 999999, Amount: 10, Price: 70 }] } };
      }
      return undefined;
    },
  });
  const cashCapOrigin = await cashCapStandIn.start();
  t.after(() => cashCapStandIn.close());
  const isaBroker = createSaxoBroker({ send: createSaxoTransport({ environment: 'live', liveOrdersArmed: true, standInOrigin: cashCapOrigin }), vault, environment: 'live', accountMode: 'isa', accountKey: TEST_ACCOUNT, clientKey: TEST_CLIENT });
  const p = await isaBroker.portfolio();
  assert.equal(p.cashAvailableNative, 20);
  assert.equal(p.cashCents, 2540);
  assert.equal(p.cashValuationMissing, undefined);

  injectUnknownHeldOrder = true;
  const pUnknownCur = await isaBroker.portfolio();
  assert.equal(pUnknownCur.cashValuationMissing, true, 'Unknown held order currency sets cashValuationMissing instead of assuming USD');
  assert.equal(pUnknownCur.heldOrders.length, 0);
  injectUnknownHeldOrder = false;

  await assert.rejects(() => isaBroker.open({ symbol: 'VOD.L', instrument: 'saxo:2568', units: -5, limitRate: 70, stopLossRate: 68, takeProfitRate: 74 }, randomUUID()), /Invalid Saxo open order/i);
  await assert.rejects(() => isaBroker.open({ symbol: 'VOD.L', instrument: 'saxo:2568', units: 50, limitRate: 70, stopLossRate: 68, takeProfitRate: 74 }, randomUUID()), /CashAvailableForTrading/i);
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
    environment: 'live', Entry: entry, accountKey: TEST_ACCOUNT, accountSubType: 'UKISA', accountCurrency: 'GBP', clientKey: TEST_CLIENT,
    send: createSaxoTransport({ environment: 'live', liveOrdersArmed: false, standInOrigin: usdIsaOrigin }),
    guard, oauthOrigin, signInTimeoutMs: 5_000, present: url => { void fetch(url).catch(() => undefined); },
  });
  t.after(() => session.stop());
  await session.signIn();
  const conf = await session.confirm();
  assert.equal(conf.ok, false);
  assert.equal(session.status(), 'paused');

  // 6) General cash-only mode accepts Normal USD account.
  const genStandIn = createSaxoStandIn({ accountKey: TEST_ACCOUNT, clientKey: TEST_CLIENT, accountSubType: 'Normal', currency: 'USD', cashBalance: 1_000 });
  const genOrigin = await genStandIn.start();
  t.after(() => genStandIn.close());
  const genBroker = createSaxoBroker({ send: createSaxoTransport({ environment: 'live', liveOrdersArmed: true, standInOrigin: genOrigin }), vault, environment: 'live', accountMode: 'general', accountKey: TEST_ACCOUNT, clientKey: TEST_CLIENT });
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
          body: { Data: [{ Uic: 31, AssetType: 'FxSpot', Quote: { Ask: 1.2702, Bid: 1.2698, Mid: 1.27, DelayedByMinutes: fxDelayed }, PriceInfoDetails: { LastTraded: 1.27 } }] },
        };
      }
      return undefined;
    },
  });
  const origin = await standIn.start();
  t.after(() => standIn.close());

  const h = openSaxoLiveHarness({ standInOrigin: origin, nowMs: () => LONDON_OPEN, armRealOrders: true, stocks: [{ symbol: 'VOD.L', market: 'UK' }] });
  t.after(() => h.close());

  assert.deepEqual(await h.broker.search('GBPUSD'), []);
  assert.equal(await h.broker.fxRate!('GBPUSD'), 1.27);
  const p = await h.broker.portfolio();
  assert.equal(p.cashCurrency, 'GBP');
  assert.equal(p.cashCents, 12_700);

  await h.journal.submitOpen({ open: (order, reqId) => h.broker.open(order, reqId) }, { symbol: 'VOD.L', instrument: 'saxo:2568', units: 20, limitRate: 70, stopLossRate: 66, takeProfitRate: 76 });
  await h.journal.reconcile({ portfolio: () => h.broker.portfolio(), lookupOpen: expected => h.broker.lookupOpen(expected), lookupClose: orderId => h.broker.lookupClose(orderId), closedPositions: since => h.broker.closedPositions(since) });
  await h.service.tick();
  const state = h.service.getState();
  assert.equal(state.status.lastError, null);
  assert.ok(state.account.positions.reduce((s, pos) => s + pos.valueCents, 0) > 0, 'Own .L position valued in USD');

  fxDelayed = 15;
  assert.equal(await h.broker.fxRate!('GBPUSD'), null);
  assert.equal(h.delayedReports.length, 1);
  assert.equal((await h.broker.portfolio()).cashValuationMissing, true);

  fxDelayed = 0;
  omitFx = true;
  assert.equal(await h.broker.fxRate!('GBPUSD'), null);
});

test('Spec saxo-live costs, PreTradeDisclaimers & own-book: converts GBP/USD charges and keeps foreign positions untouched during flatten and reconcile', async t => {
  const realLimits = loadRealRiskConfig(DEFAULT_SAXO_LIVE_CONFIG_PATH).real;
  assert.equal(judgeCosts({ charges: [{ kind: 'commission', amount: 0, currency: 'USD' }, { kind: 'marketSpread', amount: 0.10, currency: 'USD' }, { kind: 'sdrt', amount: 0.20, currency: 'USD' }] }, 'VOD.L', 4000, realLimits, { uk: 50, us: 0 }).ok, true);

  const saxoCosts = saxoCostsFor('isa');
  assert.equal(judgeCosts(
    { charges: [{ kind: 'commission', amount: 0.03, currency: 'GBP' }, { kind: 'stampDuty', amount: 0.15, currency: 'GBP' }, { kind: 'spread', amount: 0.04, currency: 'GBP' }] },
    'VOD.L', 4000, realLimits, { uk: saxoCosts.markets.uk.statutoryBuyTaxBps, us: 0 },
    { venue: 'saxo', usdPerCurrency: { USD: 1, GBP: 1.27, GBX: 0.0127 }, minCommissionBps: 8, fxFeeBps: { uk: saxoCosts.markets.uk.fxSpreadBps ?? 0, us: saxoCosts.markets.us.fxSpreadBps ?? 60 } },
  ).ok, true);

  // PreTradeDisclaimers plus own-book exclusion during reconcile and active dashboard flatten.
  const bars = makeBars(LONDON_OPEN, 70);
  const standIn = createSaxoStandIn({
    accountKey: TEST_ACCOUNT,
    clientKey: TEST_CLIENT,
    accountSubType: 'UKISA',
    currency: 'GBP',
    cashBalance: 1_000,
    quotes: { 211: { ask: 40, bid: 39.95, lastTraded: 40, delayedByMinutes: 0 }, 2568: { ask: 70, bid: 69.9, lastTraded: 70, delayedByMinutes: 0 } },
    candles: { 2568: { 1440: bars.daily, 5: bars.fiveMin } },
    precheckDisclaimers: { 211: ['RISK-DISC-1'] },
    disclaimers: { 211: [{ DisclaimerToken: 'RISK-DISC-1', Title: 'Complex check', Body: 'Verify eligibility' }] },
  });
  const origin = await standIn.start();
  t.after(() => standIn.close());
  const h = openSaxoLiveHarness({ standInOrigin: origin, nowMs: () => LONDON_OPEN, armRealOrders: true, stocks: [{ symbol: 'VOD.L', market: 'UK' }] });
  t.after(() => h.close());

  await assert.rejects(() => h.broker.open({ symbol: 'AAPL', instrument: 'saxo:211', units: 1, limitRate: 40, stopLossRate: 38, takeProfitRate: 44 }, randomUUID()), /PreTradeDisclaimers/i);
  assert.ok(standIn.state.requests.some(r => r.method === 'GET' && r.path === '/dm/v2/disclaimers'));
  assert.equal((await h.broker.eligibility(['AAPL']))[0].canOpen, false);

  // Inject foreign position NOT in this engine's journal -> reconcile & CSRF-authenticated flatten tick leave it untouched!
  standIn.state.positions.push({ PositionId: 999001, PositionBase: { AccountKey: TEST_ACCOUNT, Uic: 2568, AssetType: 'Stock', Amount: 100, OpenPrice: 70, SourceOrderId: 999000 } });
  const dashboard = createDashboardServer(h.service, { environment: 'real', broker: 'saxo' });
  const addr = await dashboard.listen(0);
  t.after(() => dashboard.close());
  const dashHtml = await fetch(addr.url).then(r => r.text());
  const csrfToken = dashHtml.match(/const CSRF_TOKEN = "([^"]+)"/)?.[1];
  assert.ok(csrfToken, 'Dashboard serves CSRF token for flatten requests');
  await h.journal.reconcile({ portfolio: () => h.broker.portfolio(), lookupOpen: expected => h.broker.lookupOpen(expected), lookupClose: orderId => h.broker.lookupClose(orderId), closedPositions: since => h.broker.closedPositions(since) });
  const flattenRes = await fetch(`${addr.url}/api/flatten`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken! },
    body: JSON.stringify({ on: true, reason: 'test-own-book' }),
  });
  assert.equal(flattenRes.status, 200, 'Flatten request with CSRF token succeeds');
  await h.service.tick();
  assert.equal(h.service.getState().flatten.on, true, 'Flatten is active during the own-book tick');
  assert.equal(h.journal.ownedPositions().length, 0);
  assert.equal(h.service.getState().account.positions.length, 0, 'Foreign position is excluded from own-book state');
  assert.equal(standIn.state.positions.length, 1, 'Foreign position stays untouched on broker');
  assert.equal(standIn.state.requests.filter(r => r.method === 'POST' && r.path === '/trade/v2/orders').length, 0);
});

test('Spec saxo-live VISION rules & buy-source gate: refuses Claude and non-Codex routes (Grok/xAI/Google), suppresses Jev exits, and fails closed until approved Codex or signed strategy permits buy', async t => {
  const basePlanner = loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH);
  assert.ok(hasClaudePlannerRoute({ ...basePlanner, mode: 'claude-cli' }));
  assert.equal(isCodexPlanner({ ...basePlanner, mode: 'providers' }, makeLlmConfig({
    analyst: { role: 'analyst', provider: 'grok-cli', model: 'grok-4', effort: 'medium', maxOutputTokens: 4000, family: 'xai', needsKey: false, rates: null },
    researcher: { role: 'researcher', provider: 'grok-cli', model: 'grok-4', effort: 'medium', maxOutputTokens: 4000, family: 'xai', needsKey: false, rates: null },
    manager: { role: 'manager', provider: 'grok-cli', model: 'grok-4', effort: 'medium', maxOutputTokens: 4000, family: 'xai', needsKey: false, rates: null },
  })), false, 'grok-cli must NOT count as a Codex planner');
  assert.equal(isCodexPlanner({ ...basePlanner, mode: 'providers' }, makeLlmConfig({
    analyst: { role: 'analyst', provider: 'codex-cli', model: 'gpt-5.4', effort: 'medium', maxOutputTokens: 4000, family: 'openai', needsKey: false, rates: null },
    researcher: { role: 'researcher', provider: 'codex-cli', model: 'gpt-5.4', effort: 'medium', maxOutputTokens: 4000, family: 'openai', needsKey: false, rates: null },
    manager: { role: 'manager', provider: 'openai', model: 'gpt-5.4', effort: 'medium', maxOutputTokens: 4000, family: 'openai', needsKey: true, rates: null },
  })), false, 'mixed codex-cli + openai API routes must NOT count as ready for live drafting');
  assert.equal(isCodexPlanner({ ...basePlanner, mode: 'providers' }, makeLlmConfig({
    analyst: { role: 'analyst', provider: 'codex-cli', model: 'gpt-5.4', effort: 'medium', maxOutputTokens: 4000, family: 'openai', needsKey: false, rates: null },
    researcher: { role: 'researcher', provider: 'codex-cli', model: 'gpt-5.4', effort: 'medium', maxOutputTokens: 4000, family: 'openai', needsKey: false, rates: null },
    manager: { role: 'manager', provider: 'codex-cli', model: 'gpt-5.4', effort: 'medium', maxOutputTokens: 4000, family: 'openai', needsKey: false, rates: null },
  })), true);

  const preOpenMs = Date.parse('2026-12-07T14:15:00.000Z');
  const usOpenMs = Date.parse('2026-12-07T14:45:00.000Z');
  const usBars = makeBars(usOpenMs, 8, 7);
  const standIn = createSaxoStandIn({
    accountKey: TEST_ACCOUNT,
    clientKey: TEST_CLIENT,
    accountSubType: 'UKISA',
    currency: 'GBP',
    cashBalance: 1_000,
    quotes: { 211: { ask: 8, bid: 7.98, lastTraded: 8, delayedByMinutes: 0 } },
    candles: { 211: { 1440: usBars.daily, 5: usBars.fiveMin } },
    now: () => usOpenMs,
  });
  const origin = await standIn.start();
  t.after(() => standIn.close());

  let grokNowMs = preOpenMs;
  const hGrok = openSaxoLiveHarness({
    standInOrigin: origin, nowMs: () => grokNowMs, armRealOrders: true, plannerMode: 'grok',
    schedule: { mode: 'every-check' }, stocks: [{ symbol: 'AAPL', market: 'US' }], liveBuySource: 'approved-plan',
  });
  t.after(() => hGrok.close());
  hGrok.plannerStore.savePlan(preOpenCodexDraftPlan('AAPL', 'Buy', 'us', preOpenMs));
  grokNowMs = usOpenMs;
  await hGrok.service.tick();
  const grokState = hGrok.service.getState();
  assert.match(grokState.aiPausedFor ?? '', /all three roles on codex-cli/i);
  assert.ok(!grokState.aiPausedFor!.includes('AGT-'), 'Pause message contains no internal task key');
  assert.equal(hGrok.realStore.pending(new Date(usOpenMs)).length, 0);

  let mixedNowMs = preOpenMs;
  const hMixed = openSaxoLiveHarness({
    standInOrigin: origin, nowMs: () => mixedNowMs, armRealOrders: true, plannerMode: 'mixed-codex',
    schedule: { mode: 'every-check' }, stocks: [{ symbol: 'AAPL', market: 'US' }], liveBuySource: 'approved-plan',
  });
  t.after(() => hMixed.close());
  hMixed.plannerStore.savePlan(preOpenCodexDraftPlan('AAPL', 'Buy', 'us', preOpenMs));
  const mixedReview = hMixed.service.getState().plans.liveReview?.us;
  assert.ok(mixedReview);
  assert.equal(hMixed.service.approveSessionPlan('us', mixedReview!.id), true);
  mixedNowMs = usOpenMs;
  await hMixed.service.tick();
  assert.match(hMixed.service.getState().aiPausedFor ?? '', /all three roles on codex-cli/i);
  assert.equal(hMixed.realStore.pending(new Date(usOpenMs)).length, 1, 'An already-approved pre-open draft still reaches order approval regardless of drafting route pause');

  let unapprovedNowMs = preOpenMs;
  const hUnapproved = openSaxoLiveHarness({
    standInOrigin: origin, nowMs: () => unapprovedNowMs, armRealOrders: true, plannerMode: 'codex',
    schedule: { mode: 'every-check' }, stocks: [{ symbol: 'AAPL', market: 'US' }], liveBuySource: 'approved-plan',
  });
  t.after(() => hUnapproved.close());
  hUnapproved.plannerStore.savePlan(preOpenCodexDraftPlan('AAPL', 'Buy', 'us', preOpenMs));
  unapprovedNowMs = usOpenMs;
  await hUnapproved.service.tick();
  assert.equal(hUnapproved.realStore.pending(new Date(usOpenMs)).length, 0);

  let claudeNowMs = preOpenMs;
  const hStoredClaude = openSaxoLiveHarness({
    standInOrigin: origin, nowMs: () => claudeNowMs, armRealOrders: true, plannerMode: 'codex',
    schedule: { mode: 'every-check' }, stocks: [{ symbol: 'AAPL', market: 'US' }], liveBuySource: 'approved-plan',
  });
  t.after(() => hStoredClaude.close());
  hStoredClaude.plannerStore.savePlan({ ...preOpenCodexDraftPlan('AAPL', 'Buy', 'us', preOpenMs), mode: 'claude-cli' });
  assert.equal(hStoredClaude.service.getState().plans.liveReview?.us ?? null, null);
  claudeNowMs = usOpenMs;
  await hStoredClaude.service.tick();
  assert.equal(hStoredClaude.realStore.pending(new Date(usOpenMs)).length, 0);

  let feedNowMs = preOpenMs;
  const hFeedPlan = openSaxoLiveHarness({
    standInOrigin: origin, nowMs: () => feedNowMs, armRealOrders: true, plannerMode: 'codex',
    schedule: { mode: 'every-check' }, stocks: [{ symbol: 'AAPL', market: 'US' }], liveBuySource: 'approved-plan',
  });
  t.after(() => hFeedPlan.close());
  const feedPlan = tiingoFeedPlan('AAPL', 'Buy', 'us', preOpenMs);
  hFeedPlan.plannerStore.savePlan(feedPlan);
  hFeedPlan.jevStore.recordChartScreen({
    symbol: 'AAPL',
    question: chartQuestion(feedPlan.stocks.AAPL),
    result: { entryMatch: 0.92, invalidated: 0.05, model: 'test-model', inputTokens: 10, outputTokens: 20, costMicros: 1 },
    at: new Date(preOpenMs),
  });
  assert.equal(hFeedPlan.service.getState().plans.liveReview?.us ?? null, null);
  feedNowMs = usOpenMs;
  await hFeedPlan.service.tick();
  assert.equal(hFeedPlan.realStore.pending(new Date(usOpenMs)).length, 0);
  assert.equal(standIn.state.requests.filter(r => r.method === 'POST' && r.path === '/trade/v2/orders').length, 0);

  // Check approved pre-open draft without Jev, rendered dashboard labels, hash binding on the same row metadata, and chart re-verification at dispatch.
  let approvedNowMs = preOpenMs;
  let hApproved!: ReturnType<typeof openSaxoLiveHarness>;
  const codexBars = makeBars(usOpenMs, 10, 9);
  const codexStandIn = createSaxoStandIn({
    accountKey: TEST_ACCOUNT,
    clientKey: TEST_CLIENT,
    accountSubType: 'UKISA',
    currency: 'GBP',
    cashBalance: 1_000,
    quotes: { 211: { ask: 10, bid: 9.99, lastTraded: 10, delayedByMinutes: 0 } },
    candles: { 211: { 1440: codexBars.daily, 5: codexBars.fiveMin } },
    now: () => approvedNowMs,
    onRequest: req => {
      if (req.path === '/trade/v1/infoprices/list' && req.query.AssetType === 'FxSpot') {
        return { status: 200, body: { Data: [{ Uic: 31, AssetType: 'FxSpot', Quote: { Ask: 1.2702, Bid: 1.2698, Mid: 1.27, DelayedByMinutes: 0 }, PriceInfoDetails: { LastTraded: 1.27 } }] } };
      }
      return undefined;
    },
  });
  const codexOrigin = await codexStandIn.start();
  t.after(() => codexStandIn.close());
  hApproved = openSaxoLiveHarness({
    standInOrigin: codexOrigin, nowMs: () => approvedNowMs, armRealOrders: true, plannerMode: 'codex',
    schedule: { mode: 'every-check' }, stocks: [{ symbol: 'AAPL', market: 'US' }], liveBuySource: 'approved-plan',
  });
  t.after(() => hApproved.close());
  hApproved.plannerStore.savePlan(preOpenCodexDraftPlan('AAPL', 'Buy', 'us', preOpenMs));
  const reviewBeforeOpen = hApproved.service.getState().plans.liveReview?.us;
  assert.ok(reviewBeforeOpen, 'Pre-open Codex draft surfaces for desktop review');
  assert.equal(hApproved.service.approveSessionPlan('us', reviewBeforeOpen!.id), true);

  approvedNowMs = usOpenMs;
  await hApproved.service.tick();
  const approvedState = hApproved.service.getState();
  assert.equal(approvedState.status.liveBuySource, 'approved-plan');
  assert.equal(approvedState.aiPausedFor, null);
  assert.ok(approvedState.plans.us !== null);
  const firstPending = hApproved.realStore.pending(new Date(usOpenMs));
  assert.equal(firstPending.length, 1, 'Approved Codex plan passed deterministic checks without Jev screen');
  assert.match(firstPending[0].decision ?? '', new RegExp(`via plan:${reviewBeforeOpen!.id}$`));

  const approvedDash = createDashboardServer(hApproved.service, { environment: 'real', broker: 'saxo' });
  const dashAddr = await approvedDash.listen(0);
  t.after(() => approvedDash.close());
  const dashScript = /<script>([\s\S]*?)<\/script>/.exec(await (await fetch(dashAddr.url)).text())?.[1];
  assert.ok(dashScript);
  const elements = new Map<string, { dataset: object; addEventListener: () => void; innerHTML: string; textContent: string }>();
  const document = {
    getElementById(id: string) {
      if (!elements.has(id)) elements.set(id, { dataset: {}, addEventListener() {}, innerHTML: '', textContent: '' });
      return elements.get(id);
    },
  };
  await runInNewContext(`${dashScript}\nrefresh()`, { document, fetch: (path: string) => fetch(new URL(path, dashAddr.url)), setInterval() {} });
  const renderedRows = elements.get('approvals-container')!.innerHTML;
  assert.ok(renderedRows.includes(`Buy on approved plan <span class="mono">${reviewBeforeOpen!.id.slice(0, 12)}</span>`), renderedRows);
  assert.ok(!renderedRows.includes('Buy on signal'), renderedRows);
  assert.match(elements.get('status-line')!.textContent, /^Buy source: approved session plan \|/);
  assert.match(elements.get('limits-container')!.innerHTML, /2% \/ 4%/);
  assert.ok(!elements.get('limits-container')!.innerHTML.includes('Signed ATR rules'));

  // C-replace: modifying the saved draft JSON while keeping identical row metadata (seq, day, market, trigger, mode, generated_at)
  // changes the SHA-256 plan id, so an approval granted for draft 1 is no longer valid and sends nothing.
  const firstToken = approvedState.real!.approvals.find(a => a.id === firstPending[0].id)?.token;
  assert.ok(firstToken);
  assert.equal(hApproved.service.decideApproval!(firstPending[0].id, firstToken!, true, 'test-replace').ok, true);
  const changedDraft = preOpenCodexDraftPlan('AAPL', 'Buy', 'us', preOpenMs);
  changedDraft.stocks.AAPL.conviction = 0.5;
  const planDb = new DatabaseSync(join(hApproved.dir, 'planner.sqlite'));
  planDb.prepare('UPDATE session_plans SET data = ? WHERE seq = 1').run(JSON.stringify(changedDraft));
  planDb.close();
  await hApproved.service.tick();
  await hApproved.service.flush();
  assert.notEqual(hApproved.service.getState().plans.liveReview?.us?.status, 'approved');
  assert.notEqual(hApproved.service.getState().plans.liveReview?.us?.id, reviewBeforeOpen!.id);
  assert.equal(hApproved.journal.recent(10).length, 0, 'Changed draft leaves zero journal intents');
  assert.equal(codexStandIn.state.requests.filter(r => r.method === 'POST' && r.path === '/trade/v2/orders').length, 0, 'Changed draft sends zero POST orders');

  // C-dispatch: if an approved draft's chart condition vanishes during precheck before POST /trade/v2/orders, ApprovedPlanBuy.verify() stops dispatch.
  let precheckNowMs = preOpenMs;
  let precheckDropsChart = false;
  let hPrecheck!: ReturnType<typeof openSaxoLiveHarness>;
  const precheckStandIn = createSaxoStandIn({
    accountKey: TEST_ACCOUNT,
    clientKey: TEST_CLIENT,
    accountSubType: 'UKISA',
    currency: 'GBP',
    cashBalance: 1_000,
    quotes: { 211: { ask: 10, bid: 9.99, lastTraded: 10, delayedByMinutes: 0 } },
    candles: { 211: { 1440: codexBars.daily, 5: codexBars.fiveMin } },
    now: () => precheckNowMs,
    onRequest: req => {
      if (req.path === '/trade/v1/infoprices/list' && req.query.AssetType === 'FxSpot') {
        return { status: 200, body: { Data: [{ Uic: 31, AssetType: 'FxSpot', Quote: { Ask: 1.2702, Bid: 1.2698, Mid: 1.27, DelayedByMinutes: 0 }, PriceInfoDetails: { LastTraded: 1.27 } }] } };
      }
      if (req.path === '/trade/v2/orders/precheck' && precheckDropsChart) {
        const atIso = new Date(precheckNowMs).toISOString();
        hPrecheck.marketStore.putRates([{ instrumentId: 211, ask: 5.01, bid: 4.99, lastExecution: 5, date: atIso }], atIso);
      }
      return undefined;
    },
  });
  const precheckOrigin = await precheckStandIn.start();
  t.after(() => precheckStandIn.close());
  hPrecheck = openSaxoLiveHarness({
    standInOrigin: precheckOrigin, nowMs: () => precheckNowMs, armRealOrders: true, plannerMode: 'codex',
    schedule: { mode: 'every-check' }, stocks: [{ symbol: 'AAPL', market: 'US' }], liveBuySource: 'approved-plan',
  });
  t.after(() => hPrecheck.close());
  hPrecheck.plannerStore.savePlan(preOpenCodexDraftPlan('AAPL', 'Buy', 'us', preOpenMs));
  const precheckReview = hPrecheck.service.getState().plans.liveReview?.us;
  assert.ok(precheckReview);
  assert.equal(hPrecheck.service.approveSessionPlan('us', precheckReview!.id), true);
  precheckNowMs = usOpenMs;
  await hPrecheck.service.tick();
  const precheckPending = hPrecheck.realStore.pending(new Date(usOpenMs));
  assert.equal(precheckPending.length, 1);
  const precheckToken = hPrecheck.service.getState().real!.approvals.find(a => a.id === precheckPending[0].id)?.token;
  assert.ok(precheckToken);
  precheckDropsChart = true;
  assert.equal(hPrecheck.service.decideApproval!(precheckPending[0].id, precheckToken!, true, 'test-chart-vanish').ok, true);
  await hPrecheck.service.tick();
  await hPrecheck.service.flush();
  assert.equal(precheckStandIn.state.requests.filter(r => r.method === 'POST' && r.path === '/trade/v2/orders').length, 0, 'Vanished chart signal sends zero POST orders');
  assert.ok(precheckStandIn.state.requests.some(r => r.path === '/trade/v2/orders/precheck'));
  assert.ok(
    hPrecheck.loopStore.events(20).some(e => e.kind === 'blocked' && /Live plan approval or chart condition changed before the buy/i.test(e.summary)),
    `Expected chart/plan dispatch refusal, got events: ${JSON.stringify(hPrecheck.loopStore.events(10))}`,
  );

  let legacyStrategyReads = 0;
  const legacyEntry = entryOf('breakout-saxo@1', 'a', { atrPeriod: 3, lookback: 5, trendPeriod: 0, stopAtr: 1, targetAtr: 2, maxHoldBars: 1 });
  for (const liveBuySource of [undefined, 'approved-plan'] as const) {
    const hLegacyAttempt = openSaxoLiveHarness({
      standInOrigin: origin,
      nowMs: () => usOpenMs,
      armRealOrders: true,
      plannerMode: 'codex',
      schedule: { mode: 'every-check' },
      stocks: [{ symbol: 'AAPL', market: 'US' }],
      ...(liveBuySource ? { liveBuySource } : {}),
      extraService: {
        approvedStrategies: () => { legacyStrategyReads++; return { strategies: [{ entry: legacyEntry, stage: 'pilot' }], problem: null }; },
      },
    });
    hLegacyAttempt.plannerStore.savePlan(preOpenCodexDraftPlan('AAPL', 'Buy', 'us', preOpenMs));
    await hLegacyAttempt.service.tick();
    assert.equal(legacyStrategyReads, 0, `Real Saxo (${liveBuySource ?? 'signed-strategy'}) never reads caller-supplied approvedStrategies`);
    assert.equal(hLegacyAttempt.realStore.pending(new Date(usOpenMs)).length, 0, 'No Real approval requested without verified signed files or approved draft');
    await hLegacyAttempt.close();
  }
  assert.equal(standIn.state.requests.filter(r => r.method === 'POST' && r.path === '/trade/v2/orders').length, 0);

  // Verify model fence + Claude refusal independently.
  const snap = buildSnapshot(hApproved.marketStore, { symbol: 'VOD.L', market: 'UK' }, new Date(LONDON_OPEN));
  assert.equal(isCodeOnlySnapshot(snap), true);
  await assert.rejects(() => runSessionPlan({ market: 'uk', trigger: 'manual', snapshots: [snap], config: { ...basePlanner, mode: 'providers' } }), /Saxo/i);
});

test('Spec saxo-live signed exits: due signed maxHoldBars close requests and executes cleanly under liveBuySource approved-plan', async t => {
  const usOpenMs = Date.parse('2026-12-07T14:45:00.000Z');
  const usBars = makeBars(usOpenMs, 8, 7);
  const exitEntry = entryOf('breakout-saxo-exit@1', 'b', { atrPeriod: 3, lookback: 5, trendPeriod: 0, stopAtr: 1, targetAtr: 2, maxHoldBars: 1 });
  const exitFiles = scratch(t);
  writeRegistry(exitFiles.registry, [exitEntry]);
  climb({ ladder: exitFiles.ladder }, [exitEntry], exitEntry.strategyId, 'pilot');
  let exitNowMs = usOpenMs;
  const exitStandIn = createSaxoStandIn({
    accountKey: TEST_ACCOUNT,
    clientKey: TEST_CLIENT,
    accountSubType: 'UKISA',
    currency: 'GBP',
    cashBalance: 1_000,
    quotes: { 211: { ask: 8, bid: 7.98, lastTraded: 8, delayedByMinutes: 0 } },
    candles: { 211: { 1440: usBars.daily, 5: usBars.fiveMin } },
    now: () => exitNowMs,
  });
  const exitOrigin = await exitStandIn.start();
  t.after(() => exitStandIn.close());
  const hExit = openSaxoLiveHarness({
    standInOrigin: exitOrigin,
    nowMs: () => exitNowMs,
    armRealOrders: true,
    plannerMode: 'codex',
    schedule: { mode: 'every-check' },
    stocks: [{ symbol: 'AAPL', market: 'US' }],
    liveBuySource: 'approved-plan',
    extraService: {
      signedStrategies: { registry: exitFiles.registry, ladder: exitFiles.ladder, publicKeyPem: () => KEYS.pub },
    },
  });
  t.after(() => hExit.close());
  const openedIntent = await hExit.journal.submitOpen(
    { open: (order, reqId) => hExit.broker.open(order, reqId) },
    { symbol: 'AAPL', instrument: 'saxo:211', units: 2, limitRate: 8, stopLossRate: 7, takeProfitRate: 10 },
  );
  assert.ok(openedIntent);
  hExit.journal.recordAttribution(openedIntent.id, { strategyId: attributedStrategy(exitEntry) });
  await hExit.journal.reconcile({
    portfolio: () => hExit.broker.portfolio(),
    lookupOpen: expected => hExit.broker.lookupOpen(expected),
    lookupClose: orderId => hExit.broker.lookupClose(orderId),
    closedPositions: since => hExit.broker.closedPositions(since),
  });
  assert.equal(exitStandIn.state.positions.length, 1);

  exitNowMs = Date.parse('2026-12-08T15:00:00.000Z');
  await hExit.service.tick();
  const exitApprovals = hExit.realStore.pending(new Date(exitNowMs));
  const closeApproval = exitApprovals.find(a => a.kind === 'close' && a.symbol === 'AAPL');
  assert.ok(closeApproval, 'Due signed strategy exit requested close approval without needing an approved session draft');

  const closeToken = hExit.service.getState().real!.approvals.find(a => a.id === closeApproval!.id)?.token;
  assert.ok(closeToken);
  const approveClose = hExit.service.decideApproval!(closeApproval!.id, closeToken, true, 'approve-signed-exit');
  assert.equal(approveClose.ok, true);
  await hExit.service.tick();
  await hExit.service.flush();
  assert.equal(exitStandIn.state.positions.length, 0, 'Approved due signed exit actually closed position on Saxo stand-in');
  const closeIntent = hExit.journal.recent(10).find(i => i.kind === 'close');
  assert.ok(closeIntent);
  assert.equal(hExit.journal.attributionOf(closeIntent!.id)?.exitReason, 'time');
});

test('Spec saxo-live CLI & recorded fixtures: rejects live start-engine and bare saxo:live, runs --stand-in --once and --fixtures --broker saxo', async t => {
  await assert.rejects(() => execFileAsync('node', ['scripts/saxo-live.ts']), (err: any) => err.code === 1 && /--stand-in/.test(err.stderr ?? ''));
  await assert.rejects(() => execFileAsync('node', ['scripts/start-engine.ts', '--broker', 'saxo', '--env', 'real']), (err: any) => err.code === 1);

  const defer = cleanupStack(t);
  const dir = mkdtempSync(join(tmpdir(), 'saxo-live-cli-'));
  defer(() => rmSync(dir, { recursive: true, force: true }));
  const lockPort = await freePort();
  const res = await execFileAsync('node', ['scripts/saxo-live.ts', '--stand-in', '--once', '--data', join(dir, 'standin-data'), '--port', '0', '--lock-port', String(lockPort)], { timeout: 20_000 });
  const summary = JSON.parse(res.stdout.trim().split('\n').at(-1)!);
  assert.equal(summary.venue, 'saxo');
  assert.equal(summary.accountMode, 'isa');
  assert.equal(summary.ordersArmed, false);
  assert.equal(summary.sessionStatus, 'active');

  // Recorded Saxo Live fixture path exercises quoteCosts, fxRate, lookupOpen, lookupClose, closedPositions, and saxo-live-recorded stamp.
  const fxPath = join(dir, 'fixtures.json');
  writeFileSync(fxPath, JSON.stringify({
    now: new Date(LONDON_OPEN).toISOString(),
    gbpUsd: 1.27,
    portfolio: { cashCents: 12700, heldOrders: [], positions: [], cashCurrency: 'GBP', cashAvailableNative: 100 },
    costs: { 'VOD.L': { charges: [{ kind: 'commission', amount: 0.04, currency: 'GBP' }, { kind: 'stampDuty', amount: 0.16, currency: 'GBP' }, { kind: 'spread', amount: 0.02, currency: 'GBP' }], estimatedCashRequired: 25, estimatedCashRequiredCurrency: 'GBP' } },
    openLookups: { '90001': { state: 'filled', orderId: 90001, positionId: 77701, fill: { price: 70, units: 1, at: new Date(LONDON_OPEN).toISOString(), conversionRate: 0.0127, feesUsd: 0.05 } } },
    closeLookups: { '90002': { state: 'filled', positionId: 77701, fill: { price: 71, units: 1, at: new Date(LONDON_OPEN + 60_000).toISOString(), conversionRate: 0.0127, feesUsd: 0.05 } } },
    closedPositions: [{ positionId: 77701, instrumentId: 2568, units: 1, closeRate: 71, closedAt: new Date(LONDON_OPEN + 60_000).toISOString(), netProfitUsd: 1.2, feesUsd: 0.1, exit: 'other' }],
  }));
  const recDir = join(dir, 'recorded-data');
  const recLock = await freePort();
  const recRt = await createRuntime({
    environment: 'real', broker: 'saxo', dataDir: recDir,
    riskConfigPath: DEFAULT_SAXO_LIVE_CONFIG_PATH, plannerConfigPath: DEFAULT_PLANNER_CONFIG_PATH, llmConfigPath: DEFAULT_LLM_CONFIG_PATH, scheduleConfigPath: DEFAULT_SAXO_LIVE_SCHEDULE_CONFIG_PATH,
    fixturesPath: fxPath, machineLockPort: recLock, saxo: { accountMode: 'isa' },
  });
  defer(() => recRt.close());
  assert.equal(storeOwner(join(recDir, 'orders.sqlite')), 'saxo-live-recorded');
  const qc = await recRt.broker.quoteCosts!({ symbol: 'VOD.L', instrument: 'saxo:2568', units: 1, limitRate: 70, stopLossRate: 68, takeProfitRate: 73 });
  assert.equal(qc.estimatedCashRequired, 25);
  assert.equal((await recRt.broker.lookupOpen({ orderId: 90001, instrument: 'saxo:2568' })).state, 'filled');
  assert.equal((await recRt.broker.lookupClose(90002)).state, 'filled');
  assert.equal((await recRt.broker.closedPositions('2026-12-07T00:00:00.000Z'))[0].instrument, 'saxo:2568');
});

test('Spec saxo-live stand-in offline boundary: armed stand-in does not invoke live codex CLI doubles on PATH and uses only injected offline drafter', async t => {
  const defer = cleanupStack(t);
  const dir = mkdtempSync(join(tmpdir(), 'saxo-live-offline-draft-'));
  defer(() => rmSync(dir, { recursive: true, force: true }));
  const markerPath = join(dir, 'codex-invoked.log');
  writeFileSync(join(dir, 'planner.json'), JSON.stringify({
    ...loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH),
    mode: 'providers',
    fallbackToJev: false,
  }));
  const rawLlm = JSON.parse(readFileSync(DEFAULT_LLM_CONFIG_PATH, 'utf8')) as { allowFableModels: boolean; endpoints: object; roles: Record<string, Record<string, unknown>> };
  writeFileSync(join(dir, 'llm.json'), JSON.stringify({
    ...rawLlm,
    roles: {
      ...rawLlm.roles,
      analyst: { provider: 'codex-cli', model: 'gpt-6-luna', effort: 'medium', maxOutputTokens: 4096 },
      researcher: { provider: 'codex-cli', model: 'gpt-6-luna', effort: 'medium', maxOutputTokens: 4096 },
      manager: { provider: 'codex-cli', model: 'gpt-6-luna', effort: 'medium', maxOutputTokens: 4096 },
    },
  }));
  const fakeCodexDir = mkdtempSync(join(tmpdir(), 'fake-codex-bin-'));
  defer(() => rmSync(fakeCodexDir, { recursive: true, force: true }));
  const fakeCodex = join(fakeCodexDir, 'codex');
  writeFileSync(fakeCodex, `#!/bin/sh\necho invoked >> ${JSON.stringify(markerPath)}\nexit 1\n`);
  chmodSync(fakeCodex, 0o755);
  mkdirSync(join(fakeCodexDir, 'node_modules', '@openai', 'codex', 'bin'), { recursive: true });
  writeFileSync(join(fakeCodexDir, 'codex.cmd'), '@echo off\r\nexit /b 1\r\n');
  writeFileSync(
    join(fakeCodexDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
    `require('node:fs').appendFileSync(${JSON.stringify(markerPath)}, 'invoked\\n'); process.exit(1);\n`,
  );
  const prevPath = process.env.PATH ?? '';
  process.env.PATH = fakeCodexDir;
  defer(() => { process.env.PATH = prevPath; });

  const preOpenMs = Date.parse('2026-12-07T14:15:00.000Z');
  const standIn = createSaxoStandIn({
    accountKey: TEST_ACCOUNT,
    clientKey: TEST_CLIENT,
    accountSubType: 'UKISA',
    currency: 'GBP',
    cashBalance: 1_000,
    now: () => preOpenMs,
  });
  const standInOrigin = await standIn.start();
  defer(() => standIn.close());
  const oauth = createSaxoOAuthStandIn({ appKey: 'standin-saxo-live-app-key', tokenPrefix: 'live' });
  const oauthOrigin = await oauth.start();
  defer(() => oauth.close());
  const Entry = memoryEntry();
  storeSaxoAppKey(Entry, 'live', 'standin-saxo-live-app-key');
  storeSaxoAppKey(Entry, 'sim', 'standin-saxo-sim-app-key');

  const clock = { now: () => preOpenMs, sleep: async () => {} };
  const rtNoDrafter = await createRuntime({
    environment: 'real',
    broker: 'saxo',
    dataDir: join(dir, 'data-default'),
    riskConfigPath: DEFAULT_SAXO_LIVE_CONFIG_PATH,
    plannerConfigPath: join(dir, 'planner.json'),
    llmConfigPath: join(dir, 'llm.json'),
    scheduleConfigPath: DEFAULT_SAXO_LIVE_SCHEDULE_CONFIG_PATH,
    armRealOrders: true,
    machineLockPort: await freePort(),
    saxo: {
      accountMode: 'isa',
      accountKey: TEST_ACCOUNT,
      clientKey: TEST_CLIENT,
      entry: Entry,
      standInOrigin,
      oauthOrigin,
      sessionGuard: createFileSessionGuard('live', join(dir, 'guard-1')),
      present: url => { void fetch(url).catch(() => undefined); },
      clock,
    },
  });
  // Registered before the first await, so a failure closes the runtime's SQLite files before the folder's
  // removal; close() answers the same promise again after the test's own close below.
  defer(() => rtNoDrafter.close());
  await rtNoDrafter.saxoSession!.signIn();
  await rtNoDrafter.saxoSession!.confirm();
  await rtNoDrafter.service.tick();
  await rtNoDrafter.service.flush();
  assert.equal(rtNoDrafter.now(), preOpenMs, 'Runtime now() uses effective stand-in test clock');
  assert.equal(rtNoDrafter.service.getState().aiPausedFor, null);
  assert.equal(rtNoDrafter.service.getState().plans.liveReview?.us ?? null, null);
  await rtNoDrafter.close();
  assert.throws(() => readFileSync(markerPath, 'utf8'), /ENOENT/, 'Inert codex double on isolated PATH must not be invoked');

  let offlineDraftCalls = 0;
  const rtOfflineDouble = await createRuntime({
    environment: 'real',
    broker: 'saxo',
    dataDir: join(dir, 'data-double'),
    riskConfigPath: DEFAULT_SAXO_LIVE_CONFIG_PATH,
    plannerConfigPath: join(dir, 'planner.json'),
    llmConfigPath: join(dir, 'llm.json'),
    scheduleConfigPath: DEFAULT_SAXO_LIVE_SCHEDULE_CONFIG_PATH,
    armRealOrders: true,
    machineLockPort: await freePort(),
    saxo: {
      accountMode: 'isa',
      accountKey: TEST_ACCOUNT,
      clientKey: TEST_CLIENT,
      entry: Entry,
      standInOrigin,
      oauthOrigin,
      sessionGuard: createFileSessionGuard('live', join(dir, 'guard-2')),
      present: url => { void fetch(url).catch(() => undefined); },
      clock,
      runLivePlanner: async ({ market }) => {
        offlineDraftCalls++;
        return preOpenCodexDraftPlan('AAPL', 'Buy', market, preOpenMs);
      },
    },
  });
  defer(() => rtOfflineDouble.close());
  await rtOfflineDouble.saxoSession!.signIn();
  await rtOfflineDouble.saxoSession!.confirm();
  await rtOfflineDouble.service.tick();
  await rtOfflineDouble.service.flush();
  assert.equal(offlineDraftCalls, 1, 'Stand-in runtime calls only the explicit offline drafter double');
  assert.ok(rtOfflineDouble.service.getState().plans.liveReview?.us, 'Offline double draft surfaces for pre-open review');
  await rtOfflineDouble.close();
  assert.throws(() => readFileSync(markerPath, 'utf8'), /ENOENT/);
});
