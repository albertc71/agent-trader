// Intent: p4-jev goal — per news item one request on jev-latest (7 questions with reversed ticker
// order, disagreement counts as none), per stock every 5 minutes one request on jev-latest
// (entry_match and invalidated), and input token cost at US$0.042 per million tokens.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { SystemOneRequest, SystemOneResult } from '@typesafe-ai/sdk';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { costMicrosFromInputTokens, createJevScreener, JEV_MODEL, JevSpendRefused } from './client.ts';
import type { SystemOneCaller } from './client.ts';
import type { Buckets } from '../market/buckets.ts';
import { loadRiskConfig } from '../risk/config.ts';
import { createSpendCap } from '../risk/spend.ts';
import { openRiskStore } from '../risk/store.ts';

const SAMPLE_BUCKETS: Buckets = {
  session: 'market open',
  quote: 'quote fresh',
  priorHigh: 'above prior-day high',
  priorLow: 'above prior-day low',
  average20: 'above 20-day average',
  average50: 'above 50-day average',
  trend: '20-day average above 50-day average',
  dayMove: 'up on the day',
  gap: 'no gap',
  volume: 'volume above usual',
  volatility: 'normal volatility',
};

function stubClient(handler: (request: SystemOneRequest) => Record<string, unknown>, inputTokens = 1000): {
  client: SystemOneCaller;
  calls: SystemOneRequest[];
} {
  const calls: SystemOneRequest[] = [];
  const client: SystemOneCaller = {
    async systemOne(request) {
      calls.push(request);
      return {
        model: request.model ?? JEV_MODEL,
        answers: handler(request) as SystemOneResult<typeof request.questions>['answers'],
        usage: { input_tokens: inputTokens, output_tokens: 12 },
      };
    },
  };
  return { client, calls };
}

