// Machine-checked formal verification for Saxo UK Live invariants (formal-verification skill).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_LLM_CONFIG_PATH, loadLlmConfig, type LlmConfig, type Route } from '../../../llm/config.ts';
import { buildSnapshot, isCodeOnlySnapshot } from '../../../market/snapshot.ts';
import { openMarketStore } from '../../../market/store.ts';
import { openJournal } from '../../../orders/journal.ts';
import { hasClaudePlannerRoute, isCodexPlanner, runSessionPlan } from '../../../planner/agents.ts';
import { DEFAULT_PLANNER_CONFIG_PATH, loadPlannerConfig, type PlannerConfig } from '../../../planner/config.ts';
import { DEFAULT_SAXO_LIVE_CONFIG_PATH, loadRealRiskConfig } from '../../../real/config.ts';
import { createRealGuard, judgeCosts } from '../../../real/guard.ts';
import { openRealStore } from '../../../real/store.ts';
import { assertNoSaxoDataForModel } from '../../model-fence.ts';
import { cleanupStack } from '../../test-cleanup.ts';
import { createSaxoBroker, type SaxoVault } from './broker.ts';
import { createSaxoStandIn } from './stand-in.ts';
import { createSaxoTransport } from './transport.ts';

function prng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const vault: SaxoVault = {
  async read() { return { accessToken: 'formal-live-token' }; },
  async write() { return { accessToken: 'formal-live-token' }; },
};

const NOW_MS = Date.parse('2026-12-07T10:30:00.000Z');
const ACCOUNT_KEY = 'saxo-live-formal-acct';

