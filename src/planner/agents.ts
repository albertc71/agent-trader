import { londonDate } from '../risk/store.ts';
import type { Snapshot, TaggedItem } from '../market/snapshot.ts';
import { RATINGS } from '../risk/config.ts';
import type { PlannerConfig, PlannerMode } from './config.ts';
import { claudeState, installedClaude, sendWithClaudeCli } from './claude-cli.ts';
import type { ClaudeCliSendSpec, ClaudeProgram } from './claude-cli.ts';
import { sendWithClaudeApi } from './claude-api.ts';
import type { ClaudeApiSendSpec, SpendCap } from './claude-api.ts';
import { buildJevFallbackPlan } from './jev-fallback.ts';
import type { JevSignal } from './jev-fallback.ts';
import {
  emptyUsage,
  ENTRY_CONDITIONS,
  extractJsonObject,
  MAX_POSITION_SHARE_PCT,
  parseSessionPlan,
} from './schema.ts';
import type { PlanTrigger, PlanUsage, SessionPlan } from './schema.ts';
import type { PlannerStore } from './store.ts';

export interface AgentCall {
  role: 'analyst' | 'researcher' | 'manager';
  name: string;
  system: string;
  request: string;
}

export interface AgentCaller {
  call(spec: AgentCall): Promise<{
    text: string;
    usage: {
      inputTokens: number;
      outputTokens: number;
      cacheCreationInputTokens: number;
      cacheReadInputTokens: number;
      costMicros: number;
    };
  }>;
}

// Analysts receive only code-computed numbers, buckets, and dated news/filings (without open-web
// URLs or tools), so they reason solely over the provided market snapshot data.
function stripUrls(items: TaggedItem[] | string) {
  if (typeof items === 'string') return items;
  return items.map(({ headline, publisher, ageMinutes, age }) => ({ headline, publisher, ageMinutes, age }));
}

export function buildAnalystContext(snapshots: Snapshot[], jevSignals?: Record<string, JevSignal>): string {
  const payload = snapshots.map(snap => ({
    symbol: snap.symbol,
    market: snap.market,
    at: snap.at,
    session: snap.session,
    indicators: snap.indicators,
    buckets: snap.buckets,
    news: stripUrls(snap.news),
    filings: stripUrls(snap.filings),
    ...(jevSignals?.[snap.symbol] ? { jevSignal: jevSignals[snap.symbol] } : {}),
  }));
  return JSON.stringify(payload, null, 2);
}

const NO_WEB_NOTE = 'Use only the provided code-computed numbers, buckets, and dated news/filings. Do not invent prices, dates, or external facts. Never place orders.';

function addUsage(total: PlanUsage, delta: { inputTokens: number; outputTokens: number; cacheCreationInputTokens: number; cacheReadInputTokens: number; costMicros: number }) {
  total.inputTokens += delta.inputTokens;
  total.outputTokens += delta.outputTokens;
  total.cacheCreationInputTokens += delta.cacheCreationInputTokens;
  total.cacheReadInputTokens += delta.cacheReadInputTokens;
  total.costMicros += delta.costMicros;
  total.calls += 1;
}

