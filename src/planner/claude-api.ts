import Anthropic from '@anthropic-ai/sdk';
import type { createSpendCap } from '../risk/spend.ts';

export type SpendCap = ReturnType<typeof createSpendCap>;

export class SpendCapError extends Error {}
export class ClaudeApiError extends Error {}

export interface ModelRates {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
  cacheWritePerMillionUsd: number;
  cacheReadPerMillionUsd: number;
  longPromptThreshold?: number;
  longInputPerMillionUsd?: number;
  longOutputPerMillionUsd?: number;
  longCacheWritePerMillionUsd?: number;
  longCacheReadPerMillionUsd?: number;
}

// Published rates in USD per 1M tokens for OFTS-17's 5.5 models; unpriced models are refused.
const MODEL_RATES: Record<string, ModelRates> = {
  'claude-haiku-5-5': {
    inputPerMillionUsd: 0.10,
    outputPerMillionUsd: 0.50,
    cacheWritePerMillionUsd: 0.125,
    cacheReadPerMillionUsd: 0.01,
    longPromptThreshold: 100_000,
    longInputPerMillionUsd: 0.50,
    longOutputPerMillionUsd: 2.50,
    longCacheWritePerMillionUsd: 0.625,
    longCacheReadPerMillionUsd: 0.05,
  },
  'claude-sonnet-5-5': {
    inputPerMillionUsd: 2.00,
    outputPerMillionUsd: 10.00,
    cacheWritePerMillionUsd: 2.50,
    cacheReadPerMillionUsd: 0.20,
  },
  'claude-opus-5-5': {
    inputPerMillionUsd: 4.00,
    outputPerMillionUsd: 20.00,
    cacheWritePerMillionUsd: 5.00,
    cacheReadPerMillionUsd: 0.40,
  },
};

export function ratesForModel(model: string): ModelRates {
  const rates = Object.hasOwn(MODEL_RATES, model) ? MODEL_RATES[model] : undefined;
  if (!rates) throw new ClaudeApiError(`Unpriced Anthropic model: ${model}`);
  return rates;
}

// Micro-dollars = tokens * ratePerMillionUsd (since 1 USD = 1_000_000 micro-dollars).
export function costMicrosForUsage(
  model: string,
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheCreationInputTokens?: number;
    cacheReadInputTokens?: number;
  },
): number {
  const rates = ratesForModel(model);
  const cacheWrite = usage.cacheCreationInputTokens ?? 0;
  const cacheRead = usage.cacheReadInputTokens ?? 0;
  const promptTokens = usage.inputTokens + cacheWrite + cacheRead;
  const useLong = rates.longPromptThreshold !== undefined && promptTokens > rates.longPromptThreshold;
  const inRate = useLong ? (rates.longInputPerMillionUsd ?? rates.inputPerMillionUsd) : rates.inputPerMillionUsd;
  const outRate = useLong ? (rates.longOutputPerMillionUsd ?? rates.outputPerMillionUsd) : rates.outputPerMillionUsd;
  const cwRate = useLong ? (rates.longCacheWritePerMillionUsd ?? rates.cacheWritePerMillionUsd) : rates.cacheWritePerMillionUsd;
  const crRate = useLong ? (rates.longCacheReadPerMillionUsd ?? rates.cacheReadPerMillionUsd) : rates.cacheReadPerMillionUsd;
  const total =
    usage.inputTokens * inRate +
    usage.outputTokens * outRate +
    cacheWrite * cwRate +
    cacheRead * crRate;
  return Math.ceil(total);
}

// Conservative upper bound on a single call's cost in micro-dollars: UTF-8 byte length is an upper
// bound on input token count, and max_tokens bounds the output tokens the API can bill.
export function worstCaseMicros(model: string, system: string, request: string, maxOutputTokens: number): number {
  const maxInputTokens = Buffer.byteLength(system, 'utf8') + Buffer.byteLength(request, 'utf8') + 256;
  return Math.max(1, costMicrosForUsage(model, { inputTokens: maxInputTokens, outputTokens: maxOutputTokens }));
}

