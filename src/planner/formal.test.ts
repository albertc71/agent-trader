import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadRiskConfig, RATINGS } from '../risk/config.ts';
import { openRiskStore } from '../risk/store.ts';
import { createSpendCap } from '../risk/spend.ts';
import { openPlannerStore } from './store.ts';
import { sendWithClaudeApi, SpendCapError } from './claude-api.ts';
import { emptyUsage, ENTRY_CONDITIONS, MAX_POSITION_SHARE_PCT, parseSessionPlan } from './schema.ts';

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

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-planner-formal-'));
  return Promise.resolve().then(() => fn(dir)).finally(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
}

// Anthropic's published 5.5 rates (test-owned expected charges, independent of claude-api.ts).
const PUBLISHED_RATES = {
  'claude-haiku-5-5': { in: 0.10, out: 0.50 },
  'claude-sonnet-5-5': { in: 2.00, out: 10.00 },
  'claude-opus-5-5': { in: 4.00, out: 20.00 },
} as const;

test('Formal verification (bounded, 1 to 10 escalation attempts across reopens and day boundaries): at most 4 Jev escalations admitted per London day', async () => {
  await withTempDir((dir) => {
    const dbPath = path.join(dir, 'planner.sqlite');
    let store = openPlannerStore(dbPath);
    try {
      const day1 = new Date('2026-12-07T10:00:00.000Z');
      const day2 = new Date('2026-12-08T10:00:00.000Z');

      let day1Admitted = 0;
      for (let i = 0; i < 10; i++) {
        if (i === 3 || i === 6) {
          store.close();
          store = openPlannerStore(dbPath);
        }
        const res = store.admitJevEscalation(new Date(day1.getTime() + i * 60_000), `reason-${i}`, 4);
        if (res.admitted) day1Admitted += 1;
        assert.ok(res.count <= 4, `day1 count ${res.count} exceeded 4`);
      }
      assert.equal(day1Admitted, 4);
      assert.equal(store.escalationsOn('2026-12-07'), 4);

      let day2Admitted = 0;
      for (let i = 0; i < 6; i++) {
        const res = store.admitJevEscalation(new Date(day2.getTime() + i * 60_000), `day2-${i}`, 4);
        if (res.admitted) day2Admitted += 1;
        assert.ok(res.count <= 4, `day2 count ${res.count} exceeded 4`);
      }
      assert.equal(day2Admitted, 4);
    } finally {
      store.close();
    }
  });
});

test('Formal verification (property, seed 20261206, 100 call sequences): paid API calls never start once worst-case reservation would exceed the US$3 daily cap', async () => {
  const rng = mulberry32(20261206);
  const riskConfig = loadRiskConfig();
  const capMicros = Math.round(riskConfig.aiDailySpendCapUsd * 1_000_000);
  const models = ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'] as const;

  await withTempDir(async (dir) => {
    for (let trial = 0; trial < 100; trial++) {
      const riskStore = openRiskStore(path.join(dir, `risk-${trial}.sqlite`));
      try {
        const spendCap = createSpendCap({ config: riskConfig, store: riskStore, now: () => new Date('2026-12-07T14:00:00.000Z') });
        const steps = 30 + Math.floor(rng() * 40);
        for (let s = 0; s < steps; s++) {
          const model = models[Math.floor(rng() * models.length)];
          const maxOutputTokens = 4096 + Math.floor(rng() * 12289);
          const request = 'x'.repeat(200 + Math.floor(rng() * 8000));
          let called = false;
          let expectedCharge = 0;
          try {
            const res = await sendWithClaudeApi({
              apiKey: 'sk-ant-test',
              spendCap,
              model,
              system: 'sys',
              request,
              maxOutputTokens,
              purpose: `trial-${trial}-${s}`,
              createClient: () => ({
                messages: {
                  async create() {
                    called = true;
                    const inTok = 200;
                    const outTok = Math.min(maxOutputTokens, Math.floor(maxOutputTokens * (0.4 + 0.6 * rng())));
                    expectedCharge = Math.ceil(inTok * PUBLISHED_RATES[model].in + outTok * PUBLISHED_RATES[model].out);
                    return {
                      model,
                      stop_reason: 'end_turn',
                      content: [{ type: 'text', text: 'ok' }],
                      usage: { input_tokens: inTok, output_tokens: outTok, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
                    };
                  },
                },
              }),
            });
            assert.equal(called, true);
            assert.equal(res.usage.costMicros, expectedCharge);
          } catch (error) {
            assert.ok(error instanceof SpendCapError);
            assert.equal(called, false, 'API client must never be called when spend cap refuses');
          }
          assert.ok(spendCap.spentToday() <= capMicros, `spentToday ${spendCap.spentToday()} exceeded cap ${capMicros}`);
        }
      } finally {
        riskStore.close();
      }
    }
  });
});

test('Formal verification (property, seed 20261206, 500 raw plans): parseSessionPlan refuses invalid inputs and enforces rating, conviction, share, and entry menu bounds', () => {
  const rng = mulberry32(20261206);
  const candidateRatings = [...RATINGS, 'StrongBuy', '', null, 123];
  const candidateEntries = [...ENTRY_CONDITIONS, 'pullback_to_50_avg', 'custom', '', null];
  const envelope = {
    date: '2026-12-07',
    market: 'us' as const,
    generatedAt: '2026-12-07T14:00:00.000Z',
    trigger: 'manual' as const,
    mode: 'claude-api' as const,
    symbols: ['AAPL'],
    usage: emptyUsage(),
  };

  for (let i = 0; i < 500; i++) {
    const rating = candidateRatings[Math.floor(rng() * candidateRatings.length)];
    const conviction = rng() < 0.2 ? (rng() < 0.5 ? -1.5 : 1.5) : (rng() * 2 - 1);
    const positionSharePct = rng() < 0.2 ? (rng() < 0.5 ? -1 : 7) : rng() * 5;
    const entryCondition = candidateEntries[Math.floor(rng() * candidateEntries.length)];
    const thesis = rng() < 0.1 ? '   ' : 'Momentum thesis';
    const invalidation = rng() < 0.1 ? '' : 'Below prior low';
    const marketView = rng() < 0.1 ? '' : 'Neutral session';
    const raw = {
      marketView,
      noTradeReasons: rng() < 0.1 ? 'not-an-array' : ['none'],
      stocks: {
        AAPL: { rating, conviction, thesis, entryCondition, invalidation, positionSharePct },
      },
    };

    try {
      const plan = parseSessionPlan(raw, envelope);
      const entry = plan.stocks.AAPL;
      assert.ok((RATINGS as readonly string[]).includes(entry.rating));
      assert.ok(entry.conviction >= -1 && entry.conviction <= 1);
      assert.ok(entry.positionSharePct >= 0 && entry.positionSharePct <= MAX_POSITION_SHARE_PCT);
      if (entry.rating !== 'Buy' && entry.rating !== 'Overweight') {
        assert.equal(entry.positionSharePct, 0);
      }
      assert.ok((ENTRY_CONDITIONS as readonly string[]).includes(entry.entryCondition));
    } catch (error) {
      assert.ok(error instanceof TypeError || error instanceof RangeError);
    }
  }
});