export async function runTradingAgentsPipeline(input: {
  caller: AgentCaller;
  date: string;
  market: 'uk' | 'us';
  generatedAt: string;
  trigger: PlanTrigger;
  mode: PlannerMode;
  snapshots: Snapshot[];
  jevSignals?: Record<string, JevSignal>;
}): Promise<SessionPlan> {
  const symbols = input.snapshots.map(s => s.symbol);
  const context = buildAnalystContext(input.snapshots, input.jevSignals);
  const usage = emptyUsage();

  const invoke = async (call: AgentCall): Promise<string> => {
    const res = await input.caller.call(call);
    addUsage(usage, res.usage);
    return res.text;
  };

  // Stage 1: 3 Analysts (Haiku)
  const [chartReport, newsReport, regimeReport] = await Promise.all([
    invoke({
      role: 'analyst',
      name: 'chart-analyst',
      system: `You are the Chart & Technical Analyst in TradingAgents v0.7.1 for the ${input.market.toUpperCase()} session on ${input.date}. ${NO_WEB_NOTE} Summarize each symbol's trend, prior-day levels, averages, ATR, gap, volume ratio, and buckets concisely.`,
      request: `Market snapshots:\n${context}`,
    }),
    invoke({
      role: 'analyst',
      name: 'news-analyst',
      system: `You are the News & Filings Analyst in TradingAgents v0.7.1 for the ${input.market.toUpperCase()} session on ${input.date}. ${NO_WEB_NOTE} Summarize dated news and SEC filings (or note chart-and-plan-only for UK) and flag any contradicting or promotional risk.`,
      request: `Market snapshots:\n${context}`,
    }),
    invoke({
      role: 'analyst',
      name: 'regime-analyst',
      system: `You are the Market Regime Analyst in TradingAgents v0.7.1 for the ${input.market.toUpperCase()} session on ${input.date}. ${NO_WEB_NOTE} Assess overall session state, volatility, breadth across the watchlist, and data completeness.`,
      request: `Market snapshots:\n${context}`,
    }),
  ]);

  const analystBundle = `=== CHART ANALYST ===\n${chartReport}\n\n=== NEWS ANALYST ===\n${newsReport}\n\n=== REGIME ANALYST ===\n${regimeReport}`;

  // Stage 2: Bull / Bear Researchers + Research Manager (Sonnet)
  const [bullCase, bearCase] = await Promise.all([
    invoke({
      role: 'researcher',
      name: 'bull-researcher',
      system: `You are the Bull Researcher in TradingAgents v0.7.1. ${NO_WEB_NOTE} Present the strongest evidence-based bullish thesis and setups for each symbol from the analyst reports.`,
      request: analystBundle,
    }),
    invoke({
      role: 'researcher',
      name: 'bear-researcher',
      system: `You are the Bear Researcher in TradingAgents v0.7.1. ${NO_WEB_NOTE} Present the strongest risks, invalidations, missing data, and reasons not to trade for each symbol from the analyst reports.`,
      request: analystBundle,
    }),
  ]);

  const researchBrief = await invoke({
    role: 'researcher',
    name: 'research-manager',
    system: `You are the Research Manager in TradingAgents v0.7.1. ${NO_WEB_NOTE} Weigh the Bull and Bear cases against the analyst reports and produce a balanced per-symbol recommendation.`,
    request: `${analystBundle}\n\n=== BULL RESEARCHER ===\n${bullCase}\n\n=== BEAR RESEARCHER ===\n${bearCase}`,
  });

  // Stage 3: Portfolio Manager (Opus) -> strict structured JSON session plan
  const pmSystem = [
    `You are the Portfolio Manager in TradingAgents v0.7.1 for the ${input.market.toUpperCase()} session on ${input.date}.`,
    NO_WEB_NOTE,
    'This plan only permits orders and never places one.',
    'Return ONLY a single JSON object (no prose outside JSON) with this exact shape:',
    `{`,
    `  "marketView": "<concise session market view>",`,
    `  "noTradeReasons": ["<reason>", ...],`,
    `  "stocks": {`,
    `    "<SYMBOL>": {`,
    `      "rating": one of ${JSON.stringify(RATINGS)},`,
    `      "conviction": number from -1 to 1,`,
    `      "thesis": "<concise thesis>",`,
    `      "entryCondition": one of ${JSON.stringify(ENTRY_CONDITIONS)},`,
    `      "invalidation": "<clear invalidation trigger>",`,
    `      "positionSharePct": number from 0 to ${MAX_POSITION_SHARE_PCT} (must be 0 unless rating is Buy or Overweight)`,
    `    }`,
    `  }`,
    `}`,
    `Include every symbol in ${JSON.stringify(symbols)}.`,
  ].join(' ');

  const pmReply = await invoke({
    role: 'manager',
    name: 'portfolio-manager',
    system: pmSystem,
    request: `Symbols: ${symbols.join(', ')}\n\n=== RESEARCH MANAGER BRIEF ===\n${researchBrief}`,
  });

  const parsedJson = extractJsonObject(pmReply);
  return parseSessionPlan(parsedJson, {
    date: input.date,
    market: input.market,
    generatedAt: input.generatedAt,
    trigger: input.trigger,
    mode: input.mode,
    symbols,
    usage,
  });
}