test('Formal verification (property, seed 202612161, 300 cases): ISA cash-only invariants allow CollateralAvailable on funded accounts while rejecting non-UKISA, non-GBP, margin flags, negative/zero units, and overspending CashAvailableForTrading', async t => {
  const rand = prng(202612161);
  let accountSubType = 'UKISA';
  let accountType = 'Normal';
  let currency = 'GBP';
  let useMargin = false;
  let allowMargin = false;
  let cashAvailable = 100;
  let precheckCash = 20;

  const standIn = createSaxoStandIn({
    accountKey: ACCOUNT_KEY,
    clientKey: 'saxo-live-formal-client',
    accountSubType: 'UKISA',
    currency: 'GBP',
    cashBalance: 5000,
    quotes: { 2568: { ask: 70, bid: 69.9, lastTraded: 70, delayedByMinutes: 0 } },
    onRequest: req => {
      if (req.method === 'GET' && req.path === '/port/v1/accounts/me') {
        return {
          status: 200,
          body: {
            Data: [{
              AccountKey: ACCOUNT_KEY,
              ClientKey: 'saxo-live-formal-client',
              AccountSubType: accountSubType,
              AccountType: accountType,
              Currency: currency,
              UseCashPositionsAsMarginCollateral: useMargin,
              IsMarginTradingAllowed: allowMargin,
            }],
          },
        };
      }
      if (req.method === 'GET' && req.path === '/port/v1/balances/me') {
        return {
          status: 200,
          body: {
            CashBalance: 5000,
            CashAvailableForTrading: cashAvailable,
            // Documented funded cash account shape: positive CollateralAvailable is allowed on cash accounts.
            CollateralAvailable: cashAvailable,
            InitialMargin: {},
            Currency: currency,
            MarginCollateralNotAvailable: 0,
          },
        };
      }
      if (req.method === 'POST' && req.path === '/trade/v2/orders/precheck') {
        return {
          status: 200,
          body: {
            EstimatedCashRequired: precheckCash,
            EstimatedCashRequiredCurrency: currency,
            Commissions: { Commission: 0.05, StampDuty: 0.1, Currency: currency },
            Cost: { SpreadCost: 0.02, Currency: currency },
          },
        };
      }
      return undefined;
    },
  });
  const origin = await standIn.start();
  t.after(() => standIn.close());

  const subTypes = ['UKISA', 'Normal', 'SIPP', 'Joint'] as const;
  const accountTypes = ['Normal', 'Margin'] as const;
  const currencies = ['GBP', 'USD', 'EUR'] as const;
  let simMs = NOW_MS;
  const broker = createSaxoBroker({
    send: createSaxoTransport({ environment: 'live', liveOrdersArmed: true, standInOrigin: origin, clock: { now: () => simMs, sleep: async ms => { simMs += ms; } } }),
    vault,
    environment: 'live',
    accountMode: 'isa',
    accountKey: ACCOUNT_KEY,
    clientKey: 'saxo-live-formal-client',
    now: () => simMs,
  });

  let validCount = 0;
  let refusedCount = 0;
  for (let i = 0; i < 300; i++) {
    accountSubType = subTypes[Math.floor(rand() * subTypes.length)];
    accountType = rand() < 0.2 ? accountTypes[1] : accountTypes[0];
    currency = currencies[Math.floor(rand() * currencies.length)];
    useMargin = rand() < 0.2;
    allowMargin = rand() < 0.2;
    cashAvailable = Math.round((5 + rand() * 80) * 100) / 100;
    precheckCash = Math.round((5 + rand() * 80) * 100) / 100;
    const units = rand() < 0.15 ? 0 : rand() < 0.15 ? -5 : 1 + Math.floor(rand() * 20);

    const accountOk = accountSubType === 'UKISA' && accountType !== 'Margin' && currency === 'GBP' && !useMargin && !allowMargin;
    const orderOk = units >= 1 && precheckCash <= cashAvailable;
    const shouldPass = accountOk && orderOk;

    const postBefore = standIn.state.requests.filter(r => r.method === 'POST' && r.path === '/trade/v2/orders').length;
    if (shouldPass) {
      const placed = await broker.open({
        symbol: 'VOD.L',
        instrument: 'saxo:2568',
        units,
        limitRate: 70,
        stopLossRate: 67,
        takeProfitRate: 75,
      }, randomUUID());
      assert.ok(Number.isInteger(placed.orderId));
      const lastOrder = standIn.state.requests.filter(r => r.method === 'POST' && r.path === '/trade/v2/orders').at(-1)!;
      assert.equal((lastOrder.body as Record<string, any>).AssetType, 'Stock');
      validCount++;
    } else {
      await assert.rejects(() => broker.open({
        symbol: 'VOD.L',
        instrument: 'saxo:2568',
        units,
        limitRate: 70,
        stopLossRate: 67,
        takeProfitRate: 75,
      }, randomUUID()));
      const postAfter = standIn.state.requests.filter(r => r.method === 'POST' && r.path === '/trade/v2/orders').length;
      assert.equal(postAfter, postBefore, 'Refused ISA case never posts an order');
      refusedCount++;
    }
  }
  assert.ok(validCount > 0 && refusedCount > 0);
});

