// One caller for every provider: it routes each agent call by role to the configured provider,
// model and effort, reserves the call's worst-case cost on the shared daily spend cap before any
// paid request leaves this computer, and settles the real charge afterwards. Subscription CLI
// routes cost nothing on the cap; they spend the person's plan allowance instead.
import { assertNoSaxoDataForModel } from '../broker/model-fence.ts';
import { sendWithClaudeApi, SpendCapError } from '../planner/claude-api.ts';
import type { SpendCap } from '../planner/claude-api.ts';
import { sendWithClaudeCli } from '../planner/claude-cli.ts';
import type { ClaudeCliResult, ClaudeCliSendSpec, ClaudeProgram } from '../planner/claude-cli.ts';
import type { CliProgram } from '../planner/cli-process.ts';
import { isPlanCli, oneAtATime, PLAN_CLIS, sendPlanCli } from '../planner/subscription-clis.ts';
import type { PlanCli, SendPlanCli } from '../planner/subscription-clis.ts';
import type { Route } from './config.ts';
import { KEY_STORE } from '../keystore.ts';
import { costMicros, isFableModel, ModelPolicyError, worstCaseCallMicros } from './models.ts';
import { HttpStatusError, sendChatCompletions, sendGemini, sendResponses, WireError } from './http.ts';
import type { FetchLike, WireRequest, WireResult } from './http.ts';
import { FeedClearanceError } from '../market/clearance.ts';
import type { FeedDataset } from '../market/clearance.ts';
import type { BoundDeployment } from '../market/deployment-binding.ts';

export interface LlmCall {
  role: string;
  name: string;
  system: string;
  request: string;
  outputSchema: Record<string, unknown>;
}

export interface LlmReply {
  model: string;
  text: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheCreationInputTokens: number;
    cacheReadInputTokens: number;
    costMicros: number;
  };
}

export class LlmError extends Error {}

export interface LlmCallerOptions {
  routes: Record<string, Route>;
  allowFableModels: boolean;
  spendCap?: SpendCap;
  // Reads a route's key from the key store; null when none is stored.
  readKey: (route: Route) => string | null;
  purposePrefix: string;
  timeoutMs: number;
  maxOutputBytes: number;
  signal?: AbortSignal;
  claudeProgram?: ClaudeProgram | null;
  sendCli?: (program: ClaudeProgram, spec: ClaudeCliSendSpec) => Promise<ClaudeCliResult>;
  // The installed Codex, Grok and Antigravity CLIs the caller's maker found; it checks the Codex
  // and Grok sign-ins first, while Antigravity's shows only when a call runs.
  cliPrograms?: Partial<Record<PlanCli, CliProgram | null>>;
  sendPlanCli?: SendPlanCli;
  sendApi?: typeof sendWithClaudeApi;
  fetch?: FetchLike;
  licensed?: { binding: BoundDeployment; datasets: readonly FeedDataset[] };
}

// A redirect would carry the key header, and the body on a 307 or 308, to an address the config
// loader never checked, so none is followed.
const defaultFetch: FetchLike = async (url, init) => {
  const res = await fetch(url, { ...init, redirect: 'error' });
  return { status: res.status, body: res.body };
};

function wireFor(route: Route): (req: WireRequest) => Promise<WireResult> {
  switch (route.provider) {
    case 'openai': return req => sendResponses('OpenAI', req);
    case 'xai': return req => sendResponses('xAI', req);
    case 'google': return sendGemini;
    case 'openai-compatible': return sendChatCompletions;
    default: throw new LlmError(`${route.provider} is not an HTTP provider`);
  }
}

// A client error other than timeout or rate limit is refused before the vendor bills it.
function refusedBeforeBilling(error: unknown): boolean {
  return error instanceof HttpStatusError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
}

