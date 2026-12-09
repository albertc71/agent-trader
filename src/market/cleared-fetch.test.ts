import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clearedFetch } from './cleared-fetch.ts';
import { createJevClient, createJevScreener } from '../jev/client.ts';
import { noul, TypeSafeClient } from '@typesafe-ai/sdk';
import { makeDeploymentBindingRecord, verifyDeploymentBinding } from './deployment-binding.ts';
import { sendWithClaudeApi } from '../planner/claude-api.ts';
import { openRiskStore } from '../risk/store.ts';
import { createSpendCap } from '../risk/spend.ts';
import { loadRiskConfig } from '../risk/config.ts';

const accountEvidence = 'Generated account proof';
const bindingFor = (provider: string) => verifyDeploymentBinding(makeDeploymentBindingRecord(provider, 'personal', 'stand-in-key', accountEvidence), 'stand-in-key');

test('approved licensed-feed plan: an uncleared actual endpoint or model receives no request', async () => {
  let calls = 0;
  const guarded = clearedFetch({ provider: 'example', accountType: 'personal', accountEvidence, credential: { kind: 'api-key', key: 'stand-in-key' }, datasets: ['daily-bars'], fetch: async () => { calls++; return new Response('{}'); } });
  for (const endpoint of ['https://api.example.invalid/v1/messages', 'https://override.example.invalid/v1/messages']) {
    for (const model of ['example-model', 'other-model']) {
      await assert.rejects(guarded(endpoint, { method: 'POST', headers: { 'x-api-key': 'stand-in-key' }, body: JSON.stringify({ model, messages: ['generated'] }) }), /not cleared/);
    }
  }
  assert.equal(calls, 0);
  await assert.rejects(guarded('https://api.example.invalid/v1/messages', { method: 'POST', headers: { 'x-api-key': 'different-key' }, body: JSON.stringify({ model: 'example-model' }) }), /credential does not match/);
  await assert.rejects(guarded('https://api.example.invalid/v1/messages', { method: 'POST', headers: { 'x-api-key': 'stand-in-key', authorization: 'Bearer other' }, body: JSON.stringify({ model: 'example-model' }) }), /credential does not match/);
  await assert.rejects(guarded('https://api.example.invalid/v1/messages', { method: 'POST', headers: { 'x-api-key': 'stand-in-key' }, body: '{}' }), /identify its model/);
  assert.equal(calls, 0);
});

test('approved licensed-feed plan: Claude SDK override is denied before a network request', async () => {
  const prior = process.env.ANTHROPIC_BASE_URL;
  process.env.ANTHROPIC_BASE_URL = 'https://override.example.invalid';
  const store = openRiskStore(':memory:');
  try {
    const spendCap = createSpendCap({ config: loadRiskConfig(), store, now: () => new Date('2026-12-07T14:35:00Z') });
    await assert.rejects(sendWithClaudeApi({ apiKey: 'stand-in-key', spendCap, model: 'claude-haiku-5-5', system: 'Generated', request: 'Generated', maxOutputTokens: 100, purpose: 'test', licensed: { binding: bindingFor('anthropic-api'), datasets: ['daily-bars'] } }), error => error instanceof Error && error.cause instanceof Error && /not cleared for daily-bars/.test(error.cause.message));
    assert.equal(store.spentOn('2026-12-07'), 0);
  } finally {
    store.close();
    if (prior === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = prior;
  }
});

test('approved licensed-feed plan: Jev SDK override is denied before a network request', async () => {
  const licensed = { binding: bindingFor('typesafe'), datasets: ['five-minute-bars', 'daily-bars', 'latest-price', 'company-news'] as const };
  assert.throws(() => createJevClient({ apiKey: 'different-stand-in-key', licensed }), /not bound/);
  const client = createJevClient({ apiKey: 'stand-in-key', baseURL: 'https://override.example.invalid', licensed });
  await assert.rejects(client.systemOne({ model: 'jev-latest', state: { headline: 'Generated company news' }, questions: { material: noul('Is this material?') } }), /requires a verified feed request/);
  const guarded = clearedFetch({ provider: 'typesafe', accountType: 'personal', accountEvidence, credential: { kind: 'bearer', key: 'stand-in-key' }, datasets: ['five-minute-bars', 'daily-bars', 'latest-price', 'company-news'] });
  const sdk = new TypeSafeClient({ apiKey: 'stand-in-key', baseURL: 'https://override.example.invalid', defaultModel: 'jev-latest', ...({ retry: { maxRetries: 0 }, compression: false } as const), fetch: (input, init) => guarded(input, init) });
  await assert.rejects(sdk.systemOne({ model: 'jev-latest', state: { headline: 'Generated company news' }, questions: { material: noul('Is this material?') } }), /not cleared for five-minute-bars/);
  const screener = createJevScreener({ client });
  await assert.rejects(screener.screenNewsItem({ item: { headline: 'Generated company news', ageMinutes: 1, ageBucket: 'just now' }, watchlist: ['ACME'], theses: { ACME: 'Generated thesis' } }), /requires a verified feed news input/);
});
