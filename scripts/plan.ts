// The slow planning lane from the command line: check the subscription CLIs' readiness, run a session plan
// (default claude-cli, or --mode claude-api / --mode providers / --mode jev-only), inspect today's plans, or check
// scheduled markets. Never places any order.
//   npm run plan -- status
//   npm run plan -- run --market us [--mode claude-cli|claude-api|providers|jev-only] [--trigger manual|scheduled|jev-escalation]
//   npm run plan -- show [--market uk|us]
//   npm run plan -- schedule
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { Entry } from '@napi-rs/keyring';
import { WATCHLIST } from '../src/watchlist.ts';
import { openMarketStore } from '../src/market/store.ts';
import { buildSnapshot } from '../src/market/snapshot.ts';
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
const plannerStore = openPlannerStore(join(values.data, 'planner.sqlite'));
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
    // A scheduled US run writes its plan for the London date it was admitted for, read once here.
    let sessionDay: string | undefined;
    if (trigger === 'scheduled') {
      const at = now();
      const due = dueScheduledMarkets(plannerStore, config, at);
      if (!due.includes(market)) {
        console.error(`Scheduled ${market.toUpperCase()} run refused: outside schedule window, exchange closed all day, or already completed for ${londonDate(at)}`);
        process.exitCode = 2;
        admitted = false;
      } else if (market === 'us') {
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