// Throws when any route's key is missing. Keys are read when the caller is made, so a session
// with a missing later key stops before its first paid call instead of after paying for some.
export function createLlmCaller(options: LlmCallerOptions) {
  const keys = new Map<string, string | null>();
  for (const route of Object.values(options.routes)) {
    if (!route.needsKey) {
      keys.set(route.role, null);
      continue;
    }
    const key = options.readKey(route);
    if (!key) {
      const store = route.endpoint ? `openai-compatible ${route.endpoint}` : route.provider;
      throw new LlmError(`No ${store} API key is stored in ${KEY_STORE}; run npm run keys:store-llm -- ${store}`);
    }
    keys.set(route.role, key);
  }
  const keyFor = (route: Route): string | null => keys.get(route.role) ?? null;

  const checkAnswerer = (route: Route, model: string) => {
    if (!options.allowFableModels && isFableModel(model)) {
      throw new ModelPolicyError(`${route.provider} answered with Fable model ${model}, which is excluded`);
    }
  };

  async function callHttp(route: Route, spec: LlmCall, signal: AbortSignal): Promise<LlmReply> {
    if (!options.spendCap) throw new LlmError('A spend cap is required for paid providers');
    if (!route.rates || !route.baseUrl) throw new LlmError(`${route.role} has no price or address`);
    const apiKey = keyFor(route);
    signal.throwIfAborted();
    const maxMicros = worstCaseCallMicros(route.rates, spec, route.maxOutputTokens);
    const reservation = options.spendCap.reservePlanningCall(maxMicros, `${options.purposePrefix}:${spec.name}:${route.provider}:${route.model}`);
    if (!reservation.allowed || reservation.reservationId === null) {
      throw new SpendCapError(reservation.reason ?? 'AI daily spend cap reached');
    }
    let result: WireResult;
    try {
      result = await wireFor(route)({
        baseUrl: route.baseUrl,
        apiKey,
        model: route.model,
        system: spec.system,
        request: spec.request,
        outputSchema: spec.outputSchema,
        maxOutputTokens: route.maxOutputTokens,
        effort: route.effort,
        signal,
        maxResponseBytes: options.maxOutputBytes * 6 + 256 * 1024,
        fetch: options.fetch ?? defaultFetch,
      });
    } catch (error) {
      if (refusedBeforeBilling(error)) options.spendCap.settle(reservation.reservationId, 0);
      throw error;
    }
    // An answer without usage is charged its full reservation, never less.
    const charged = result.usage ? costMicros(route.rates, result.usage) : maxMicros;
    options.spendCap.settle(reservation.reservationId, charged);
    checkAnswerer(route, result.model);
    if (result.stop === 'max_tokens') throw new WireError(`the reply was cut off at ${route.model}'s output limit`);
    if (result.stop === 'refused') throw new WireError(`${route.model} refused the request`);
    if (result.stop !== 'complete') throw new WireError(`${route.model} did not finish its reply`);
    if (!result.text) throw new WireError(`${route.model} returned an empty reply`);
    if (Buffer.byteLength(result.text, 'utf8') > options.maxOutputBytes) throw new WireError(`the reply is over ${options.maxOutputBytes} bytes`);
    return {
      model: result.model,
      text: result.text,
      usage: {
        inputTokens: result.usage?.inputTokens ?? 0,
        outputTokens: result.usage?.outputTokens ?? 0,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: result.usage?.cacheReadInputTokens ?? 0,
        costMicros: charged,
      },
    };
  }

  async function call(spec: LlmCall): Promise<LlmReply> {
    assertNoSaxoDataForModel(spec, `LLM call ${spec.name}`);
    if (!Object.hasOwn(options.routes, spec.role)) throw new LlmError(`No route for role ${spec.role}`);
    const route = options.routes[spec.role];
    if (options.licensed && (route.provider !== 'anthropic-api' || options.sendApi)) {
      throw new FeedClearanceError('Licensed feed data cannot use this model route');
    }
    const signal = options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)])
      : AbortSignal.timeout(options.timeoutMs);

    if (route.provider === 'claude-cli') {
      if (!options.claudeProgram) throw new LlmError('Claude Code is not available for claude-cli routes');
      const res = await (options.sendCli ?? sendWithClaudeCli)(options.claudeProgram, {
        system: spec.system,
        request: spec.request,
        model: route.model,
        outputSchema: spec.outputSchema,
        maxOutputBytes: options.maxOutputBytes,
        timeoutMs: options.timeoutMs,
        signal: options.signal,
        effort: route.effort,
      });
      checkAnswerer(route, res.model);
      return { model: res.model, text: res.text, usage: { ...res.usage, costMicros: 0 } };
    }

    if (isPlanCli(route.provider)) {
      const provider = route.provider;
      const program = options.cliPrograms?.[provider];
      if (!program) throw new LlmError(`${PLAN_CLIS[provider].name} is not available for ${provider} routes`);
      const effort = route.effort;
      if (effort === 'none') throw new LlmError(`${provider} routes need an effort of low or more`);
      // The CLI's own timeout starts when its turn comes, not while it waits for an earlier call.
      const res = await oneAtATime(provider, options.signal, () => (options.sendPlanCli ?? sendPlanCli)(provider, program, {
        system: spec.system,
        request: spec.request,
        model: route.model,
        effort,
        outputSchema: spec.outputSchema,
        maxOutputBytes: options.maxOutputBytes,
        timeoutMs: options.timeoutMs,
        signal: options.signal,
      }));
      checkAnswerer(route, res.model);
      return { model: res.model, text: res.text, usage: { ...res.usage, costMicros: 0 } };
    }

    if (route.provider === 'anthropic-api') {
      if (!options.spendCap) throw new LlmError('A spend cap is required for paid providers');
      const apiKey = keyFor(route)!;
      const res = await (options.sendApi ?? sendWithClaudeApi)({
        apiKey,
        spendCap: options.spendCap,
        model: route.model,
        system: spec.system,
        request: spec.request,
        maxOutputTokens: route.maxOutputTokens,
        purpose: `${options.purposePrefix}:${spec.name}:${route.provider}:${route.model}`,
        outputSchema: spec.outputSchema,
        effort: route.effort,
        timeoutMs: options.timeoutMs,
        signal: options.signal,
        licensed: options.licensed,
      });
      checkAnswerer(route, res.model);
      return res;
    }

    return callHttp(route, spec, signal);
  }

  return { call };
}
