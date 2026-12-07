// Providers, provider families, the model guards and the strict price registry shared by every
// LLM caller. A paid model with no price here (or, for an OpenAI-compatible endpoint, in its own
// config entry) is refused before any call, so the daily spend cap never meets an unpriced charge.

export const PROVIDERS = ['anthropic-api', 'claude-cli', 'codex-cli', 'grok-cli', 'antigravity-cli', 'openai', 'xai', 'google', 'openai-compatible'] as const;
export type Provider = typeof PROVIDERS[number];

// Routes that run a vendor's own CLI on the person's subscription sign-in: no key, no price and no
// charge per call, so they sit outside the price registry and the daily spend cap.
export const SUBSCRIPTION_CLIS = ['claude-cli', 'codex-cli', 'grok-cli', 'antigravity-cli'] as const;
export type SubscriptionCli = typeof SUBSCRIPTION_CLIS[number];

export function isSubscriptionCli(provider: Provider): provider is SubscriptionCli {
  return (SUBSCRIPTION_CLIS as readonly string[]).includes(provider);
}

// Two routes in the same family share a vendor's training and blind spots, so a Strategy Author
// and its Adversarial Validator must come from different families.
export const BUILT_IN_FAMILY: Record<Exclude<Provider, 'openai-compatible'>, string> = {
  'anthropic-api': 'anthropic',
  'claude-cli': 'anthropic',
  'codex-cli': 'openai',
  'grok-cli': 'xai',
  'antigravity-cli': 'google',
  openai: 'openai',
  xai: 'xai',
  google: 'google',
};

// 'none' turns reasoning off on the OpenAI and xAI models that allow it. On Claude routes and
// compatible endpoints it sends no effort setting, so the model runs at its own default effort
// (medium on Opus 5.5 and Haiku 5.5, high on Sonnet 5.5, Claude Code's own default for claude -p),
// not with reasoning off. 'max' is refused everywhere: its cost
// curve is the steepest and it is never needed for planning.
export const EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh'] as const;
export type Effort = typeof EFFORTS[number];

export class ModelPolicyError extends Error {}

const FABLE = /fable/i;
// claude -p resolves these aliases to whatever model is newest or default, which can be Fable.
const OPEN_CLAUDE_ALIASES = new Set(['best', 'default']);

export function isFableModel(model: string): boolean {
  return FABLE.test(model);
}

export function assertModelAllowed(provider: Provider, model: string, allowFable: boolean): void {
  if (!allowFable && isFableModel(model)) {
    throw new ModelPolicyError(`Fable models are excluded (${provider} ${model}); set allowFableModels to use one deliberately`);
  }
  if (!allowFable && provider === 'claude-cli' && OPEN_CLAUDE_ALIASES.has(model.toLowerCase())) {
    throw new ModelPolicyError(`claude-cli model alias ${model} can resolve to a Fable model; name haiku, sonnet, opus or a full model id`);
  }
}

export function parseEffort(value: unknown, label: string): Effort {
  if (typeof value === 'string' && value.toLowerCase() === 'max') {
    throw new ModelPolicyError(`${label} effort max is not allowed; use low, medium, high or xhigh`);
  }
  if (typeof value !== 'string' || !(EFFORTS as readonly string[]).includes(value)) {
    throw new RangeError(`${label} effort must be one of ${EFFORTS.join(', ')}`);
  }
  return value as Effort;
}

export interface ModelRates {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
  cacheWritePerMillionUsd: number;
  cacheReadPerMillionUsd: number;
  // Every token of a request whose prompt has at least this many tokens is billed at the long rates.
  longFromPromptTokens?: number;
  longInputPerMillionUsd?: number;
  longOutputPerMillionUsd?: number;
  longCacheWritePerMillionUsd?: number;
  longCacheReadPerMillionUsd?: number;
}

const rates = (input: number, output: number, cacheRead: number, cacheWrite = input): ModelRates => ({
  inputPerMillionUsd: input,
  outputPerMillionUsd: output,
  cacheWritePerMillionUsd: cacheWrite,
  cacheReadPerMillionUsd: cacheRead,
});

