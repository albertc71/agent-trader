import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadRiskConfig, RATINGS } from '../risk/config.ts';
import { openRiskStore } from '../risk/store.ts';
import { createSpendCap } from '../risk/spend.ts';
import type { Snapshot } from '../market/snapshot.ts';
import { openPlannerStore } from './store.ts';
import { sendWithClaudeApi, SpendCapError } from './claude-api.ts';
import { buildJevFallbackPlan } from './jev-fallback.ts';
import { ENTRY_CONDITIONS, MAX_POSITION_SHARE_PCT } from './schema.ts';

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
  const models = ['claude-haiku-4-5', 'claude-sonnet-4-5', 'claude-opus-4-5'] as const;

  await withTempDir(async (dir) => {
    for (let trial = 0; trial < 100; trial++) {
      const riskStore = openRiskStore(path.join(dir, `risk-${trial}.sqlite`));
      try {
        const spendCap = createSpendCap({ config: riskConfig, store: riskStore, now: () => new Date('2026-12-07T14:00:00.000Z') });
        const steps = 10 + Math.floor(rng() * 20);
        for (let s = 0; s < steps; s++) {
          const model = models[Math.floor(rng() * models.length)];
          const maxOutputTokens = 256 + Math.floor(rng() * 8192);
          const request = 'x'.repeat(100 + Math.floor(rng() * 4000));
          let called = false;
          try {
            await sendWithClaudeApi({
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
                    const outTok = Math.min(maxOutputTokens, 50 + Math.floor(rng() * maxOutputTokens));
                    return {
                      model,
                      content: [{ type: 'text', text: 'ok' }],
                      usage: { input_tokens: 200, output_tokens: outTok, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
                    };
                  },
                },
              }),
            });
            assert.equal(called, true);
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

test('Formal verification (property, seed 20261206, 500 generated snapshots): session plan invariants hold for all ratings, convictions, shares, and entry conditions', () => {
  const rng = mulberry32(20261206);
  const trends = ['20-day average above 50-day average', '20-day average at or below 50-day average', 'trend unknown'];
  const highs = ['above prior-day high', 'just below prior-day high', 'below prior-day high', 'prior-day high unknown'];
  const moves = ['up sharply on the day', 'up on the day', 'flat on the day', 'down on the day', 'down sharply on the day'];

  for (let i = 0; i < 500; i++) {
    const snap: Snapshot = {
      symbol: i % 2 === 0 ? 'AAPL' : 'VOD.L',
      market: i % 2 === 0 ? 'US' : 'UK',
      at: '2026-12-07T14:00:00.000Z',
      instrumentId: 1001,
      session: 'open',
      indicators: rng() < 0.1 ? null : {
        price: 150,
        priorHigh: 149,
        priorLow: 145,
        priorClose: 147,
        average20: 146,
        average50: 142,
        atr14: 3,
        sessionOpen: 148,
        sessionHigh: 151,
        sessionLow: 147,
        sessionToday: true,
        sessionComplete: true,
        minutesSinceOpen: 40,
        dayMovePct: 1,
        dayMoveAtr: 0.5,
        gapAtr: 0.2,
        volumeRatio: 1.1,
        volumeToday: 1100000,
        averageVolume20: 1000000,
        volumeDays: 20,
        completedDays: 50,
      },
      buckets: rng() < 0.1 ? null : {
        session: 'market open',
        quote: rng() < 0.15 ? 'no quote' : 'quote fresh',
        priorHigh: highs[Math.floor(rng() * highs.length)],
        priorLow: 'above prior-day low',
        average20: rng() < 0.3 ? 'near 20-day average' : 'above 20-day average',
        average50: 'above 50-day average',
        trend: trends[Math.floor(rng() * trends.length)],
        dayMove: moves[Math.floor(rng() * moves.length)],
        gap: 'no gap',
        volume: 'volume about usual',
        volatility: 'normal volatility',
      },
      news: [],
      filings: [],
    };
    const entryMatch = rng() < 0.2 ? null : rng();
    const contradicts = rng();
    const promotional = rng();
    const plan = buildJevFallbackPlan({
      date: '2026-12-07',
      market: snap.market === 'US' ? 'us' : 'uk',
      generatedAt: '2026-12-07T14:00:00.000Z',
      trigger: 'manual',
      snapshots: [snap],
      jevSignals: { [snap.symbol]: { symbol: snap.symbol, entryMatch, contradicts, promotional } },
    });
    const entry = plan.stocks[snap.symbol];
    assert.ok((RATINGS as readonly string[]).includes(entry.rating));
    assert.ok(entry.conviction >= -1 && entry.conviction <= 1);
    assert.ok(entry.positionSharePct >= 0 && entry.positionSharePct <= MAX_POSITION_SHARE_PCT);
    if (entry.rating !== 'Buy' && entry.rating !== 'Overweight') {
      assert.equal(entry.positionSharePct, 0);
    }
    assert.ok((ENTRY_CONDITIONS as readonly string[]).includes(entry.entryCondition));
  }
});
