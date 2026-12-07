// Intent: models beyond Claude can serve agent roles, while every paid provider shares the one
// US$3/day spend cap, and no accepted configuration routes a role to Fable (unless opted in),
// to Max effort, to an effort its model does not take, to an unpriced paid model, to a model a
// subscription CLI does not offer, or pairs a Strategy Author and Adversarial Validator from one
// provider family.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadRiskConfig } from '../risk/config.ts';
import { openRiskStore } from '../risk/store.ts';
import { createSpendCap } from '../risk/spend.ts';
import { sendWithClaudeApi, SpendCapError } from '../planner/claude-api.ts';
import { parseLlmConfig } from './config.ts';
import { createLlmCaller } from './caller.ts';
import type { FetchLike } from './http.ts';

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Published short-context USD per 1M tokens, read 7 Dec 2026 (test-owned, independent of models.ts).
const PUBLISHED = {
  'openai:gpt-6-luna': { provider: 'openai', model: 'gpt-6-luna', in: 0.10, out: 0.50 },
  'openai:gpt-6.2-astra': { provider: 'openai', model: 'gpt-6.2-astra', in: 8.00, out: 40.00 },
  'xai:grok-4.3': { provider: 'xai', model: 'grok-4.3', in: 1.25, out: 2.50, effort: 'none' },
  'google:gemini-4-neon': { provider: 'google', model: 'gemini-4-neon', in: 3.00, out: 15.00 },
  'google:gemini-4-carbon': { provider: 'google', model: 'gemini-4-carbon', in: 4.00, out: 20.00 },
  'google:gemini-4-hydrogen': { provider: 'google', model: 'gemini-4-hydrogen', in: 1.50, out: 7.50 },
  'anthropic-api:claude-haiku-5-5': { provider: 'anthropic-api', model: 'claude-haiku-5-5', in: 0.10, out: 0.50 },
  'anthropic-api:claude-opus-5-5': { provider: 'anthropic-api', model: 'claude-opus-5-5', in: 4.00, out: 20.00 },
} as const;