export interface MessagesClient {
  messages: {
    create(
      params: {
        model: string;
        max_tokens: number;
        system: string;
        messages: { role: 'user'; content: string }[];
        output_config?: {
          effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null;
          format?: { type: 'json_schema'; schema: Record<string, unknown> } | null;
        };
      },
      options?: { signal?: AbortSignal },
    ): Promise<{
      model?: string;
      stop_reason?: string | null;
      content: { type: string; text?: string }[];
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_creation_input_tokens?: number | null;
        cache_read_input_tokens?: number | null;
      };
    }>;
  };
}

export interface ClaudeApiSendSpec {
  apiKey: string;
  spendCap: SpendCap;
  model: string;
  system: string;
  request: string;
  maxOutputTokens: number;
  purpose: string;
  outputSchema?: Record<string, unknown>;
  effort?: 'low' | 'medium' | 'high';
  timeoutMs?: number;
  signal?: AbortSignal;
  createClient?: (apiKey: string) => MessagesClient;
}

export interface ClaudeApiResult {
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

export async function sendWithClaudeApi(spec: ClaudeApiSendSpec): Promise<ClaudeApiResult> {
  if (!spec.apiKey || spec.apiKey.trim() === '') {
    throw new ClaudeApiError('Anthropic API key is missing');
  }
  spec.signal?.throwIfAborted();
  const maxMicros = worstCaseMicros(spec.model, spec.system, spec.request, spec.maxOutputTokens);
  const reservation = spec.spendCap.reservePlanningCall(maxMicros, spec.purpose);
  if (!reservation.allowed || reservation.reservationId === null) {
    throw new SpendCapError(reservation.reason ?? 'AI daily spend cap reached');
  }

  const client = spec.createClient
    ? spec.createClient(spec.apiKey)
    : new Anthropic({ apiKey: spec.apiKey, timeout: spec.timeoutMs ?? 120_000, maxRetries: 0 });

  let settled = false;
  try {
    const response = await client.messages.create(
      {
        model: spec.model,
        max_tokens: spec.maxOutputTokens,
        system: spec.system,
        messages: [{ role: 'user', content: spec.request }],
        output_config: {
          effort: spec.effort ?? 'low',
          ...(spec.outputSchema ? { format: { type: 'json_schema', schema: spec.outputSchema } } : {}),
        },
      },
      spec.signal ? { signal: spec.signal } : undefined,
    );
    const inputTokens = response.usage?.input_tokens ?? 0;
    const outputTokens = response.usage?.output_tokens ?? 0;
    const cacheCreationInputTokens = response.usage?.cache_creation_input_tokens ?? 0;
    const cacheReadInputTokens = response.usage?.cache_read_input_tokens ?? 0;
    const costMicros = costMicrosForUsage(spec.model, {
      inputTokens,
      outputTokens,
      cacheCreationInputTokens,
      cacheReadInputTokens,
    });
    spec.spendCap.settle(reservation.reservationId, costMicros);
    settled = true;

    if (response.stop_reason === 'max_tokens') {
      throw new ClaudeApiError("the reply was cut off at Claude's output limit");
    }
    if (response.stop_reason === 'refusal') {
      throw new ClaudeApiError('Claude refused the planning request');
    }

    const text = response.content
      .filter((block): block is { type: 'text'; text: string } => block.type === 'text' && 'text' in block && typeof block.text === 'string')
      .map(block => block.text)
      .join('\n')
      .trim();
    if (!text) throw new ClaudeApiError('Anthropic API returned an empty text response');

    return {
      model: response.model ?? spec.model,
      text,
      usage: {
        inputTokens,
        outputTokens,
        cacheCreationInputTokens,
        cacheReadInputTokens,
        costMicros,
      },
    };
  } catch (error) {
    // A 4xx client/auth error (other than 408/429) was refused before billing, so release its reservation;
    // any other failure leaves the reservation in place so unknown charges still count toward the cap.
    const status = (error as { status?: unknown })?.status;
    if (!settled && typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429) {
      spec.spendCap.settle(reservation.reservationId, 0);
    }
    throw error;
  }
}
