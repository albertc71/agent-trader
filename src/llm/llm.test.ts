// Intent: models beyond Claude (ChatGPT, Grok, Gemini and OpenAI-compatible endpoints) can serve any
// agent role, with one US$3/day spend cap across every paid provider,
// per-role provider/model/effort, Fable excluded by default, Max effort refused, zero-tool JSON
// output, keys only from Credential Manager, and different provider families for the Strategy
// Author and the Adversarial Validator.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadRiskConfig } from '../risk/config.ts';
import { openRiskStore } from '../risk/store.ts';
import { createSpendCap } from '../risk/spend.ts';
import { sendWithClaudeApi, SpendCapError } from '../planner/claude-api.ts';
import { claudeArgs } from '../planner/claude-cli.ts';
import { loadPlannerConfig, parsePlannerConfig } from '../planner/config.ts';
import { copyLlmKey, readLlmKey } from '../secrets.ts';
import { loadLlmConfig, parseLlmConfig } from './config.ts';
import type { Route } from './config.ts';
import { createLlmCaller } from './caller.ts';
import type { FetchLike } from './http.ts';
import { ModelPolicyError } from './models.ts';

const REPLY_SCHEMA = {
  type: 'object',
  properties: { summary: { type: 'string' }, keyPoints: { type: 'array', items: { type: 'string' } } },
  required: ['summary', 'keyPoints'],
  additionalProperties: false,
};
const REPLY = JSON.stringify({ summary: 'Holding above the prior-day high.', keyPoints: ['volume above usual'] });

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-llm-test-'));
  return Promise.resolve().then(() => fn(dir)).finally(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
}

interface Seen { url: string; headers: Record<string, string>; body: Record<string, unknown> }

// Vendor stand-in: answers with each vendor's documented reply shape and records every request.
function vendors(answers: Record<string, { status?: number; body: unknown }>) {
  const seen: Seen[] = [];
  const fetch: FetchLike = async (url, init) => {
    seen.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const host = Object.keys(answers).find(prefix => url.startsWith(prefix));
    if (!host) throw new Error(`unexpected request to ${url}`);
    const answer = answers[host];
    return { status: answer.status ?? 200, body: new Response(JSON.stringify(answer.body)).body };
  };
  return { fetch, seen };
}