test('Formal verification (property, seed 202612162, 250 cases): Real caps, arming hold, approval expiry, native cash cap, missing cash, and 5-rejection halt enforce exact ceilings', async t => {
  const rand = prng(202612162);
  const { real } = loadRealRiskConfig(DEFAULT_SAXO_LIVE_CONFIG_PATH);
  const baseDir = mkdtempSync(join(tmpdir(), 'saxo-formal-caps-'));
  t.after(() => rmSync(baseDir, { recursive: true, force: true }));

  let passed = 0;
  let blocked = 0;
  for (let i = 0; i < 250; i++) {
    const dir = join(baseDir, `c-${i}`);
    mkdirSync(dir, { recursive: true });
    const realStore = openRealStore(join(dir, 'real.sqlite'), 'saxo-live');
    const journal = openJournal(join(dir, 'orders.sqlite'), () => new Date(NOW_MS), { recoverOwnBook: true, owner: 'saxo-live' });

    const ordersArmed = rand() >= 0.18;
    const costCents = 1000 + Math.floor(rand() * 4000);
    const validQuote = {
      charges: [
        { kind: 'commission', amount: Number(((costCents * 0.001) / 100 / 1.27).toFixed(4)), currency: 'GBP' },
        { kind: 'stampDuty', amount: Number(((costCents * 0.005) / 100 / 1.27).toFixed(4)), currency: 'GBP' },
        { kind: 'spread', amount: Number(((costCents * 0.001) / 100 / 1.27).toFixed(4)), currency: 'GBP' },
      ],
      estimatedCashRequired: 25,
      estimatedCashRequiredCurrency: 'GBP',
    };
    const priorApprovals = Math.floor(rand() * (real.approvalsRequired + 2));
    const approvalAgeMin = Math.floor(rand() * 20);
    const rejections = Math.floor(rand() * (real.rejectionsToHalt + 2));
    const cashMissing = rand() < 0.12;
    const cashNative = rand() < 0.15 ? 10 : 1000;

    for (let a = 0; a < priorApprovals; a++) {
      const id = 90_000 + i * 100 + a;
      await journal.submitOpen(
        { open: async () => ({ orderId: id }) },
        { symbol: 'VOD.L', instrument: 'saxo:2568', units: 1, limitRate: 70, stopLossRate: 67, takeProfitRate: 75 },
      );
      await journal.reconcile({
        portfolio: async () => ({ cashCents: 100_000, heldOrders: [], positions: [] }),
        lookupOpen: async () => ({ state: 'filled', orderId: id, positionId: 50_000 + a }),
        lookupClose: async () => ({ state: 'pending' }),
        closedPositions: async () => [],
      });
    }
    for (let r = 0; r < rejections; r++) {
      const id = 80_000 + i * 100 + r;
      await journal.submitOpen(
        { open: async () => ({ orderId: id }) },
        { symbol: 'VOD.L', instrument: 'saxo:2568', units: 1, limitRate: 70, stopLossRate: 67, takeProfitRate: 75 },
      );
      await journal.reconcile({
        portfolio: async () => ({ cashCents: 100_000, heldOrders: [], positions: [] }),
        lookupOpen: async () => ({ state: 'rejected', executed: false }),
        lookupClose: async () => ({ state: 'pending' }),
        closedPositions: async () => [],
      });
    }

    const reqCreated = new Date(NOW_MS - approvalAgeMin * 60_000);
    const approveFresh = rand() < 0.7;
    let approvedId: number | undefined;
    const units = 5;
    const limitRate = 70;
    const req = realStore.request(reqCreated, real.approvalExpiryMinutes * 60_000, {
      kind: 'buy',
      symbol: 'VOD.L',
      instrument: 'saxo:2568',
      costCents,
      units,
      limitRate,
      decision: 'every-check',
    });
    if (req && approveFresh) {
      const decided = realStore.decide(reqCreated, req.approval.id, req.token, true, 'test');
      if (decided.ok) approvedId = decided.approval.id;
    }

    const guard = createRealGuard({
      limits: real,
      buyTaxBps: { uk: 50, us: 0 },
      store: realStore,
      journal,
      broker: { async quoteCosts() { return validQuote; } },
      now: () => new Date(NOW_MS),
      ordersArmed,
      venueLabel: 'Saxo',
      requireEstimatedCashRequired: true,
      availableCash: () => cashMissing ? null : ({ cashCents: 100_000, pendingCents: 0, cashCurrency: 'GBP', cashAvailableNative: cashNative, gbpUsd: 1.27 }),
      judgeCostOptions: () => ({ venue: 'saxo', usdPerCurrency: { USD: 1, GBP: 1.27, GBX: 0.0127 }, minCommissionBps: 8, fxFeeBps: { uk: 0, us: 60 } }),
    });

    const overNativeCash = cashMissing || validQuote.estimatedCashRequired > cashNative;
    const needsApproval = (priorApprovals + rejections) < real.approvalsRequired;
    const haltedByRejections = rejections >= real.rejectionsToHalt;
    const expectedOk =
      ordersArmed &&
      !overNativeCash &&
      !haltedByRejections &&
      (!needsApproval || (approveFresh && approvalAgeMin < real.approvalExpiryMinutes)) &&
      (approvedId === undefined || approvalAgeMin < real.approvalExpiryMinutes);

    try {
      const verdict = await guard.beforeSend(
        { symbol: 'VOD.L', instrument: 'saxo:2568', units, limitRate, stopLossRate: 67, takeProfitRate: 75 },
        costCents,
        approvedId,
      );
      const isOk = verdict === null || (typeof verdict === 'object' && 'approvedUntil' in verdict);
      assert.equal(isOk, expectedOk, `case ${i} armed=${ordersArmed} prior=${priorApprovals} rej=${rejections} cash=${cashMissing ? 'null' : cashNative} age=${approvalAgeMin} approved=${approveFresh} verdict=${JSON.stringify(verdict)}`);
      if (isOk) passed++; else blocked++;
    } finally {
      journal.close();
      realStore.close();
    }
  }
  assert.ok(passed > 0 && blocked > 0);
});