test('Spec news screen: sends one request on jev-latest with untrusted state, reversed ticker choices, and 7 questions', async () => {
  const { client, calls } = stubClient(() => ({
    ticker_forward: { type: 'choice', choice: 'AAPL', confidence: 0.9, probabilities: {} },
    ticker_reversed: { type: 'choice', choice: 'AAPL', confidence: 0.9, probabilities: {} },
    material: { type: 'noul', noul: 0.62 },
    direction: { type: 'choice', choice: 'positive', confidence: 0.8, probabilities: {} },
    contradicts: { type: 'noul', noul: 0.12 },
    promo: { type: 'noul', noul: 0.05 },
    escalate: { type: 'noul', noul: 0.2 },
  }), 1000);

  const screener = createJevScreener({ client });
  const res = await screener.screenNewsItem({
    item: {
      headline: 'Apple expands Services bundle in Europe',
      summary: 'New subscription tier launches next month.',
      publisher: 'Reuters',
      source: 'finnhub',
      ageMinutes: 14,
      ageBucket: 'breaking, under 15 minutes old',
    },
    watchlist: ['AAPL', 'MSFT', 'NVDA'],
    theses: { AAPL: 'Services growth drives margins.' },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, 'jev-latest');

  const state = calls[0].state as Record<string, unknown>;
  assert.equal(typeof state.untrusted_notice, 'string');
  assert.match(String(state.untrusted_notice), /untrusted/i);
  assert.deepEqual(state.item, {
    headline: 'Apple expands Services bundle in Europe',
    summary: 'New subscription tier launches next month.',
    publisher: 'Reuters',
    source: 'finnhub',
    age_minutes: 14,
    age: 'breaking, under 15 minutes old',
  });
  assert.deepEqual(state.watchlist, ['AAPL', 'MSFT', 'NVDA']);
  assert.deepEqual(state.plan_theses, { AAPL: 'Services growth drives margins.' });

  assert.deepEqual(
    Object.keys(calls[0].questions).sort(),
    ['contradicts', 'direction', 'escalate', 'material', 'promo', 'ticker_forward', 'ticker_reversed'],
  );
  const forwardKeys = Object.keys((calls[0].questions.ticker_forward as { criteria: Record<string, unknown> }).criteria);
  const reversedKeys = Object.keys((calls[0].questions.ticker_reversed as { criteria: Record<string, unknown> }).criteria);
  assert.deepEqual(forwardKeys, ['AAPL', 'MSFT', 'NVDA', 'none']);
  assert.deepEqual(reversedKeys, ['none', 'NVDA', 'MSFT', 'AAPL']);
  assert.deepEqual(
    Object.keys((calls[0].questions.direction as { criteria: Record<string, unknown> }).criteria),
    ['positive', 'negative', 'mixed', 'neutral'],
  );

  assert.equal(res.ticker, 'AAPL');
  assert.equal(res.tickerAgreed, true);
  assert.equal(res.material, 0.62);
  assert.equal(res.direction, 'positive');
  assert.equal(res.contradicts, 0.12);
  assert.equal(res.promo, 0.05);
  assert.equal(res.escalate, 0.2);
  assert.equal(res.costMicros, 42);
});

test('Spec news screen: disagreement between forward and reversed ticker choices resolves to none', async () => {
  const { client } = stubClient(() => ({
    ticker_forward: { type: 'choice', choice: 'AAPL', confidence: 0.55, probabilities: {} },
    ticker_reversed: { type: 'choice', choice: 'MSFT', confidence: 0.52, probabilities: {} },
    material: { type: 'noul', noul: 0.4 },
    direction: { type: 'choice', choice: 'mixed', confidence: 0.6, probabilities: {} },
    contradicts: { type: 'noul', noul: 0.8 },
    promo: { type: 'noul', noul: 0.1 },
    escalate: { type: 'noul', noul: 0.75 },
  }));

  const res = await createJevScreener({ client }).screenNewsItem({
    item: { headline: 'Tech peers face supply shift', ageMinutes: 10, ageBucket: 'breaking, under 15 minutes old' },
    watchlist: ['AAPL', 'MSFT'],
    theses: { AAPL: 'Thesis A', MSFT: 'Thesis B' },
  });

  assert.equal(res.tickerForward, 'AAPL');
  assert.equal(res.tickerReversed, 'MSFT');
  assert.equal(res.tickerAgreed, false);
  assert.equal(res.ticker, 'none');
});

test('Spec chart screen: sends one request on jev-latest with code buckets and plan entry/invalidation text', async () => {
  const { client, calls } = stubClient(() => ({
    entry_match: { type: 'noul', noul: 0.85 },
    invalidated: { type: 'noul', noul: 0.15 },
  }), 500);

  const res = await createJevScreener({ client }).screenChart({
    symbol: 'AAPL',
    buckets: SAMPLE_BUCKETS,
    entry: 'Breakout above prior-day high with volume above usual.',
    invalidation: 'Close below 50-day average on heavy volume.',
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, 'jev-latest');
  assert.deepEqual(calls[0].state, {
    symbol: 'AAPL',
    buckets: SAMPLE_BUCKETS,
    plan: {
      entry: 'Breakout above prior-day high with volume above usual.',
      invalidation: 'Close below 50-day average on heavy volume.',
    },
  });
  assert.deepEqual(Object.keys(calls[0].questions).sort(), ['entry_match', 'invalidated']);
  assert.equal(calls[0].questions.entry_match.type, 'noul');
  assert.equal(calls[0].questions.invalidated.type, 'noul');
  assert.equal(res.entryMatch, 0.85);
  assert.equal(res.invalidated, 0.15);
  assert.equal(res.costMicros, 21);
});

test('Spec cost: US$0.042 per million input tokens, output free', () => {
  assert.equal(costMicrosFromInputTokens(1_000_000), 42_000);
  assert.equal(costMicrosFromInputTokens(0), 0);
  assert.equal(costMicrosFromInputTokens(null), 0);
});

test('Spec validation: out-of-range noul score throws RangeError', async () => {
  const { client } = stubClient(() => ({
    entry_match: { type: 'noul', noul: 1.5 },
    invalidated: { type: 'noul', noul: 0.1 },
  }));

  await assert.rejects(
    createJevScreener({ client }).screenChart({
      symbol: 'AAPL',
      buckets: SAMPLE_BUCKETS,
      entry: 'Entry',
      invalidation: 'Invalidation',
    }),
    RangeError,
  );
});

// Intent (Phase 0: unify Jev and Claude spend accounting): a Jev call is charged to the same daily
// AI spend ledger as the planner's paid calls; a call the ledger refuses is never sent.
test('Spec spend: a budgeted chart screen reserves on the AI spend ledger, settles at its real charge, and is not sent when refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jev-spend-'));
  const store = openRiskStore(join(dir, 'risk.sqlite'));
  const at = new Date('2026-12-07T15:00:00.000Z');
  try {
    const answers = () => ({ entry_match: { type: 'noul', noul: 0.9 }, invalidated: { type: 'noul', noul: 0.1 } });
    const chart = { symbol: 'AAPL', buckets: SAMPLE_BUCKETS, entry: 'Entry', invalidation: 'Invalidation' };

    // The shipped US$3 cap grants the call; 1000 input tokens settle at 42 micros.
    const granted = stubClient(answers, 1000);
    const ledger = createSpendCap({ config: loadRiskConfig(), store, now: () => at });
    await createJevScreener({ client: granted.client }).screenChart(chart, ledger);
    assert.equal(granted.calls.length, 1);
    assert.equal(store.spentOn('2026-12-07'), 42);

    // A US$0.00005 (50 micro) cap is below this call's worst case, so the ledger refuses it.
    const refused = stubClient(answers, 1000);
    const tight = createSpendCap({ config: { ...loadRiskConfig(), aiDailySpendCapUsd: 0.00005 }, store, now: () => new Date('2026-12-08T15:00:00.000Z') });
    await assert.rejects(createJevScreener({ client: refused.client }).screenChart(chart, tight), JevSpendRefused);
    assert.equal(refused.calls.length, 0);
    assert.equal(store.spentOn('2026-12-08'), 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
