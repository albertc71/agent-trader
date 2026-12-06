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
}

// List rates in USD per 1M tokens for Anthropic models; unknown models fall back to Opus rates
// so worst-case reservations never undercount spend.
const MODEL_RATES: Record<string, ModelRates> = {
  haiku: { inputPerMillionUsd: 0.80, outputPerMillionUsd: 4.00, cacheWritePerMillionUsd: 1.00, cacheReadPerMillionUsd: 0.08 },
  sonnet: { inputPerMillionUsd: 3.00, outputPerMillionUsd: 15.00, cacheWritePerMillionUsd: 3.75, cacheReadPerMillionUsd: 0.30 },
  opus: { inputPerMillionUsd: 15.00, outputPerMillionUsd: 75.00, cacheWritePerMillionUsd: 18.75, cacheReadPerMillionUsd: 1.50 },
};

export function ratesForModel(model: string): ModelRates {
  const lower = model.toLowerCase();
  if (lower.includes('haiku')) return MODEL_RATES.haiku;
  if (lower.includes('sonnet')) return MODEL_RATES.sonnet;
  return MODEL_RATES.opus;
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
  const total =
    usage.inputTokens * rates.inputPerMillionUsd +
    usage.outputTokens * rates.outputPerMillionUsd +
    (usage.cacheCreationInputTokens ?? 0) * rates.cacheWritePerMillionUsd +
    (usage.cacheReadInputTokens ?? 0) * rates.cacheReadPerMillionUsd;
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
      },
      options?: { signal?: AbortSignal },
    ): Promise<{
      model?: string;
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