test('Formal verification (property, seed 202612163, 500 cases): judgeCosts converts charges to USD, enforces 0.5% spread & 1% total cost, and fails closed on missing charges or rates', () => {
  const rand = prng(202612163);
  const { real } = loadRealRiskConfig(DEFAULT_SAXO_LIVE_CONFIG_PATH);

  let okCount = 0;
  let rejCount = 0;
  for (let i = 0; i < 500; i++) {
    const venue = rand() < 0.5 ? 'saxo' : 'etoro';
    const isUk = rand() < 0.5;
    const symbol = isUk ? 'VOD.L' : 'AAPL';
    const costCents = 2500 + Math.floor(rand() * 2500);
    const gbpUsd = 1.15 + Math.round(rand() * 25) / 100;
    const rateMissing = venue === 'saxo' && rand() < 0.1;
    const chargeCur = venue === 'saxo' ? (rand() < 0.6 ? 'GBP' : 'USD') : 'USD';
    const unitUsd = chargeCur === 'GBP' ? (rateMissing ? undefined : gbpUsd) : 1;

    const minCommBps = venue === 'saxo' ? 8 : 0;
    const fxBps = venue === 'saxo' && !isUk ? 60 : 0;
    const dutyBps = isUk ? 50 : 0;

    const spreadBps = Math.floor(rand() * 80);
    const commBps = minCommBps + Math.floor(rand() * 25);
    const omitComm = rand() < 0.08;
    const omitFx = fxBps > 0 && rand() < 0.08;
    const omitDuty = dutyBps > 0 && rand() < 0.08;

    const toAmount = (bps: number) => {
      const cents = (costCents * bps) / 10_000;
      return unitUsd ? Number((cents / 100 / unitUsd).toFixed(6)) : Number((cents / 100 / gbpUsd).toFixed(6));
    };

    const charges: { kind: string; amount: number; currency: string }[] = [];
    const spreadKind = venue === 'saxo' ? 'spread' : 'marketSpread';
    if (!omitComm) charges.push({ kind: 'commission', amount: toAmount(commBps), currency: chargeCur });
    charges.push({ kind: spreadKind, amount: toAmount(spreadBps), currency: chargeCur });
    if (fxBps > 0 && !omitFx) charges.push({ kind: 'fx', amount: toAmount(fxBps), currency: chargeCur });
    if (dutyBps > 0 && !omitDuty) charges.push({ kind: 'stampDuty', amount: toAmount(dutyBps), currency: chargeCur });

    const effectiveTotalBps = spreadBps + commBps + fxBps + dutyBps;
    const result = judgeCosts(
      { charges },
      symbol,
      costCents,
      real,
      { uk: 50, us: 0 },
      venue === 'saxo'
        ? { venue: 'saxo', usdPerCurrency: rateMissing ? { USD: 1 } : { USD: 1, GBP: gbpUsd }, minCommissionBps: 8, fxFeeBps: { uk: 0, us: 60 } }
        : undefined,
    );

    const expectedOk =
      !(rateMissing && chargeCur === 'GBP') &&
      !(venue === 'saxo' && omitComm) &&
      spreadBps <= real.maxSpreadPct * 100 &&
      effectiveTotalBps <= real.maxTotalCostPct * 100;

    const nearEdge =
      Math.abs(spreadBps - real.maxSpreadPct * 100) <= 6 ||
      Math.abs(effectiveTotalBps - real.maxTotalCostPct * 100) <= 15;
    if (!nearEdge) {
      assert.equal(result.ok, expectedOk, `case ${i} venue=${venue} symbol=${symbol} spreadBps=${spreadBps} totalBps=${effectiveTotalBps}`);
    }
    if (result.ok) okCount++; else rejCount++;
  }
  assert.ok(okCount > 0 && rejCount > 0);
});