const SCHEMA = { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'], additionalProperties: false };
const TEXT = '{"summary":"ok"}';

test('Formal verification (property, seed 20261207, 100 call sequences of 20 to 59 calls across OpenAI, xAI, Gemini and the Anthropic API): no paid call starts once its worst case would pass the US$3 cap, and each charge is the published price of its usage', async () => {
  const rng = mulberry32(20261207);
  const keys = Object.keys(PUBLISHED) as (keyof typeof PUBLISHED)[];
  const roles: Record<string, unknown> = {};
  for (const key of keys) {
    const price: { provider: string; model: string; effort?: string } = PUBLISHED[key];
    roles[key.replace(/[:.]/g, '-')] = { provider: price.provider, model: price.model, effort: price.effort ?? 'low', maxOutputTokens: 16384 };
  }
  const llm = parseLlmConfig({
    allowFableModels: false,
    baseUrls: { openai: 'http://127.0.0.1:7101/v1', xai: 'http://127.0.0.1:7102/v1', google: 'http://127.0.0.1:7103/v1beta' },
    roles,
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-llm-formal-'));
  try {
    for (let trial = 0; trial < 100; trial++) {
      const store = openRiskStore(path.join(dir, `risk-${trial}.sqlite`));
      try {
        const spendCap = createSpendCap({ config: loadRiskConfig(), store, now: () => new Date('2026-12-07T14:00:00.000Z') });
        const steps = 20 + Math.floor(rng() * 40);
        for (let s = 0; s < steps; s++) {
          const key = keys[Math.floor(rng() * keys.length)];
          const price = PUBLISHED[key];
          const request = 'x'.repeat(500 + Math.floor(rng() * 20_000));
          const failure = rng() < 0.1 ? (rng() < 0.5 ? 400 : 500) : 0;
          // Usage within what was sent and what the call may generate, as a real vendor bills.
          const inTok = 50 + Math.floor(rng() * request.length);
          const outTok = Math.floor(rng() * 16384);
          let reached = false;
          const fetch: FetchLike = async (url) => {
            reached = true;
            const body = url.includes('7103')
              ? { candidates: [{ content: { parts: [{ text: TEXT }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: inTok, candidatesTokenCount: outTok } }
              : { status: 'completed', model: price.model, output: [{ type: 'message', content: [{ type: 'output_text', text: TEXT }] }], usage: { input_tokens: inTok, output_tokens: outTok } };
            return { status: failure || 200, body: new Response(JSON.stringify(body)).body };
          };
          const caller = createLlmCaller({
            routes: llm.roles,
            allowFableModels: false,
            spendCap,
            readKey: () => 'example-key',
            purposePrefix: `trial-${trial}`,
            timeoutMs: 10_000,
            maxOutputBytes: 262_144,
            fetch,
            sendApi: spec => sendWithClaudeApi({
              ...spec,
              createClient: () => ({
                messages: {
                  async create() {
                    reached = true;
                    if (failure) throw Object.assign(new Error('vendor error'), { status: failure });
                    return { model: price.model, stop_reason: 'end_turn', content: [{ type: 'text', text: TEXT }], usage: { input_tokens: inTok, output_tokens: outTok } };
                  },
                },
              }),
            }),
          });
          const before = spendCap.spentToday();
          try {
            const reply = await caller.call({ role: key.replace(/[:.]/g, '-'), name: 'n', system: 'sys', request, outputSchema: SCHEMA });
            assert.equal(failure, 0);
            assert.equal(reply.usage.costMicros, Math.ceil(inTok * price.in + outTok * price.out));
            assert.equal(spendCap.spentToday() - before, reply.usage.costMicros);
          } catch (error) {
            if (error instanceof SpendCapError) assert.equal(reached, false, 'a refused reservation never reaches the vendor');
            else {
              assert.notEqual(failure, 0, `unexpected ${(error as Error).message}`);
              if (failure === 400) assert.equal(spendCap.spentToday(), before);
            }
          }
          assert.ok(spendCap.spentToday() <= spendCap.capMicros, `spent ${spendCap.spentToday()} passed the cap ${spendCap.capMicros}`);
        }
      } finally {
        store.close();
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// Bounded: every provider, every kind of model name, every effort and both Fable settings for one
// role, then every pairing of route families for the Strategy Author and Adversarial Validator.
// The Codex, Grok and Antigravity CLIs run on the person's plans, so their "priced" model is one
// the plan offers and their "unpriced" model one it does not.
test('Formal verification (bounded, 9 providers x 4 model kinds x 6 efforts x 2 Fable settings, then all 10 x 10 Author/Validator pairings): a config loads only when no role is on Fable without opt-in, on Max effort, on an effort its model does not take, on an unpriced paid model or on a model its subscription CLI does not offer, and only when Author and Validator families differ', () => {
  const endpoints = {
    'local-llama': { baseUrl: 'http://127.0.0.1:11434/v1', family: 'meta', needsKey: false, prices: { 'llama-4-scout': { inputPerMillionUsd: 0, outputPerMillionUsd: 0 }, 'fable-distill': { inputPerMillionUsd: 0, outputPerMillionUsd: 0 } } },
    'azure-gpt': { baseUrl: 'https://example.openai.azure.com/openai/v1', family: 'openai', needsKey: true, prices: { 'gpt-6-luna': { inputPerMillionUsd: 0.10, outputPerMillionUsd: 0.50 } } },
  };
  // [priced model, Fable-named model, unpriced model, open alias] per provider, typed by hand.
  const models: Record<string, { priced: string; fable: string; unpriced: string; alias: string; endpoint?: string }> = {
    'anthropic-api': { priced: 'claude-opus-5-5', fable: 'claude-fable-5-2', unpriced: 'claude-haiku-4-5', alias: 'best' },
    'claude-cli': { priced: 'opus', fable: 'fable', unpriced: 'claude-opus-5-5', alias: 'best' },
    openai: { priced: 'gpt-6-luna', fable: 'fable-gpt', unpriced: 'gpt-4o', alias: 'best' },
    xai: { priced: 'grok-4.3', fable: 'grok-fable', unpriced: 'grok-2', alias: 'best' },
    google: { priced: 'gemini-4-neon', fable: 'gemini-fable', unpriced: 'gemini-1.5-pro', alias: 'best' },
    'openai-compatible': { priced: 'llama-4-scout', fable: 'fable-distill', unpriced: 'qwen-3', alias: 'best', endpoint: 'local-llama' },
    // grok-4.3 is on xAI's API but not on the grok.com plan.
    'codex-cli': { priced: 'gpt-6-luna', fable: 'gpt-fable', unpriced: 'gpt-4o', alias: 'best' },
    'grok-cli': { priced: 'grok-4.7', fable: 'grok-fable', unpriced: 'grok-4.3', alias: 'best' },
    'antigravity-cli': { priced: 'gemini-4-neon', fable: 'gemini-fable', unpriced: 'gemini-1.5-pro', alias: 'best' },
  };
  const efforts = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
  // Efforts the vendor documents for each priced model (Claude and compatible endpoints take any);
  // Codex's and Grok's efforts are those each CLI's model list showed on 7 Dec 2026, and
  // Antigravity's the thinking levels agy acp offered with gemini-4-neon that day.
  const takes: Record<string, string[]> = {
    openai: ['none', 'low', 'medium', 'high', 'xhigh'],
    xai: ['none'],
    google: ['low', 'medium', 'high', 'xhigh'],
    'codex-cli': ['low', 'medium', 'high', 'xhigh'],
    'grok-cli': ['low', 'medium', 'high', 'xhigh'],
    'antigravity-cli': ['low', 'medium', 'high', 'xhigh'],
  };
  let cases = 0;
  for (const [provider, names] of Object.entries(models)) {
    for (const kind of ['priced', 'fable', 'unpriced', 'alias'] as const) {
      for (const effort of efforts) {
        for (const allowFableModels of [false, true]) {
          const model = names[kind];
          const route = { provider, model, effort, maxOutputTokens: 4096, ...(names.endpoint ? { endpoint: names.endpoint } : {}) };
          // claude-cli runs on the person's plan, so every name is "priced"; an open alias is unknown elsewhere.
          const priced = provider === 'claude-cli' || kind === 'priced' || (provider === 'openai-compatible' && kind === 'fable');
          const expected = effort !== 'max'
            && (allowFableModels || (kind !== 'fable' && !(provider === 'claude-cli' && kind === 'alias')))
            && priced
            && (kind !== 'priced' || !takes[provider] || takes[provider].includes(effort));
          let loaded = false;
          try {
            parseLlmConfig({ allowFableModels, endpoints, roles: { analyst: route } });
            loaded = true;
          } catch (error) {
            assert.ok(error instanceof Error);
          }
          assert.equal(loaded, expected, `${provider} ${model} effort ${effort} allowFable ${allowFableModels}`);
          cases += 1;
        }
      }
    }
  }
  assert.equal(cases, 9 * 4 * 6 * 2);

  const routes: Record<string, { family: string; route: Record<string, unknown> }> = {
    'anthropic-api': { family: 'anthropic', route: { provider: 'anthropic-api', model: 'claude-opus-5-5' } },
    'claude-cli': { family: 'anthropic', route: { provider: 'claude-cli', model: 'opus' } },
    openai: { family: 'openai', route: { provider: 'openai', model: 'gpt-6-luna' } },
    xai: { family: 'xai', route: { provider: 'xai', model: 'grok-4.3', effort: 'none' } },
    google: { family: 'google', route: { provider: 'google', model: 'gemini-4-neon' } },
    'local-llama': { family: 'meta', route: { provider: 'openai-compatible', endpoint: 'local-llama', model: 'llama-4-scout' } },
    'azure-gpt': { family: 'openai', route: { provider: 'openai-compatible', endpoint: 'azure-gpt', model: 'gpt-6-luna' } },
    'codex-cli': { family: 'openai', route: { provider: 'codex-cli', model: 'gpt-6-luna' } },
    'grok-cli': { family: 'xai', route: { provider: 'grok-cli', model: 'grok-4.7' } },
    'antigravity-cli': { family: 'google', route: { provider: 'antigravity-cli', model: 'gemini-4-neon' } },
  };
  let pairs = 0;
  for (const author of Object.values(routes)) {
    for (const validator of Object.values(routes)) {
      const config = {
        allowFableModels: false,
        endpoints,
        roles: {
          strategyAuthor: { effort: 'high', ...author.route, maxOutputTokens: 4096 },
          adversarialValidator: { effort: 'high', ...validator.route, maxOutputTokens: 4096 },
        },
      };
      const loads = (() => { try { parseLlmConfig(config); return true; } catch { return false; } })();
      assert.equal(loads, author.family !== validator.family, `${JSON.stringify(author.route)} vs ${JSON.stringify(validator.route)}`);
      pairs += 1;
    }
  }
  assert.equal(pairs, 100);
});