const withLong = (base: ModelRates, from: number, input: number, output: number, cacheRead: number, cacheWrite = input): ModelRates => ({
  ...base,
  longFromPromptTokens: from,
  longInputPerMillionUsd: input,
  longOutputPerMillionUsd: output,
  longCacheWritePerMillionUsd: cacheWrite,
  longCacheReadPerMillionUsd: cacheRead,
});

// USD per 1M tokens as each vendor published them, read 7 Dec 2026: Anthropic's 5.5 rates, the
// OpenAI standard tier (long rates above 272K prompt tokens), xAI (long rates from 200K prompt
// tokens) and the Gemini API paid tier. Gemini 3.8 Flash is priced at its 1 Jan 2027 rate, the
// higher of its two published rates. Vendors bill reasoning and thinking tokens as output.
// Fable models carry no price, so even with allowFableModels a paid Fable call is refused.
const REGISTRY: Record<Exclude<Provider, 'openai-compatible' | SubscriptionCli>, Record<string, ModelRates>> = {
  'anthropic-api': {
    'claude-haiku-5-5': withLong(rates(0.10, 0.50, 0.01, 0.125), 100_001, 0.50, 2.50, 0.05, 0.625),
    'claude-sonnet-5-5': rates(2.00, 10.00, 0.10, 2.50),
    'claude-opus-5-5': rates(4.00, 20.00, 0.20, 5.00),
  },
  openai: {
    'gpt-6-luna': withLong(rates(0.10, 0.50, 0.01), 272_001, 0.20, 0.75, 0.02),
    'gpt-6.1-terra': withLong(rates(1.00, 5.00, 0.05), 272_001, 2.00, 7.50, 0.10),
    'gpt-6.2-sol': withLong(rates(2.00, 10.00, 0.10), 272_001, 4.00, 15.00, 0.20),
    'gpt-6.2-astra': withLong(rates(8.00, 40.00, 0.40), 272_001, 16.00, 60.00, 0.80),
  },
  xai: {
    'grok-4.7': withLong(rates(2.00, 6.00, 0.50), 200_000, 4.00, 12.00, 1.00),
    'grok-4.3': withLong(rates(1.25, 2.50, 0.20), 200_000, 2.50, 5.00, 0.40),
  },
  google: {
    'gemini-4-neon': rates(3.00, 15.00, 0.15),
    'gemini-4-carbon': rates(4.00, 20.00, 0.20),
    'gemini-4-hydrogen': rates(1.50, 7.50, 0.075),
    'gemini-3.8-flash': rates(1.50, 7.50, 0.15),
  },
};

// The efforts each vendor documents for each model, read 7 Dec 2026, less 'max', which no route
// may use. A route asking for any other effort is refused at load, since the vendor would answer
// 400 and the session would fall back. 'none' turns reasoning off and is sent as such.
// xAI's max_output_tokens does not cap reasoning tokens, so an xAI call with reasoning on has no
// worst-case cost to reserve: only grok-4.3, the one model that can turn reasoning off, is taken,
// and only with 'none'. Gemini 4 models cannot turn thinking off.
const REASONING: readonly Effort[] = ['low', 'medium', 'high', 'xhigh'];
const ACCEPTED_EFFORTS: Record<'openai' | 'xai' | 'google' | Exclude<SubscriptionCli, 'claude-cli'>, Record<string, readonly Effort[]>> = {
  openai: {
    'gpt-6-luna': ['none', 'low', 'medium', 'high', 'xhigh'],
    'gpt-6.1-terra': ['none', 'low', 'medium', 'high', 'xhigh'],
    'gpt-6.2-sol': ['low', 'medium', 'high', 'xhigh'],
    'gpt-6.2-astra': ['low', 'medium', 'high', 'xhigh'],
  },
  xai: {
    'grok-4.7': [],
    'grok-4.3': ['none'],
  },
  google: {
    'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
    'gemini-4-carbon': ['low', 'medium', 'high'],
    'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
    'gemini-3.8-flash': ['low', 'medium', 'high'],
  },
  // The models each CLI offers on its subscription, read 7 Dec 2026 from the CLI's own model list
  // (codex debug models, Grok's model cache, agy models), with the efforts it lists for each.
  // 'none' is refused: none of these CLIs can turn reasoning off.
  'codex-cli': {
    'gpt-6-luna': REASONING,
    'gpt-6-sol': REASONING,
    'gpt-6-astra': REASONING,
    'gpt-6.1-terra': REASONING,
    'gpt-6.1-sol': REASONING,
    'gpt-6.2-sol': REASONING,
    'gpt-6.2-astra': REASONING,
  },
  'grok-cli': {
    'grok-4.7': REASONING,
    'grok-4.7-build-fast': REASONING,
    'grok-4.6': REASONING,
    'grok-4.5': ['low', 'medium', 'high'],
  },
  // Antigravity also offers Claude models; this route takes Gemini models only. agy acp sets
  // thinking apart from the model, as its thought_level choice. On 7 Dec 2026 that choice offered
  // low, medium, high and xhigh with gemini-4-neon, and agy's combined model ids showed xhigh for
  // gemini-4-neon and gemini-4-hydrogen and only low to high for gemini-4-carbon.
  'antigravity-cli': {
    'gemini-4-neon': REASONING,
    'gemini-4-carbon': ['low', 'medium', 'high'],
    'gemini-4-hydrogen': REASONING,
  },
};