export interface RunSessionPlanOptions {
  config: PlannerConfig;
  store?: PlannerStore;
  market: 'uk' | 'us';
  trigger: PlanTrigger;
  snapshots: Snapshot[];
  jevSignals?: Record<string, JevSignal>;
  now?: () => Date;
  signal?: AbortSignal;
  // Optional overrides for testing or custom wiring:
  claudeProgram?: ClaudeProgram | null;
  checkCliState?: typeof claudeState;
  sendCli?: (program: ClaudeProgram, spec: ClaudeCliSendSpec) => Promise<{
    model: string;
    text: string;
    usage: { inputTokens: number; outputTokens: number; cacheCreationInputTokens: number; cacheReadInputTokens: number };
  }>;
  apiKey?: string | null;
  spendCap?: SpendCap;
  sendApi?: typeof sendWithClaudeApi;
}

export async function runSessionPlan(options: RunSessionPlanOptions): Promise<SessionPlan> {
  const now = options.now ?? (() => new Date());
  const at = now();
  const date = londonDate(at);
  const generatedAt = at.toISOString();
  const { config, market, trigger, snapshots, jevSignals } = options;

  const saveAndReturn = (plan: SessionPlan): SessionPlan => {
    options.store?.savePlan(plan);
    return plan;
  };

  if (config.mode === 'jev-only') {
    return saveAndReturn(buildJevFallbackPlan({ date, market, generatedAt, trigger, snapshots, jevSignals }));
  }

  if (config.mode === 'claude-cli') {
    const program = options.claudeProgram === undefined ? installedClaude() : options.claudeProgram;
    const checkState = options.checkCliState ?? claudeState;
    const sendCli = options.sendCli ?? sendWithClaudeCli;
    try {
      const state = await checkState(program, options.signal);
      if (state.state !== 'ready') throw new Error(state.note);
      const caller: AgentCaller = {
        async call(spec) {
          const res = await sendCli(program!, {
            system: spec.system,
            request: spec.request,
            model: config.cliModels[spec.role],
            maxOutputBytes: config.maxOutputBytes,
            timeoutMs: config.timeoutMs,
            signal: options.signal,
          });
          return { text: res.text, usage: { ...res.usage, costMicros: 0 } };
        },
      };
      const plan = await runTradingAgentsPipeline({
        caller,
        date,
        market,
        generatedAt,
        trigger,
        mode: 'claude-cli',
        snapshots,
        jevSignals,
      });
      return saveAndReturn(plan);
    } catch (error) {
      if (options.signal?.aborted || !config.fallbackToJev) throw error;
      return saveAndReturn(buildJevFallbackPlan({
        date,
        market,
        generatedAt,
        trigger,
        fallbackFrom: 'claude-cli',
        snapshots,
        jevSignals,
        reason: `claude-cli fallback: ${(error as Error).message}`,
      }));
    }
  }

  // config.mode === 'claude-api'
  const sendApi = options.sendApi ?? sendWithClaudeApi;
  try {
    if (!options.apiKey) throw new Error('Anthropic API key is not configured');
    if (!options.spendCap) throw new Error('SpendCap is required for claude-api mode');
    const apiKey = options.apiKey;
    const spendCap = options.spendCap;
    const caller: AgentCaller = {
      async call(spec) {
        const apiSpec: ClaudeApiSendSpec = {
          apiKey,
          spendCap,
          model: config.apiModels[spec.role],
          system: spec.system,
          request: spec.request,
          maxOutputTokens: config.maxOutputTokens[spec.role],
          purpose: `planner:${market}:${spec.name}`,
          timeoutMs: config.timeoutMs,
          signal: options.signal,
        };
        const res = await sendApi(apiSpec);
        return { text: res.text, usage: res.usage };
      },
    };
    const plan = await runTradingAgentsPipeline({
      caller,
      date,
      market,
      generatedAt,
      trigger,
      mode: 'claude-api',
      snapshots,
      jevSignals,
    });
    return saveAndReturn(plan);
  } catch (error) {
    if (options.signal?.aborted || !config.fallbackToJev) throw error;
    return saveAndReturn(buildJevFallbackPlan({
      date,
      market,
      generatedAt,
      trigger,
      fallbackFrom: 'claude-api',
      snapshots,
      jevSignals,
      reason: `claude-api fallback: ${(error as Error).message}`,
    }));
  }
}