const OPENAI_REPLY = {
  id: 'resp_01', object: 'response', status: 'completed', model: 'gpt-6-luna',
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: REPLY, annotations: [] }] }],
  usage: { input_tokens: 1200, input_tokens_details: { cached_tokens: 200 }, output_tokens: 300, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 1500 },
};
const XAI_REPLY = {
  id: 'resp_x1', object: 'response', status: 'completed', model: 'grok-4.3',
  output: [
    { type: 'reasoning', summary: [] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: REPLY }] },
  ],
  usage: { input_tokens: 2000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 500, output_tokens_details: { reasoning_tokens: 320 } },
};
const GEMINI_REPLY = {
  candidates: [{ content: { role: 'model', parts: [{ text: 'weighing the setup', thought: true }, { text: REPLY }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 1500, cachedContentTokenCount: 500, candidatesTokenCount: 400, thoughtsTokenCount: 100, totalTokenCount: 2000 },
  modelVersion: 'gemini-4-neon',
};

const LLM_JSON = {
  allowFableModels: false,
  baseUrls: { openai: 'http://127.0.0.1:7101/v1', xai: 'http://127.0.0.1:7102/v1', google: 'http://127.0.0.1:7103/v1beta' },
  endpoints: {
    'local-llama': { baseUrl: 'http://127.0.0.1:11434/v1', family: 'meta', needsKey: false, prices: { 'llama-4-scout': { inputPerMillionUsd: 0, outputPerMillionUsd: 0 } } },
  },
  roles: {
    analyst: { provider: 'openai', model: 'gpt-6-luna', effort: 'none', maxOutputTokens: 4096 },
    researcher: { provider: 'xai', model: 'grok-4.3', effort: 'none', maxOutputTokens: 4096 },
    manager: { provider: 'google', model: 'gemini-4-neon', effort: 'medium', maxOutputTokens: 8192 },
    local: { provider: 'openai-compatible', endpoint: 'local-llama', model: 'llama-4-scout', effort: 'none', maxOutputTokens: 2048 },
    strategyAuthor: { provider: 'google', model: 'gemini-4-neon', effort: 'high', maxOutputTokens: 16384 },
    adversarialValidator: { provider: 'anthropic-api', model: 'claude-opus-5-5', effort: 'high', maxOutputTokens: 16384 },
  },
};

const STORED_KEYS: Record<string, string> = { openai: 'sk-openai-example', xai: 'xai-example', google: 'gemini-example', 'anthropic-api': 'sk-ant-example' };
const readKey = (route: Route) => STORED_KEYS[route.provider] ?? null;

async function withSpend<T>(fn: (spendCap: ReturnType<typeof createSpendCap>) => Promise<T>): Promise<T> {
  return withTempDir(async (dir) => {
    const store = openRiskStore(path.join(dir, 'risk.sqlite'));
    try {
      return await fn(createSpendCap({ config: loadRiskConfig(), store, now: () => new Date('2026-12-07T14:00:00.000Z') }));
    } finally {
      store.close();
    }
  });
}

test('Spec providers: OpenAI, xAI, Gemini and an OpenAI-compatible endpoint each get their own wire format, no tools, and a charge at the published price', async () => {
  const llm = parseLlmConfig(LLM_JSON);
  const stand = vendors({
    'http://127.0.0.1:7101/': { body: OPENAI_REPLY },
    'http://127.0.0.1:7102/': { body: XAI_REPLY },
    'http://127.0.0.1:7103/': { body: GEMINI_REPLY },
    'http://127.0.0.1:11434/': { body: { id: 'c1', model: 'llama-4-scout', choices: [{ index: 0, message: { role: 'assistant', content: REPLY }, finish_reason: 'stop' }], usage: { prompt_tokens: 900, completion_tokens: 120 } } },
  });
  await withSpend(async (spendCap) => {
    const caller = createLlmCaller({ routes: llm.roles, allowFableModels: false, spendCap, readKey, purposePrefix: 'test', timeoutMs: 10_000, maxOutputBytes: 262_144, fetch: stand.fetch });
    const ask = (role: string) => caller.call({ role, name: `${role}:AAPL`, system: 'You are an analyst.', request: 'Snapshot', outputSchema: REPLY_SCHEMA });

    const openai = await ask('analyst');
    const xai = await ask('researcher');
    const gemini = await ask('manager');
    const local = await ask('local');
    for (const reply of [openai, xai, gemini, local]) assert.equal(reply.text, REPLY);

    // Published per-1M rates (7 Dec 2026): gpt-6-luna $0.10 in / $0.01 cached / $0.50 out;
    // grok-4.3 $1.25 in / $2.50 out, its reasoning tokens reported beside output_tokens and billed
    // as output; gemini-4-neon $3.00 in / $0.15 cached / $15.00 out (thinking billed as output).
    assert.equal(openai.usage.costMicros, 1000 * 0.10 + 200 * 0.01 + 300 * 0.50);
    assert.equal(xai.usage.costMicros, 2000 * 1.25 + (500 + 320) * 2.50);
    assert.equal(gemini.usage.costMicros, 1000 * 3.00 + 500 * 0.15 + 500 * 15.00);
    assert.equal(local.usage.costMicros, 0);
    assert.equal(spendCap.spentToday(), 252 + 4550 + 10575);

    const [o, x, g, l] = stand.seen;
    assert.equal(o.url, 'http://127.0.0.1:7101/v1/responses');
    assert.equal(o.headers.authorization, 'Bearer sk-openai-example');
    assert.deepEqual(o.body.text, { format: { type: 'json_schema', name: 'agent_reply', schema: REPLY_SCHEMA, strict: true } });
    assert.equal(o.body.max_output_tokens, 4096);
    assert.equal(o.body.store, false);
    assert.deepEqual(o.body.reasoning, { effort: 'none' });

    assert.equal(x.url, 'http://127.0.0.1:7102/v1/responses');
    assert.equal(x.headers.authorization, 'Bearer xai-example');
    assert.deepEqual(x.body.reasoning, { effort: 'none' });

    assert.equal(g.url, 'http://127.0.0.1:7103/v1beta/models/gemini-4-neon:generateContent');
    assert.equal(g.headers['x-goog-api-key'], 'gemini-example');
    assert.equal('authorization' in g.headers, false);
    assert.deepEqual(g.body.generationConfig, { responseMimeType: 'application/json', responseJsonSchema: REPLY_SCHEMA, maxOutputTokens: 8192, thinkingConfig: { thinkingLevel: 'MEDIUM' } });

    assert.equal(l.url, 'http://127.0.0.1:11434/v1/chat/completions');
    assert.equal('authorization' in l.headers, false);
    assert.equal(l.body.max_tokens, 2048);

    for (const request of stand.seen) {
      assert.equal('tools' in request.body, false);
      assert.equal(JSON.stringify(request.body).includes('tool'), false);
    }
  });
});

test('Spec spend cap: a paid call that would pass US$3 is refused before any request leaves, and failures settle by what the vendor can have billed', async () => {
  const llm = parseLlmConfig(LLM_JSON);
  await withSpend(async (spendCap) => {
    const refused = vendors({ 'http://127.0.0.1:7101/': { status: 400, body: { error: { message: 'bad schema' } } } });
    const base = { routes: llm.roles, allowFableModels: false, spendCap, readKey, purposePrefix: 'test', timeoutMs: 10_000, maxOutputBytes: 262_144 };
    const ask = (fetch: FetchLike, role = 'analyst') => createLlmCaller({ ...base, fetch }).call({ role, name: 'n', system: 's', request: 'r', outputSchema: REPLY_SCHEMA });

    // A 400 is refused before billing, so its reservation is released.
    await assert.rejects(ask(refused.fetch), /HTTP 400/);
    assert.equal(spendCap.spentToday(), 0);

    // A 500 may have been billed, so the reservation keeps counting in full.
    const failed = vendors({ 'http://127.0.0.1:7103/': { status: 500, body: {} } });
    await assert.rejects(ask(failed.fetch, 'manager'), /HTTP 500/);
    const afterFailure = spendCap.spentToday();
    assert.ok(afterFailure > 0);

    // An answer with no usage is charged its whole reservation.
    const noUsage = vendors({ 'http://127.0.0.1:7102/': { body: { ...XAI_REPLY, usage: undefined } } });
    await ask(noUsage.fetch, 'researcher');
    const reservedXai = spendCap.spentToday() - afterFailure;
    assert.ok(reservedXai > 4096 * 2.50, 'charged at least the 4096 output tokens it could bill');

    // A reply cut off at the output limit is charged and then refused.
    const cut = vendors({ 'http://127.0.0.1:7101/': { body: { ...OPENAI_REPLY, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } } });
    await assert.rejects(ask(cut.fetch), /cut off/);

    // Fill the day to US$3: the next paid call never reaches the vendor.
    spendCap.record(spendCap.capMicros - spendCap.spentToday(), 'fill-to-cap');
    const late = vendors({ 'http://127.0.0.1:7103/': { body: GEMINI_REPLY } });
    await assert.rejects(ask(late.fetch, 'manager'), SpendCapError);
    assert.equal(late.seen.length, 0);
    assert.equal(spendCap.spentToday(), spendCap.capMicros);
  });
});

test('Spec config guards: Fable, Max effort, an effort the model does not take, an unpriced model, a remote plain-http address and a same-family Author and Validator are each refused', () => {
  const role = (route: Record<string, unknown>) => parseLlmConfig({ ...LLM_JSON, roles: { analyst: route } });
  assert.throws(() => role({ provider: 'anthropic-api', model: 'claude-fable-5-2', effort: 'high', maxOutputTokens: 4096 }), ModelPolicyError);
  assert.throws(() => role({ provider: 'claude-cli', model: 'fable', effort: 'high', maxOutputTokens: 4096 }), /Fable models are excluded/);
  assert.throws(() => role({ provider: 'claude-cli', model: 'best', effort: 'high', maxOutputTokens: 4096 }), /can resolve to a Fable model/);
  assert.throws(() => role({ provider: 'google', model: 'gemini-4-neon', effort: 'max', maxOutputTokens: 4096 }), /effort max is not allowed/);
  // Efforts each vendor documents per model: gpt-6.2-sol cannot turn reasoning off, gemini-4-carbon
  // stops at high, and xAI reasoning is uncapped by max_output_tokens, so only grok-4.3 with none loads.
  assert.throws(() => role({ provider: 'openai', model: 'gpt-6.2-sol', effort: 'none', maxOutputTokens: 4096 }), /takes effort low, medium, high, xhigh, not none/);
  assert.throws(() => role({ provider: 'google', model: 'gemini-4-carbon', effort: 'xhigh', maxOutputTokens: 4096 }), /takes effort low, medium, high, not xhigh/);
  assert.throws(() => role({ provider: 'xai', model: 'grok-4.3', effort: 'low', maxOutputTokens: 4096 }), /takes effort none, not low/);
  assert.throws(() => role({ provider: 'xai', model: 'grok-4.7', effort: 'high', maxOutputTokens: 4096 }), /cannot turn reasoning off/);
  assert.throws(() => role({ provider: 'openai', model: 'gpt-4o', effort: 'low', maxOutputTokens: 4096 }), /not in the price registry/);
  assert.throws(() => role({ provider: 'openai-compatible', endpoint: 'local-llama', model: 'qwen-3', effort: 'none', maxOutputTokens: 4096 }), /no price/);
  assert.throws(() => parseLlmConfig({ ...LLM_JSON, baseUrls: { openai: 'http://api.example.com/v1' } }), /https/);
  assert.throws(() => parseLlmConfig({
    ...LLM_JSON,
    roles: {
      strategyAuthor: { provider: 'claude-cli', model: 'opus', effort: 'high', maxOutputTokens: 4096 },
      adversarialValidator: { provider: 'anthropic-api', model: 'claude-sonnet-5-5', effort: 'high', maxOutputTokens: 4096 },
    },
  }), /different provider family/);

  // Opting in allows a Fable route on the person's own Claude plan; a paid Fable call still has no price.
  const optIn = parseLlmConfig({ ...LLM_JSON, allowFableModels: true, roles: { analyst: { provider: 'claude-cli', model: 'fable', effort: 'high', maxOutputTokens: 4096 } } });
  assert.equal(optIn.roles.analyst.model, 'fable');
  assert.throws(() => parseLlmConfig({ ...LLM_JSON, allowFableModels: true, roles: { analyst: { provider: 'anthropic-api', model: 'claude-fable-5-2', effort: 'high', maxOutputTokens: 4096 } } }), /price registry/);

  // The planner's own Claude model lists refuse Fable too.
  const planner = loadPlannerConfig();
  assert.throws(() => parsePlannerConfig({ ...planner, cliModels: { ...planner.cliModels, manager: 'fable' } }), /Fable models are excluded/);

  // The shipped config/llm.json loads and pairs a Gemini Author with a Claude Validator.
  const shipped = loadLlmConfig();
  assert.equal(shipped.allowFableModels, false);
  assert.notEqual(shipped.roles.strategyAuthor.family, shipped.roles.adversarialValidator.family);
});

test('Spec Claude routes: claude -p gets the role effort with tools off, the paid API gets it in output_config, and a Fable answer is refused', async () => {
  const args = claudeArgs('sys', 'opus', REPLY_SCHEMA, 'high');
  assert.deepEqual(args.slice(args.indexOf('--effort'), args.indexOf('--effort') + 2), ['--effort', 'high']);
  assert.deepEqual(args.slice(args.indexOf('--tools'), args.indexOf('--tools') + 2), ['--tools', '']);
  assert.equal(claudeArgs('sys', 'opus', REPLY_SCHEMA, 'none').includes('--effort'), false);

  const llm = parseLlmConfig({
    ...LLM_JSON,
    roles: {
      local: { provider: 'claude-cli', model: 'sonnet', effort: 'high', maxOutputTokens: 4096 },
      paid: { provider: 'anthropic-api', model: 'claude-sonnet-5-5', effort: 'medium', maxOutputTokens: 4096 },
    },
  });
  await withSpend(async (spendCap) => {
    const cliEfforts: unknown[] = [];
    let apiEffort: unknown;
    let answering = 'claude-sonnet-5-5';
    const caller = createLlmCaller({
      routes: llm.roles,
      allowFableModels: false,
      spendCap,
      readKey: route => (route.provider === 'anthropic-api' ? 'sk-ant-example' : null),
      purposePrefix: 'test',
      timeoutMs: 10_000,
      maxOutputBytes: 262_144,
      claudeProgram: { command: ['claude'], env: {} },
      sendCli: async (_program, spec) => {
        cliEfforts.push(spec.effort);
        return { model: answering, text: REPLY, usage: { inputTokens: 10, outputTokens: 10, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 } };
      },
      sendApi: spec => sendWithClaudeApi({
        ...spec,
        createClient: () => ({
          messages: {
            async create(params) {
              apiEffort = params.output_config?.effort;
              return { model: params.model, stop_reason: 'end_turn', content: [{ type: 'text', text: REPLY }], usage: { input_tokens: 10, output_tokens: 10 } };
            },
          },
        }),
      }),
    });
    const call = (role: string) => caller.call({ role, name: role, system: 's', request: 'r', outputSchema: REPLY_SCHEMA });
    assert.equal((await call('local')).usage.costMicros, 0);
    assert.deepEqual(cliEfforts, ['high']);
    await call('paid');
    assert.equal(apiEffort, 'medium');
    answering = 'claude-fable-5-2';
    await assert.rejects(call('local'), /Fable model claude-fable-5-2, which is excluded/);
  });
});

test('Spec keys: provider keys are read from Credential Manager only, never from the environment, and the copy prints no key', () => {
  const store = new Map<string, string>();
  class Entry {
    readonly key: string;
    constructor(service: string, account: string) { this.key = `${service}/${account}`; }
    getPassword() { return store.get(this.key) ?? null; }
    setPassword(value: string) { store.set(this.key, value); }
  }
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'sk-from-environment';
  try {
    assert.equal(readLlmKey(Entry, 'openai'), null);
  } finally {
    if (previous === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous;
  }
  const copied = copyLlmKey(Entry, 'sk-openai-stored\n', 'openai');
  assert.equal(copied.code, 0);
  assert.equal(copied.message.includes('sk-openai-stored'), false);
  assert.equal(readLlmKey(Entry, 'openai'), 'sk-openai-stored');
  assert.equal(copyLlmKey(Entry, 'local-key', 'openai-compatible', 'local-llama').code, 0);
  assert.deepEqual([...store.keys()].sort(), ['agent-trader/openai-api-key', 'agent-trader/openai-compatible-local-llama-api-key']);
  assert.equal(readLlmKey(Entry, 'google'), null);
});

test('Spec redirects: a vendor answer that redirects is not followed, so the key never reaches another address', async () => {
  const http = await import('node:http');
  const reached: string[] = [];
  const other = http.createServer((req, res) => { reached.push(String(req.headers['x-goog-api-key'])); res.end('{}'); });
  await new Promise<void>(resolve => other.listen(0, '127.0.0.1', resolve));
  const otherPort = (other.address() as { port: number }).port;
  const vendor = http.createServer((_req, res) => { res.writeHead(307, { location: `http://127.0.0.1:${otherPort}/v1beta/models/gemini-4-neon:generateContent` }); res.end(); });
  await new Promise<void>(resolve => vendor.listen(0, '127.0.0.1', resolve));
  const vendorPort = (vendor.address() as { port: number }).port;
  try {
    const llm = parseLlmConfig({ ...LLM_JSON, baseUrls: { ...LLM_JSON.baseUrls, google: `http://127.0.0.1:${vendorPort}/v1beta` } });
    await withSpend(async (spendCap) => {
      const caller = createLlmCaller({ routes: llm.roles, allowFableModels: false, spendCap, readKey, purposePrefix: 'test', timeoutMs: 10_000, maxOutputBytes: 262_144 });
      await assert.rejects(caller.call({ role: 'manager', name: 'n', system: 's', request: 'r', outputSchema: REPLY_SCHEMA }));
    });
    assert.deepEqual(reached, []);
  } finally {
    vendor.close();
    other.close();
  }
});
