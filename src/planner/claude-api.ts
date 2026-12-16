import { assertNoSaxoDataForModel } from '../broker/model-fence.ts';
import Anthropic from '@anthropic-ai/sdk';
import type { createSpendCap } from '../risk/spend.ts';
import { costMicros, registeredRates, worstCaseCallMicros } from '../llm/models.ts';
import type { ModelRates } from '../llm/models.ts';
import { clearedFetch } from '../market/cleared-fetch.ts';
import { isFeedClearanceError } from '../market/clearance.ts';
import type { FeedDataset } from '../market/clearance.ts';
import { requireBoundDeployment } from '../market/deployment-binding.ts';
import type { BoundDeployment } from '../market/deployment-binding.ts';

export type SpendCap = ReturnType<typeof createSpendCap>;

export class SpendCapError extends Error {}
export class ClaudeApiError extends Error {}

export type { ModelRates };

export function ratesForModel(model: string): ModelRates {
  const rates = registeredRates('anthropic-api', model);
  if (!rates) throw new ClaudeApiError(`Unpriced Anthropic model: ${model}`);
  return rates;
}

export function costMicrosForUsage(
  model: string,
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheCreationInputTokens?: number;
    cacheReadInputTokens?: number;
  },
): number {
  return costMicros(ratesForModel(model), usage);
}

export function worstCaseMicros(model: string, system: string, request: string, maxOutputTokens: number, outputSchema?: Record<string, unknown>): number {
  return worstCaseCallMicros(ratesForModel(model), { system, request, outputSchema }, maxOutputTokens);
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
  // Omitted means low, this planner's long-standing setting; 'none' sends no effort at all.
  effort?: 'none' | 'low' | 'medium' | 'high' | 'xhigh';
  timeoutMs?: number;
  signal?: AbortSignal;
  createClient?: (apiKey: string) => MessagesClient;
  licensed?: { binding: BoundDeployment; datasets: readonly FeedDataset[] };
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
  assertNoSaxoDataForModel(spec, 'Claude API request');
  if (!spec.apiKey || spec.apiKey.trim() === '') {
    throw new ClaudeApiError('Anthropic API key is missing');
  }
  spec.signal?.throwIfAborted();
  if (spec.licensed && spec.createClient) throw new ClaudeApiError('Licensed Claude cannot use a custom transport');
  const binding = spec.licensed ? requireBoundDeployment(spec.licensed.binding, 'anthropic-api', spec.apiKey) : undefined;
  const maxMicros = worstCaseMicros(spec.model, spec.system, spec.request, spec.maxOutputTokens, spec.outputSchema);
  const reservation = spec.spendCap.reservePlanningCall(maxMicros, spec.purpose);
  if (!reservation.allowed || reservation.reservationId === null) {
    throw new SpendCapError(reservation.reason ?? 'AI daily spend cap reached');
  }

  const guarded = spec.licensed && binding ? clearedFetch({ provider: 'anthropic-api', accountType: binding.accountType, accountEvidence: binding.accountEvidence, credential: { kind: 'bearer', key: spec.apiKey }, datasets: spec.licensed.datasets }) : undefined;
  const client = spec.createClient
    ? spec.createClient(spec.apiKey)
    : new Anthropic({ apiKey: spec.apiKey, timeout: spec.timeoutMs ?? 120_000, maxRetries: 0, ...(guarded ? { fetch: guarded, logLevel: 'off' as const } : {}) });

  let settled = false;
  try {
    const response = await client.messages.create(
      {
        model: spec.model,
        max_tokens: spec.maxOutputTokens,
        system: spec.system,
        messages: [{ role: 'user', content: spec.request }],
        output_config: {
          ...(spec.effort === 'none' ? {} : { effort: spec.effort ?? 'low' }),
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
    // A local clearance refusal or a non-retryable 4xx did not incur a charge; unknown outcomes keep their reservation.
    const status = (error as { status?: unknown })?.status;
    if (!settled && (isFeedClearanceError(error) || (typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429))) {
      spec.spendCap.settle(reservation.reservationId, 0);
    }
    throw error;
  }
}
