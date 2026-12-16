import { assertNoSaxoDataForModel } from '../broker/model-fence.ts';
import { randomUUID } from 'node:crypto';
import { londonDate } from '../risk/store.ts';
import type { Snapshot, TaggedItem } from '../market/snapshot.ts';
import { RATINGS } from '../risk/config.ts';
import type { LlmPlannerMode, PlannerConfig, PlannerMode } from './config.ts';
import { loadLlmConfig, requireRoutes } from '../llm/config.ts';
import type { LlmConfig, Route } from '../llm/config.ts';
import { createLlmCaller } from '../llm/caller.ts';
import { KEY_STORE } from '../keystore.ts';
import type { FetchLike } from '../llm/http.ts';
import { isFableModel, ModelPolicyError } from '../llm/models.ts';
import { claudeState, installedClaude, sendWithClaudeCli } from './claude-cli.ts';
import type { ClaudeCliSendSpec, ClaudeProgram } from './claude-cli.ts';
import { sendWithClaudeApi } from './claude-api.ts';
import type { ClaudeApiSendSpec, SpendCap } from './claude-api.ts';
import type { CliProgram, CliState } from './cli-process.ts';
import { isPlanCli, PLAN_CLIS } from './subscription-clis.ts';
import type { PlanCli, SendPlanCli } from './subscription-clis.ts';
import { buildJevFallbackPlan } from './jev-fallback.ts';
import { FeedClearanceError, isFeedClearanceError, TIINGO_PRODUCTS } from '../market/clearance.ts';
import { isFeedSnapshot } from '../market/feed-snapshot.ts';
import { ageBucket } from '../market/buckets.ts';
import type { buildFeedSnapshot } from '../market/feed-snapshot.ts';
import type { FeedDataset } from '../market/clearance.ts';
import type { BoundDeployment } from '../market/deployment-binding.ts';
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
  outputSchema: Record<string, unknown>;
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

const ROLE_REPORT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    keyPoints: { type: 'array', items: { type: 'string' } },
  },
  required: ['summary', 'keyPoints'],
  additionalProperties: false,
};

export function sessionPlanJsonSchema(symbols: string[]): Record<string, unknown> {
  const stockEntrySchema = {
    type: 'object',
    properties: {
      rating: { type: 'string', enum: [...RATINGS] },
      conviction: { type: 'number' },
      thesis: { type: 'string' },
      entryCondition: { type: 'string', enum: [...ENTRY_CONDITIONS] },
      invalidation: { type: 'string' },
      positionSharePct: { type: 'number' },
    },
    required: ['rating', 'conviction', 'thesis', 'entryCondition', 'invalidation', 'positionSharePct'],
    additionalProperties: false,
  };
  const stockProperties: Record<string, unknown> = {};
  for (const symbol of symbols) stockProperties[symbol] = stockEntrySchema;
  return {
    type: 'object',
    properties: {
      marketView: { type: 'string' },
      noTradeReasons: { type: 'array', items: { type: 'string' } },
      stocks: {
        type: 'object',
        properties: stockProperties,
        required: symbols,
        additionalProperties: false,
      },
    },
    required: ['marketView', 'noTradeReasons', 'stocks'],
    additionalProperties: false,
  };
}

// Analysts receive only code-computed numbers, buckets, and dated news/filings (without open-web
// URLs or tools), so they reason solely over the provided market snapshot data.
function stripUrls(items: TaggedItem[] | string) {
  if (typeof items === 'string') return items;
  return items.map(({ headline, publisher, ageMinutes, age }) => ({ headline, publisher, ageMinutes, age }));
}