// Null when any effort may be sent: Claude models and OpenAI-compatible endpoints.
export function acceptedEfforts(provider: Provider, model: string): readonly Effort[] | null {
  if (provider === 'anthropic-api' || provider === 'claude-cli' || provider === 'openai-compatible') return null;
  const table = ACCEPTED_EFFORTS[provider];
  return Object.hasOwn(table, model) ? table[model] : [];
}

export function cliModels(provider: Exclude<SubscriptionCli, 'claude-cli'>): string[] {
  return Object.keys(ACCEPTED_EFFORTS[provider]);
}

export function registeredRates(provider: Provider, model: string): ModelRates | null {
  if (provider === 'openai-compatible' || isSubscriptionCli(provider)) return null;
  const table = REGISTRY[provider];
  return Object.hasOwn(table, model) ? table[model] : null;
}

export interface Usage {
  // Uncached prompt tokens.
  inputTokens: number;
  // Every generated token, reasoning and thinking included.
  outputTokens: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
}

// Micro-dollars = tokens * USD per 1M tokens, since 1 USD is 1,000,000 micro-dollars.
export function costMicros(model: ModelRates, usage: Usage): number {
  const cacheWrite = usage.cacheCreationInputTokens ?? 0;
  const cacheRead = usage.cacheReadInputTokens ?? 0;
  const promptTokens = usage.inputTokens + cacheWrite + cacheRead;
  const long = model.longFromPromptTokens !== undefined && promptTokens >= model.longFromPromptTokens;
  const inRate = long ? (model.longInputPerMillionUsd ?? model.inputPerMillionUsd) : model.inputPerMillionUsd;
  const outRate = long ? (model.longOutputPerMillionUsd ?? model.outputPerMillionUsd) : model.outputPerMillionUsd;
  const cwRate = long ? (model.longCacheWritePerMillionUsd ?? model.cacheWritePerMillionUsd) : model.cacheWritePerMillionUsd;
  const crRate = long ? (model.longCacheReadPerMillionUsd ?? model.cacheReadPerMillionUsd) : model.cacheReadPerMillionUsd;
  return Math.ceil(usage.inputTokens * inRate + usage.outputTokens * outRate + cacheWrite * cwRate + cacheRead * crRate);
}

// The most one call can be billed: UTF-8 bytes bound the prompt's token count from above (every
// token is at least one byte) and the call's own output limit bounds what it may generate. The
// output schema is sent with the prompt, so its bytes count too.
export function worstCaseCallMicros(model: ModelRates, prompt: { system: string; request: string; outputSchema?: Record<string, unknown> }, maxOutputTokens: number): number {
  const schemaBytes = prompt.outputSchema ? Buffer.byteLength(JSON.stringify(prompt.outputSchema), 'utf8') : 0;
  const maxInputTokens = Buffer.byteLength(prompt.system, 'utf8') + Buffer.byteLength(prompt.request, 'utf8') + schemaBytes + 256;
  return Math.max(1, costMicros(model, { inputTokens: maxInputTokens, outputTokens: maxOutputTokens }));
}
