// The slow planning lane from the command line: check the subscription CLIs' readiness, run a session plan
// (default claude-cli, or --mode claude-api / --mode providers / --mode jev-only), inspect today's plans, or check
// scheduled markets. Never places any order.
//   npm run plan -- status
//   npm run plan -- run --market us [--mode claude-cli|claude-api|providers|jev-only] [--trigger manual|scheduled|jev-escalation]
//   npm run plan -- show [--market uk|us]
//   npm run plan -- schedule
import { mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { Entry } from '../src/keyring.ts';
import { WATCHLIST } from '../src/watchlist.ts';
import { openMarketStore } from '../src/market/store.ts';
import { buildSnapshot } from '../src/market/snapshot.ts';
import { readFeedPolicy } from '../src/market/feed-policy.ts';
import { openFeedCopyRegistry } from '../src/market/feed-copy-registry.ts';
import { openFeedPlanReceipts } from '../src/market/feed-plan-receipts.ts';
import { openRegisteredTiingoStore } from '../src/market/tiingo-store.ts';
import { buildFeedSnapshot } from '../src/market/feed-snapshot.ts';
import { feedPlanningDue } from '../src/market/feed-plan-schedule.ts';
import { readDeploymentBinding, hasTiingoStorageBinding } from '../src/market/deployment-binding-store.ts';
import { requireFeedStorageEntitlement } from '../src/market/feed-storage-entitlement.ts';
import { readTiingoKey } from '../src/market/tiingo.ts';
import { TIINGO_PRODUCTS } from '../src/market/clearance.ts';
import type { FeedDataset } from '../src/market/clearance.ts';
import { acquireEngineLock } from '../src/loop/engine-lock.ts';
import { DEFAULT_CONFIG_PATH, loadRiskConfig } from '../src/risk/config.ts';
import { londonDate, openRiskStore } from '../src/risk/store.ts';
import { createSpendCap } from '../src/risk/spend.ts';
import { readAnthropicKey } from '../src/secrets.ts';
import { DEFAULT_PLANNER_CONFIG_PATH, loadPlannerConfig, PLANNER_MODES } from '../src/planner/config.ts';
import type { PlannerMode } from '../src/planner/config.ts';
import { claudeState, installedClaude } from '../src/planner/claude-cli.ts';
import { PLAN_CLIS } from '../src/planner/subscription-clis.ts';
import { openPlannerStore } from '../src/planner/store.ts';
import { runSessionPlan } from '../src/planner/agents.ts';
import { DEFAULT_LLM_CONFIG_PATH, loadLlmConfig } from '../src/llm/config.ts';
import { credentialKeyReader } from '../src/llm/keys.ts';
import { admitEscalation, dueScheduledMarkets } from '../src/planner/scheduler.ts';
import type { PlanTrigger } from '../src/planner/schema.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    data: { type: 'string', default: 'data' },
    config: { type: 'string', default: DEFAULT_PLANNER_CONFIG_PATH },
    'risk-config': { type: 'string', default: DEFAULT_CONFIG_PATH },
    'llm-config': { type: 'string', default: DEFAULT_LLM_CONFIG_PATH },
    'market-db': { type: 'string' },
    market: { type: 'string', default: 'us' },
    mode: { type: 'string' },
    trigger: { type: 'string', default: 'manual' },
    symbol: { type: 'string' },
    reason: { type: 'string', default: 'jev escalation' },
    now: { type: 'string' },
    'no-fallback': { type: 'boolean', default: false },
    'allow-jev-buys': { type: 'boolean' },
    'no-allow-jev-buys': { type: 'boolean' },
  },
});

const [command = 'status'] = positionals;
const now = values.now ? () => new Date(values.now!) : () => new Date();
if (values.now && !Number.isFinite(now().getTime())) throw new RangeError('--now must be an ISO time');

const config = loadPlannerConfig(values.config);
const riskConfig = loadRiskConfig(values['risk-config']);
if (values.mode) {
  if (!(PLANNER_MODES as readonly string[]).includes(values.mode)) {
    throw new RangeError(`--mode must be one of ${PLANNER_MODES.join(', ')}`);
  }
  config.mode = values.mode as PlannerMode;
}
if (values['no-fallback']) config.fallbackToJev = false;
if (values['allow-jev-buys']) config.jevFallbackCanPermitBuys = true;
if (values['no-allow-jev-buys']) config.jevFallbackCanPermitBuys = false;

const market = values.market.toLowerCase();
if (market !== 'uk' && market !== 'us') throw new RangeError('--market must be uk or us');
const trigger = values.trigger as PlanTrigger;
if (trigger !== 'manual' && trigger !== 'scheduled' && trigger !== 'jev-escalation') {
  throw new RangeError('--trigger must be manual, scheduled, or jev-escalation');
}