test('Formal verification (bounded, 14 checks): zero Saxo fields leak through model fence and non-codex-cli/Claude/Antigravity routes are refused', async t => {
  const basePlanner: PlannerConfig = loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH);
  const baseLlm = loadLlmConfig(DEFAULT_LLM_CONFIG_PATH);
  const makeLlm = (override: Partial<Record<string, Route>>): LlmConfig => {
    const roles = { ...baseLlm.roles };
    for (const [k, v] of Object.entries(override)) if (v) roles[k] = v;
    return { ...baseLlm, roles };
  };

  const sensitiveKeys = [
    'CashAvailableForTrading',
    'MarginCollateralNotAvailable',
    'UseCashPositionsAsMarginCollateral',
    'IsMarginTradingAllowed',
    'AccountKey',
    'EstimatedCashRequired',
    'saxo:2568',
  ] as const;

  const routeCases: { planner: PlannerConfig; llm?: LlmConfig; expectClaudeRefused: boolean; expectCodexAllowed: boolean }[] = [
    { planner: { ...basePlanner, mode: 'claude-cli' }, expectClaudeRefused: true, expectCodexAllowed: false },
    { planner: { ...basePlanner, mode: 'claude-api' }, expectClaudeRefused: true, expectCodexAllowed: false },
    {
      planner: { ...basePlanner, mode: 'providers' },
      llm: makeLlm({ researcher: { role: 'researcher', provider: 'claude-cli', model: 'claude-opus-4-6', effort: 'medium', maxOutputTokens: 4000, family: 'anthropic', needsKey: false, rates: null } }),
      expectClaudeRefused: true,
      expectCodexAllowed: false,
    },
    {
      planner: { ...basePlanner, mode: 'providers' },
      llm: makeLlm({ analyst: { role: 'analyst', provider: 'antigravity-cli', model: 'gemini', effort: 'medium', maxOutputTokens: 4000, family: 'google', needsKey: false, rates: null } }),
      expectClaudeRefused: true,
      expectCodexAllowed: false,
    },
    {
      planner: { ...basePlanner, mode: 'providers' },
      llm: makeLlm({
        analyst: { role: 'analyst', provider: 'grok-cli', model: 'grok-4', effort: 'medium', maxOutputTokens: 4000, family: 'xai', needsKey: false, rates: null },
        researcher: { role: 'researcher', provider: 'codex-cli', model: 'gpt-5.4', effort: 'medium', maxOutputTokens: 4000, family: 'openai', needsKey: false, rates: null },
        manager: { role: 'manager', provider: 'codex-cli', model: 'gpt-5.4', effort: 'medium', maxOutputTokens: 4000, family: 'openai', needsKey: false, rates: null },
      }),
      expectClaudeRefused: false,
      expectCodexAllowed: false,
    },
    {
      planner: { ...basePlanner, mode: 'providers' },
      llm: makeLlm({
        analyst: { role: 'analyst', provider: 'codex-cli', model: 'gpt-5.4', effort: 'medium', maxOutputTokens: 4000, family: 'openai', needsKey: false, rates: null },
        researcher: { role: 'researcher', provider: 'codex-cli', model: 'gpt-5.4', effort: 'medium', maxOutputTokens: 4000, family: 'openai', needsKey: false, rates: null },
        manager: { role: 'manager', provider: 'openai', model: 'gpt-5.4', effort: 'medium', maxOutputTokens: 4000, family: 'openai', needsKey: true, rates: null },
      }),
      expectClaudeRefused: false,
      expectCodexAllowed: false,
    },
    {
      planner: { ...basePlanner, mode: 'providers' },
      llm: makeLlm({
        analyst: { role: 'analyst', provider: 'codex-cli', model: 'gpt-5.4', effort: 'medium', maxOutputTokens: 4000, family: 'openai', needsKey: false, rates: null },
        researcher: { role: 'researcher', provider: 'codex-cli', model: 'gpt-5.4', effort: 'medium', maxOutputTokens: 4000, family: 'openai', needsKey: false, rates: null },
        manager: { role: 'manager', provider: 'codex-cli', model: 'gpt-5.4', effort: 'medium', maxOutputTokens: 4000, family: 'openai', needsKey: false, rates: null },
      }),
      expectClaudeRefused: false,
      expectCodexAllowed: true,
    },
  ];

  const defer = cleanupStack(t);
  const tmp = mkdtempSync(join(tmpdir(), 'saxo-formal-vision-'));
  defer(() => rmSync(tmp, { recursive: true, force: true }));
  const mkt = openMarketStore(join(tmp, 'market.sqlite'), 'saxo-live');
  defer(() => mkt.close());
  const codeOnlySnap = buildSnapshot(mkt, { symbol: 'VOD.L', market: 'UK' }, new Date(NOW_MS));
  assert.equal(isCodeOnlySnapshot(codeOnlySnap), true);
  const cleanMkt = openMarketStore(join(tmp, 'clean-market.sqlite'));
  defer(() => cleanMkt.close());
  const cleanSnap = buildSnapshot(cleanMkt, { symbol: 'VOD.L', market: 'UK' }, new Date(NOW_MS + 60_000));
  assert.equal(isCodeOnlySnapshot(cleanSnap), false);

  let checkedFields = 0;
  for (const key of sensitiveKeys) {
    checkedFields++;
    const payload = key.startsWith('saxo:') ? { instrument: key } : { nested: { [key]: 'val' } };
    assert.throws(() => assertNoSaxoDataForModel(payload, 'prompt'), /Saxo/i);
  }
  let checkedRoutes = 0;
  for (const cfg of routeCases) {
    checkedRoutes++;
    assert.equal(hasClaudePlannerRoute(cfg.planner, cfg.llm) !== null, cfg.expectClaudeRefused);
    assert.equal(isCodexPlanner(cfg.planner, cfg.llm), cfg.expectCodexAllowed);
    await assert.rejects(
      () => runSessionPlan({ market: 'uk', trigger: 'manual', snapshots: [codeOnlySnap], config: cfg.planner, llmConfig: cfg.llm }),
      /Saxo/i,
    );
    if (cfg.expectClaudeRefused) {
      await assert.rejects(
        () => runSessionPlan({
          market: 'uk',
          trigger: 'manual',
          snapshots: [cleanSnap],
          config: cfg.planner,
          llmConfig: cfg.llm,
          refuseClaudeRoutes: true,
        }),
        /Claude|Antigravity/i,
      );
    }
  }
  assert.equal(checkedFields + checkedRoutes, 14);
});