export function buildAnalystContext(snapshots: Snapshot[], jevSignals?: Record<string, JevSignal>): string {
  assertNoSaxoDataForModel({ snapshots, jevSignals }, 'planner analyst context');
  const payload = snapshots.map(snap => ({
    symbol: snap.symbol,
    market: snap.market,
    ...('marketProvenance' in snap ? { marketProvenance: snap.marketProvenance } : {}),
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

const NO_FEED_REPORT = JSON.stringify({ summary: 'No licensed news feed; chart and plan only.', keyPoints: ['No news, filings or fundamentals were read for this stock.'] });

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
  const usage = emptyUsage();

  const invoke = async (call: AgentCall): Promise<string> => {
    const res = await input.caller.call(call);
    addUsage(usage, res.usage);
    return res.text;
  };

  // Per stock: 3 analysts (Haiku) -> bull/bear round -> research manager (Sonnet).
  const stockBriefs: string[] = [];
  for (const snap of input.snapshots) {
    const stockContext = buildAnalystContext([snap], input.jevSignals);
    // No licensed feed carries UK company news or filings (watchlist.ts), so a UK stock's news and
    // fundamentals analysts would read only empty lists; their reports are fixed text and no model
    // is called for them.
    const fedNews = input.market === 'us';
    const [technicalReport, newsReport, fundamentalsReport] = await Promise.all([
      invoke({
        role: 'analyst',
        name: `technical-analyst:${snap.symbol}`,
        system: `You are the Technical Analyst in TradingAgents v0.7.1 for ${snap.symbol} (${input.market.toUpperCase()} session on ${input.date}). ${NO_WEB_NOTE} Return JSON matching {"summary": string, "keyPoints": string[]} covering trend, prior-day levels, averages, ATR, gap, volume ratio, and buckets.`,
        request: `Market snapshot:\n${stockContext}`,
        outputSchema: ROLE_REPORT_SCHEMA,
      }),
      !fedNews ? Promise.resolve(NO_FEED_REPORT) : invoke({
        role: 'analyst',
        name: `news-analyst:${snap.symbol}`,
        system: `You are the News Analyst in TradingAgents v0.7.1 for ${snap.symbol} (${input.market.toUpperCase()} session on ${input.date}). ${NO_WEB_NOTE} Return JSON matching {"summary": string, "keyPoints": string[]} covering dated news (or chart-and-plan-only for UK) and contradicting or promotional risk.`,
        request: `Market snapshot:\n${stockContext}`,
        outputSchema: ROLE_REPORT_SCHEMA,
      }),
      !fedNews ? Promise.resolve(NO_FEED_REPORT) : invoke({
        role: 'analyst',
        name: `fundamentals-analyst:${snap.symbol}`,
        system: `You are the Fundamentals Analyst in TradingAgents v0.7.1 for ${snap.symbol} (${input.market.toUpperCase()} session on ${input.date}). ${NO_WEB_NOTE} Return JSON matching {"summary": string, "keyPoints": string[]} covering SEC filings, session completeness, volatility, and data quality from the snapshot.`,
        request: `Market snapshot:\n${stockContext}`,
        outputSchema: ROLE_REPORT_SCHEMA,
      }),
    ]);

    const analystBundle = `=== ${snap.symbol} TECHNICAL ===\n${technicalReport}\n\n=== ${snap.symbol} NEWS ===\n${newsReport}\n\n=== ${snap.symbol} FUNDAMENTALS ===\n${fundamentalsReport}`;

    const [bullCase, bearCase] = await Promise.all([
      invoke({
        role: 'researcher',
        name: `bull-researcher:${snap.symbol}`,
        system: `You are the Bull Researcher in TradingAgents v0.7.1 for ${snap.symbol}. ${NO_WEB_NOTE} Return JSON matching {"summary": string, "keyPoints": string[]} with the strongest evidence-based bullish thesis and setups.`,
        request: analystBundle,
        outputSchema: ROLE_REPORT_SCHEMA,
      }),
      invoke({
        role: 'researcher',
        name: `bear-researcher:${snap.symbol}`,
        system: `You are the Bear Researcher in TradingAgents v0.7.1 for ${snap.symbol}. ${NO_WEB_NOTE} Return JSON matching {"summary": string, "keyPoints": string[]} with the strongest risks, invalidations, missing data, and reasons not to trade.`,
        request: analystBundle,
        outputSchema: ROLE_REPORT_SCHEMA,
      }),
    ]);

    const researchBrief = await invoke({
      role: 'researcher',
      name: `research-manager:${snap.symbol}`,
      system: `You are the Research Manager in TradingAgents v0.7.1 for ${snap.symbol}. ${NO_WEB_NOTE} Weigh the Bull and Bear cases against the analyst reports and return JSON matching {"summary": string, "keyPoints": string[]}.`,
      request: `${analystBundle}\n\n=== BULL ===\n${bullCase}\n\n=== BEAR ===\n${bearCase}`,
      outputSchema: ROLE_REPORT_SCHEMA,
    });
    stockBriefs.push(`=== ${snap.symbol} RESEARCH BRIEF ===\n${researchBrief}`);
  }

  // One Portfolio Manager per session (Opus) -> strict structured JSON session plan.
  const pmSchema = sessionPlanJsonSchema(symbols);
  const pmSystem = [
    `You are the Portfolio Manager in TradingAgents v0.7.1 for the ${input.market.toUpperCase()} session on ${input.date}.`,
    NO_WEB_NOTE,
    'This plan only permits orders and never places one.',
    'Return ONLY a single JSON object with keys marketView (non-empty string), noTradeReasons (string array), and stocks (object keyed by symbol).',
    'Each stock entry MUST include non-empty thesis, non-empty invalidation, rating, conviction (-1 to 1), entryCondition, and positionSharePct (0 to 5, 0 unless rating is Buy or Overweight):',
    `ratings: ${JSON.stringify(RATINGS)}, entryCondition: ${JSON.stringify(ENTRY_CONDITIONS)},`,
    `Include every symbol in ${JSON.stringify(symbols)}.`,
  ].join(' ');

  const pmReply = await invoke({
    role: 'manager',
    name: 'portfolio-manager',
    system: pmSystem,
    request: `Symbols: ${symbols.join(', ')}\n\n${stockBriefs.join('\n\n')}`,
    outputSchema: pmSchema,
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
  // The London date the plan serves and is saved under; read from now() when omitted. A scheduled run
  // passes the date its window was admitted for, so a run that reads the clock after London midnight
  // still writes that session's plan, never the next day's.
  date?: string;
  signal?: AbortSignal;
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
  // providers mode: the routes of config/llm.json (read from disk when omitted), the Credential
  // Manager reader for their keys, and the HTTP transport.
  llmConfig?: LlmConfig;
  // providers mode: the Codex, Grok and Antigravity CLIs (found on this computer when omitted).
  cliPrograms?: Partial<Record<PlanCli, CliProgram | null>>;
  checkPlanCli?: (provider: PlanCli, program: CliProgram | null, signal?: AbortSignal) => Promise<CliState>;
  sendPlanCli?: SendPlanCli;
  readLlmKey?: (route: Route) => string | null;
  fetch?: FetchLike;
  licensedFeed?: { binding: BoundDeployment; generation: string; datasets: readonly FeedDataset[]; snapshots: readonly ReturnType<typeof buildFeedSnapshot>[] };
  venue?: string;
}

const PLANNER_ROLES = ['analyst', 'researcher', 'manager'] as const;

async function readyClaude(options: RunSessionPlanOptions): Promise<ClaudeProgram> {
  const program = options.claudeProgram === undefined ? installedClaude() : options.claudeProgram;
  const state = await (options.checkCliState ?? claudeState)(program, options.signal);
  if (state.state !== 'ready') throw new Error(state.note);
  return program!;
}

// Each CLI a route names is checked once, before the first call, so a missing CLI or a signed-out
// Codex or Grok stops the session up front instead of after other agents have run. Antigravity
// reads installed, since asking agy contacts Google, so its sign-in shows only at its first call.
async function readyPlanClis(options: RunSessionPlanOptions, providers: PlanCli[]): Promise<Partial<Record<PlanCli, CliProgram>>> {
  const ready: Partial<Record<PlanCli, CliProgram>> = {};
  for (const provider of new Set(providers)) {
    const cli = PLAN_CLIS[provider];
    const given = options.cliPrograms?.[provider];
    const program = given === undefined ? cli.installed() : given;
    const state = options.checkPlanCli
      ? await options.checkPlanCli(provider, program, options.signal)
      : await cli.state(program, options.signal);
    if (state.state === 'off' || !program) throw new Error(state.note);
    ready[provider] = program;
  }
  return ready;
}

async function providersCaller(options: RunSessionPlanOptions, market: 'uk' | 'us'): Promise<AgentCaller> {
  const llm = options.llmConfig ?? loadLlmConfig();
  const routes = requireRoutes(llm, PLANNER_ROLES);
  if (options.licensedFeed && Object.values(routes).some(route => route.provider !== 'anthropic-api')) {
    throw new FeedClearanceError('Licensed feed data cannot use this model route');
  }
  if (!options.readLlmKey && Object.values(routes).some(route => route.needsKey)) {
    throw new Error(`No ${KEY_STORE} reader was given for provider keys`);
  }
  const usesCli = Object.values(routes).some(route => route.provider === 'claude-cli');
  const claudeProgram = usesCli ? await readyClaude(options) : null;
  const cliPrograms = await readyPlanClis(options, Object.values(routes).map(route => route.provider).filter(isPlanCli));
  return createLlmCaller({
    routes,
    allowFableModels: llm.allowFableModels,
    spendCap: options.spendCap,
    readKey: options.readLlmKey ?? (() => null),
    purposePrefix: `planner:${market}`,
    timeoutMs: options.config.timeoutMs,
    maxOutputBytes: options.config.maxOutputBytes,
    signal: options.signal,
    claudeProgram,
    sendCli: options.sendCli,
    cliPrograms,
    sendPlanCli: options.sendPlanCli,
    sendApi: options.sendApi,
    fetch: options.fetch,
    licensed: options.licensedFeed,
  });
}

async function modeCaller(options: RunSessionPlanOptions, mode: LlmPlannerMode, market: 'uk' | 'us'): Promise<AgentCaller> {
  const { config } = options;
  if (options.licensedFeed && (mode === 'claude-cli' || options.sendApi)) {
    throw new FeedClearanceError('Licensed feed data cannot use this model route');
  }
  if (mode === 'providers') return providersCaller(options, market);
  if (mode === 'claude-cli') {
    const program = await readyClaude(options);
    const sendCli = options.sendCli ?? sendWithClaudeCli;
    return {
      async call(spec) {
        const res = await sendCli(program, {
          system: spec.system,
          request: spec.request,
          model: config.cliModels[spec.role],
          outputSchema: spec.outputSchema,
          maxOutputBytes: config.maxOutputBytes,
          timeoutMs: config.timeoutMs,
          signal: options.signal,
        });
        if (isFableModel(res.model)) throw new ModelPolicyError(`Claude Code answered with Fable model ${res.model}, which is excluded`);
        return { text: res.text, usage: { ...res.usage, costMicros: 0 } };
      },
    };
  }
  if (!options.apiKey) throw new Error('Anthropic API key is not configured');
  if (!options.spendCap) throw new Error('SpendCap is required for claude-api mode');
  const apiKey = options.apiKey;
  const spendCap = options.spendCap;
  const sendApi = options.sendApi ?? sendWithClaudeApi;
  return {
    async call(spec) {
      const apiSpec: ClaudeApiSendSpec = {
        apiKey,
        spendCap,
        model: config.apiModels[spec.role],
        system: spec.system,
        request: spec.request,
        maxOutputTokens: config.maxOutputTokens[spec.role],
        purpose: `planner:${market}:${spec.name}`,
        outputSchema: spec.outputSchema,
        timeoutMs: config.timeoutMs,
        signal: options.signal,
        licensed: options.licensedFeed,
      };
      const res = await sendApi(apiSpec);
      return { text: res.text, usage: res.usage };
    },
  };
}

const feedPlans = new WeakSet<object>();

export function isFeedPlan(plan: unknown): plan is SessionPlan { return !!plan && typeof plan === 'object' && feedPlans.has(plan); }

function freezePlan(value: unknown): void {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) freezePlan(child);
  Object.freeze(value);
}

export async function runSessionPlan(options: RunSessionPlanOptions): Promise<SessionPlan> {
  const now = options.now ?? (() => new Date());
  const at = now();
  const date = options.date ?? londonDate(at);
  const generatedAt = at.toISOString();
  const { config, market, trigger, jevSignals } = options;
  assertNoSaxoDataForModel({ snapshots: options.snapshots, jevSignals }, 'session planner');
  let snapshots = options.snapshots;
  if (options.licensedFeed) {
    const required: readonly FeedDataset[] = ['five-minute-bars', 'daily-bars', 'latest-price', 'company-news'];
    const feed = options.licensedFeed;
    if (market !== 'us' || snapshots.length || jevSignals || typeof feed.generation !== 'string' || !feed.generation.trim() || !feed.snapshots.length ||
        required.some(dataset => !feed.datasets.includes(dataset)) ||
        feed.snapshots.some(snapshot => !isFeedSnapshot(snapshot) || !snapshot.planningReady || snapshot.news === null ||
          at.getTime() < Date.parse(snapshot.at) || at.getTime() - Date.parse(snapshot.at) >= 60_000)) {
      throw new FeedClearanceError('Licensed planning requires complete, current US feed snapshots');
    }
    snapshots = feed.snapshots.map(snapshot => ({
      symbol: snapshot.symbol, market: 'US', at: snapshot.at, instrumentId: null,
      session: snapshot.session, indicators: snapshot.indicators, buckets: snapshot.buckets,
      news: snapshot.news!.map(item => {
        const minutes = Math.max(0, Math.floor((Date.parse(snapshot.at) - Date.parse(item.publishedAt)) / 60_000));
        return { headline: item.headline, publisher: 'Tiingo', url: null, ageMinutes: minutes, age: ageBucket(minutes) };
      }),
      filings: snapshot.filings.map(({ headline, publisher, url, ageMinutes, age }) => ({ headline, publisher, url, ageMinutes, age })),
      pricedAt: snapshot.pricedAt,
      marketProvenance: { source: 'tiingo', generation: feed.generation, datasets: required, products: { ...TIINGO_PRODUCTS } },
    }));
  }

  const saveAndReturn = (plan: SessionPlan): SessionPlan => {
    options.store?.savePlan(plan);
    return plan;
  };

  if (config.mode === 'jev-only') {
    if (options.licensedFeed) throw new FeedClearanceError('Licensed feed data requires a cleared model route');
    return saveAndReturn(buildJevFallbackPlan({ date, market, generatedAt, trigger, snapshots, jevSignals, allowBuys: config.jevFallbackCanPermitBuys }));
  }

  if (options.venue === 'ibkr' && !options.licensedFeed) {
    return saveAndReturn(buildJevFallbackPlan({
      date,
      market,
      generatedAt,
      trigger,
      fallbackFrom: config.mode,
      snapshots,
      jevSignals,
      allowBuys: config.jevFallbackCanPermitBuys,
      reason: 'IBKR stays code-only without a licensed feed',
    }));
  }

  const mode = config.mode;
  try {
    const caller = await modeCaller(options, mode, market);
    const plan = await runTradingAgentsPipeline({ caller, date, market, generatedAt, trigger, mode, snapshots, jevSignals });
    if (!options.licensedFeed) return saveAndReturn(plan);
    const feedPlan: SessionPlan = { ...plan, marketProvenance: { source: 'tiingo', generation: options.licensedFeed.generation, planId: randomUUID(), datasets: [...options.licensedFeed.datasets], products: { ...TIINGO_PRODUCTS } } };
    freezePlan(feedPlan);
    feedPlans.add(feedPlan);
    return saveAndReturn(feedPlan);
  } catch (error) {
    if (options.licensedFeed) throw new FeedClearanceError('Licensed planning unavailable; no fallback was used');
    if (options.signal?.aborted || !config.fallbackToJev || isFeedClearanceError(error)) throw error;
    return saveAndReturn(buildJevFallbackPlan({
      date,
      market,
      generatedAt,
      trigger,
      fallbackFrom: mode,
      snapshots,
      jevSignals,
      allowBuys: config.jevFallbackCanPermitBuys,
      reason: `${mode} fallback: ${(error as Error).message}`,
    }));
  }
}