mkdirSync(values.data, { recursive: true });
const lock = acquireEngineLock(values.data);
try {
const feedPolicy = readFeedPolicy(values.data);
if (feedPolicy.source === 'tiingo') {
  if (!hasTiingoStorageBinding(values.data)) throw new Error('Tiingo durable storage entitlement is not recorded');
  requireFeedStorageEntitlement(values.data, readTiingoKey(Entry));
  if (command === 'status' || command === 'schedule') {
    const registry = openFeedCopyRegistry(values.data);
    let hasPlan = false;
    if (!registry.isDisabled() && feedPolicy.generation) {
      const feedPlans = openPlannerStore(registry.registerSqlite('planner.sqlite'), openFeedPlanReceipts(registry));
      try {
        const symbols = WATCHLIST.filter(stock => stock.market === 'US').map(stock => stock.symbol);
        hasPlan = !!feedPlans.latestFeedPlanEntry(londonDate(now()), feedPolicy.generation, symbols, now().toISOString(), 'scheduled');
      } finally { feedPlans.close(); }
    }
    console.log(JSON.stringify({ source: 'tiingo', mode: config.mode, hasPlan, usDue: !registry.isDisabled() && !hasPlan && feedPlanningDue(config, now()), ukDue: false }));
  } else if (command === 'run' || command === 'show') {
    if (market !== 'us') throw new Error('Licensed feed planning supports US stocks only');
    if (values['market-db']) throw new Error('Licensed feed planning does not read a broker market database');
    {
      const current = readFeedPolicy(values.data);
      if (current.source !== 'tiingo' || !current.generation || current.generation !== feedPolicy.generation) throw new Error('Feed policy changed; retry after reviewing the current policy');
      const registry = openFeedCopyRegistry(values.data);
      if (registry.isDisabled()) throw new Error('Licensed feed copies are disabled after purge');
      const feed = openRegisteredTiingoStore(registry);
      let feedPlans: ReturnType<typeof openPlannerStore> | null = null;
      try {
        feedPlans = openPlannerStore(registry.registerSqlite('planner.sqlite'), openFeedPlanReceipts(registry));
        let plan;
        const sessionDay = londonDate(now());
        if (command === 'show') {
          plan = feedPlans.latestFeedPlanEntry(sessionDay, current.generation, [], now().toISOString())?.plan ?? null;
          if (!plan) { console.log('No source-matched US plan is saved.'); }
        } else {
          if (trigger === 'scheduled' && (values.symbol || !feedPlanningDue(config, now()) || feedPlans.latestFeedPlanEntry(sessionDay, current.generation, WATCHLIST.filter(stock => stock.market === 'US').map(stock => stock.symbol), now().toISOString(), 'scheduled'))) {
            throw new Error('Scheduled licensed US planning is not due');
          }
          const stocks = WATCHLIST.filter(stock => stock.market === 'US' && (!values.symbol || stock.symbol === values.symbol));
          if (!stocks.length) throw new Error('No watched US stocks matched');
          const at = now();
          const barEnd = new Date(Math.floor(at.getTime() / 300_000) * 300_000);
          const publicStore = openMarketStore(join(values.data, 'market.sqlite'));
          let snapshots: ReturnType<typeof buildFeedSnapshot>[];
          try { snapshots = stocks.map(stock => buildFeedSnapshot(feed, stock.symbol, at, barEnd, false, publicStore)); }
          finally { publicStore.close(); }
          if (snapshots.some(snapshot => !snapshot.planningReady)) throw new Error('Licensed feed data is incomplete or stale');
          const apiKey = readAnthropicKey(Entry, process.env);
          if (!apiKey) throw new Error('Anthropic credential is not configured');
          const binding = readDeploymentBinding(values.data, 'anthropic-api', apiKey);
          if (!binding) throw new Error('Anthropic account binding is not configured');
          const riskStore = openRiskStore(join(values.data, 'risk.sqlite'));
          let legacyPlans: ReturnType<typeof openPlannerStore> | null = null;
          try {
            legacyPlans = openPlannerStore(join(values.data, 'planner.sqlite'));
            if (trigger === 'jev-escalation' && !admitEscalation(legacyPlans, riskConfig.maxEscalationsPerDay, at, 'Licensed feed signal').admitted) throw new Error('Jev escalation limit reached');
            plan = await runSessionPlan({ config, llmConfig: config.mode === 'providers' ? loadLlmConfig(values['llm-config']) : undefined,
              readLlmKey: credentialKeyReader(Entry), store: feedPlans, market: 'us', trigger, snapshots: [], now, date: sessionDay, apiKey,
              spendCap: createSpendCap({ config: riskConfig, store: riskStore, now }),
              licensedFeed: { binding, generation: current.generation, datasets: Object.keys(TIINGO_PRODUCTS) as FeedDataset[], snapshots } });
          } finally { legacyPlans?.close(); riskStore.close(); }
        }
        if (plan) {
          const name = `output/plan-${randomUUID()}.json`;
          writeFileSync(registry.register(name), JSON.stringify(plan, null, 2), { encoding: 'utf8', flag: 'wx' });
          console.log(`Licensed plan saved to registered copy ${name}.`);
        }
      } finally { feedPlans?.close(); feed.close(); }
    }
  } else throw new Error(`Unknown plan command: ${command}`);
} else {
const plannerStore = openPlannerStore(join(values.data, 'planner.sqlite'), undefined, feedPolicy.generation);
const marketDbPath = values['market-db'] ?? join(values.data, 'market.sqlite');

try {
  if (command === 'status') {
    const cli = await claudeState(installedClaude());
    const today = londonDate(now());
    console.log(`Planner mode: ${config.mode} (fallbackToJev: ${config.fallbackToJev})`);
    console.log(`Claude CLI: ${cli.state} (${cli.account ?? 'none'}) - ${cli.note}`);
    for (const route of Object.values(PLAN_CLIS)) {
      const state = await route.state(route.installed());
      console.log(`${route.name}: ${state.state} - ${state.note}`);
    }
    console.log(`Jev escalations today (${today}): ${plannerStore.escalationsOn(today)} of ${riskConfig.maxEscalationsPerDay}`);
    // No decision schedule is passed here: the CLI judges the window and the 30-minute catch-up span only,
    // while the engine also holds a catch-up back when no cron decision is left in the session.
    console.log(`Due scheduled markets now: ${dueScheduledMarkets(plannerStore, config, now()).join(', ') || 'none'}`);
    try {
      const llm = loadLlmConfig(values['llm-config']);
      console.log(`LLM routes (config/llm.json, Fable ${llm.allowFableModels ? 'allowed' : 'excluded'}):`);
      for (const route of Object.values(llm.roles)) {
        console.log(`  ${route.role}: ${route.provider}${route.endpoint ? ` ${route.endpoint}` : ''} ${route.model}, effort ${route.effort}, up to ${route.maxOutputTokens} output tokens, ${route.family} family`);
      }
    } catch (error) {
      console.error(`LLM config refused: ${(error as Error).message}`);
      process.exitCode = 2;
    }
  } else if (command === 'schedule') {
    const due = dueScheduledMarkets(plannerStore, config, now());
    console.log(JSON.stringify({ at: now().toISOString(), day: londonDate(now()), due }, null, 2));
  } else if (command === 'show') {
    const today = londonDate(now());
    const plan = plannerStore.latestPlan(today, market);
    console.log(plan ? JSON.stringify(plan, null, 2) : `No ${market.toUpperCase()} plan saved for ${today}.`);
  } else if (command === 'run') {
    let admitted = true;
    // A scheduled run writes its plan for the London date it was admitted for, read once here.
    let sessionDay: string | undefined;
    if (trigger === 'scheduled') {
      const at = now();
      const due = dueScheduledMarkets(plannerStore, config, at);
      if (!due.includes(market)) {
        console.error(`Scheduled ${market.toUpperCase()} run refused: before the planning window, past the catch-up span (30 minutes before the session ends), exchange closed all day, or already completed for ${londonDate(at)}`);
        process.exitCode = 2;
        admitted = false;
      } else {
        sessionDay = londonDate(at);
      }
    } else if (trigger === 'jev-escalation') {
      const admission = admitEscalation(plannerStore, riskConfig.maxEscalationsPerDay, now(), values.reason);
      if (!admission.admitted) {
        console.error(`Jev escalation refused: ${admission.count} of ${admission.limit} used on ${admission.day}`);
        process.exitCode = 2;
        admitted = false;
      }
    }
    if (admitted) {
      const marketStore = openMarketStore(marketDbPath);
      const riskStore = openRiskStore(join(values.data, 'risk.sqlite'));
      const spendCap = createSpendCap({ config: riskConfig, store: riskStore, now });
      try {
        const stocks = WATCHLIST.filter(s => s.market.toLowerCase() === market && (!values.symbol || s.symbol === values.symbol));
        if (stocks.length === 0) throw new RangeError(`No watched stocks matched market=${market}${values.symbol ? ` symbol=${values.symbol}` : ''}`);
        const snapshots = stocks.map(s => buildSnapshot(marketStore, s, now()));
        const apiKey = config.mode === 'claude-api' ? readAnthropicKey(Entry, process.env) : null;
        const llmConfig = config.mode === 'providers' ? loadLlmConfig(values['llm-config']) : undefined;
        const plan = await runSessionPlan({
          config,
          llmConfig,
          readLlmKey: credentialKeyReader(Entry),
          store: plannerStore,
          market,
          trigger,
          snapshots,
          now,
          date: sessionDay,
          apiKey,
          spendCap,
        });
        console.log(JSON.stringify(plan, null, 2));
      } finally {
        marketStore.close();
        riskStore.close();
      }
    }
  } else {
    throw new Error(`Unknown plan command: ${command}`);
  }
} finally {
  plannerStore.close();
}
}
} finally { lock.release(); }
