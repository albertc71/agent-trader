// Wire formats for the HTTP vendors. Every request asks for JSON matching the caller's schema and
// carries no tools, so a model can only answer in text. Requests are not retried: a lost answer
// may still be billed, and the spend ledger keeps its reservation for exactly that case.
import type { Effort, Usage } from './models.ts';

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{
  status: number;
  body: ReadableStream<Uint8Array> | null;
}>;

export interface WireRequest {
  baseUrl: string;
  apiKey: string | null;
  model: string;
  system: string;
  request: string;
  outputSchema: Record<string, unknown>;
  maxOutputTokens: number;
  effort: Effort;
  signal: AbortSignal;
  maxResponseBytes: number;
  fetch: FetchLike;
}

export interface WireResult {
  model: string;
  text: string;
  // Null when the vendor's answer carried no usage; the caller then charges the full reservation.
  usage: Usage | null;
  stop: 'complete' | 'max_tokens' | 'refused' | 'other';
}

export class HttpStatusError extends Error {
  status: number;
  constructor(vendor: string, status: number) {
    // The vendor's error text is not kept: it can echo the request.
    super(`${vendor} answered HTTP ${status}`);
    this.status = status;
  }
}

export class WireError extends Error {}

async function readCapped(body: ReadableStream<Uint8Array> | null, limit: number, vendor: string): Promise<string> {
  if (!body) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > limit) {
      await reader.cancel().catch(() => undefined);
      throw new WireError(`${vendor} answer is over ${limit} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function postJson(vendor: string, url: string, headers: Record<string, string>, body: unknown, req: WireRequest): Promise<Record<string, unknown>> {
  const res = await req.fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: req.signal,
  });
  const text = await readCapped(res.body, req.maxResponseBytes, vendor);
  if (res.status < 200 || res.status >= 300) throw new HttpStatusError(vendor, res.status);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new WireError(`${vendor} answer is not JSON`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new WireError(`${vendor} answer is not a JSON object`);
  return parsed as Record<string, unknown>;
}

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);

function splitUsage(prompt: number | null, cached: number | null, output: number | null): Usage | null {
  if (prompt === null || output === null) return null;
  const cacheRead = Math.min(cached ?? 0, prompt);
  return { inputTokens: prompt - cacheRead, outputTokens: output, cacheReadInputTokens: cacheRead };
}

// OpenAI and xAI Responses API.
export async function sendResponses(vendor: 'OpenAI' | 'xAI', req: WireRequest): Promise<WireResult> {
  if (!req.apiKey) throw new WireError(`${vendor} API key is missing`);
  const answer = await postJson(vendor, `${req.baseUrl}/responses`, { authorization: `Bearer ${req.apiKey}` }, {
    model: req.model,
    instructions: req.system,
    input: req.request,
    max_output_tokens: req.maxOutputTokens,
    store: false,
    text: { format: { type: 'json_schema', name: 'agent_reply', schema: req.outputSchema, strict: true } },
    // Every registered OpenAI and xAI model takes a reasoning effort, 'none' included where the
    // config loader allowed it, and leaving it out would run the vendor's default instead.
    reasoning: { effort: req.effort },
  }, req);
  const usage = obj(answer.usage);
  // xAI reports reasoning tokens beside output_tokens; OpenAI counts them inside it.
  const reasoning = vendor === 'xAI' ? count(obj(usage?.output_tokens_details)?.reasoning_tokens) ?? 0 : 0;
  const output = count(usage?.output_tokens);
  const texts: string[] = [];
  let refused = false;
  for (const item of arr(answer.output)) {
    const message = obj(item);
    if (message?.type !== 'message') continue;
    for (const part of arr(message.content)) {
      const p = obj(part);
      if (p?.type === 'output_text' && typeof p.text === 'string') texts.push(p.text);
      if (p?.type === 'refusal') refused = true;
    }
  }
  const incomplete = obj(answer.incomplete_details);
  const stop: WireResult['stop'] = answer.status === 'completed'
    ? (refused ? 'refused' : 'complete')
    : incomplete?.reason === 'max_output_tokens' ? 'max_tokens' : refused ? 'refused' : 'other';
  return {
    model: typeof answer.model === 'string' ? answer.model : req.model,
    text: texts.join('\n').trim(),
    usage: splitUsage(count(usage?.input_tokens), count(obj(usage?.input_tokens_details)?.cached_tokens), output === null ? null : output + reasoning),
    stop,
  };
}

// Any OpenAI-compatible Chat Completions endpoint.
export async function sendChatCompletions(req: WireRequest): Promise<WireResult> {
  const vendor = 'OpenAI-compatible endpoint';
  const answer = await postJson(vendor, `${req.baseUrl}/chat/completions`, req.apiKey ? { authorization: `Bearer ${req.apiKey}` } : {}, {
    model: req.model,
    messages: [
      { role: 'system', content: req.system },
      { role: 'user', content: req.request },
    ],
    max_tokens: req.maxOutputTokens,
    response_format: { type: 'json_schema', json_schema: { name: 'agent_reply', schema: req.outputSchema, strict: true } },
    ...(req.effort === 'none' ? {} : { reasoning_effort: req.effort }),
  }, req);
  const choice = obj(arr(answer.choices)[0]);
  const message = obj(choice?.message);
  const usage = obj(answer.usage);
  const refused = typeof message?.refusal === 'string' && message.refusal !== '';
  const stop: WireResult['stop'] = refused ? 'refused'
    : choice?.finish_reason === 'stop' ? 'complete'
      : choice?.finish_reason === 'length' ? 'max_tokens' : 'other';
  return {
    model: typeof answer.model === 'string' ? answer.model : req.model,
    text: typeof message?.content === 'string' ? message.content.trim() : '',
    usage: splitUsage(count(usage?.prompt_tokens), count(obj(usage?.prompt_tokens_details)?.cached_tokens), count(usage?.completion_tokens)),
    stop,
  };
}

const GEMINI_BLOCKED = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY']);

// Google Gemini API generateContent. Thinking tokens are billed as output. Google documents that
// the output limit covers thinking for its Interactions API; the generateContent reference does
// not say, so a reply that bills past the reservation is charged in full and the ledger records it.
export async function sendGemini(req: WireRequest): Promise<WireResult> {
  if (!req.apiKey) throw new WireError('Gemini API key is missing');
  const answer = await postJson('Gemini API', `${req.baseUrl}/models/${encodeURIComponent(req.model)}:generateContent`, { 'x-goog-api-key': req.apiKey }, {
    systemInstruction: { parts: [{ text: req.system }] },
    contents: [{ role: 'user', parts: [{ text: req.request }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseJsonSchema: req.outputSchema,
      maxOutputTokens: req.maxOutputTokens,
      // The generateContent reference lists thinkingLevel values in upper case.
      ...(req.effort === 'none' ? {} : { thinkingConfig: { thinkingLevel: req.effort.toUpperCase() } }),
    },
  }, req);
  const candidate = obj(arr(answer.candidates)[0]);
  const parts = arr(obj(candidate?.content)?.parts).map(obj);
  const text = parts.filter(p => p && p.thought !== true && typeof p.text === 'string').map(p => p!.text as string).join('').trim();
  const reason = candidate?.finishReason;
  const blocked = typeof obj(answer.promptFeedback)?.blockReason === 'string' || (typeof reason === 'string' && GEMINI_BLOCKED.has(reason));
  const stop: WireResult['stop'] = blocked ? 'refused'
    : reason === 'STOP' ? 'complete'
      : reason === 'MAX_TOKENS' ? 'max_tokens' : 'other';
  const usage = obj(answer.usageMetadata);
  const candidates = count(usage?.candidatesTokenCount);
  const thoughts = count(usage?.thoughtsTokenCount) ?? 0;
  return {
    model: typeof answer.modelVersion === 'string' ? answer.modelVersion : req.model,
    text,
    usage: splitUsage(count(usage?.promptTokenCount), count(usage?.cachedContentTokenCount), candidates === null ? null : candidates + thoughts),
    stop,
  };
}
