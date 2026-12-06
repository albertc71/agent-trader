import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseRiskConfig, loadRiskConfig } from '../risk/config.ts';
import { londonDate, openRiskStore } from '../risk/store.ts';
import { createSpendCap } from '../risk/spend.ts';
import { copyAnthropicKey } from '../secrets.ts';
import type { Snapshot } from '../market/snapshot.ts';
import { loadPlannerConfig, parsePlannerConfig } from './config.ts';
import { ENTRY_CONDITIONS, extractJsonObject, parseSessionPlan } from './schema.ts';
import { openPlannerStore } from './store.ts';
import { sendWithClaudeApi, SpendCapError, worstCaseMicros } from './claude-api.ts';
import { buildJevFallbackPlan } from './jev-fallback.ts';
import { buildAnalystContext, runSessionPlan, runTradingAgentsPipeline } from './agents.ts';
import { admitEscalation, dueScheduledMarkets } from './scheduler.ts';

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-planner-test-'));
  return Promise.resolve().then(() => fn(dir)).finally(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
}

function makeSnapshot(symbol: string, market: 'US' | 'UK', overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    symbol,
    market,
    at: '2026-12-07T14:00:00.000Z',
    instrumentId: market === 'US' ? 1001 : 2001,
    session: 'open',
    indicators: {
      price: 200,
      priorHigh: 199,
      priorLow: 194,
      priorClose: 197,
      average20: 192,
      average50: 185,
      atr14: 4,
      sessionOpen: 198,
      sessionHigh: 201,
      sessionLow: 197.5,
      sessionToday: true,
      sessionComplete: true,
      minutesSinceOpen: 45,
      dayMovePct: 1.52,
      dayMoveAtr: 0.75,
      gapAtr: 0.25,
      volumeRatio: 1.4,
      volumeToday: 1400000,
      averageVolume20: 1000000,
      volumeDays: 20,
      completedDays: 50,
    },
    buckets: {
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
    },
    news: market === 'US'
      ? [{ headline: 'Apple ships update', publisher: 'Reuters', url: 'https://example.com/secret-web', ageMinutes: 25, age: 'under an hour old' }]
      : 'no licensed news feed; chart and plan only',
    filings: market === 'US'
      ? [{ headline: '8-K: Material event', publisher: 'SEC EDGAR', url: 'https://sec.gov/x', ageMinutes: 120, age: 'a few hours old' }]
      : 'no licensed news feed; chart and plan only',
    ...overrides,
  };
}

test('Spec config: default config/planner.json loads and invalid config is rejected', () => {
  const cfg = loadPlannerConfig();
  assert.equal(cfg.mode, 'claude-cli');
  assert.equal(cfg.schedule.ukTime, '07:30');
  assert.equal(cfg.schedule.usTime, '14:00');
  assert.equal(cfg.schedule.maxJevEscalationsPerDay, 4);
  assert.throws(() => parsePlannerConfig({ ...cfg, mode: 'unknown' }), /Planner mode/);
  assert.throws(() => parsePlannerConfig({ ...cfg, schedule: { ...cfg.schedule, ukTime: '25:00' } }), /HH:MM/);
});

test('Spec schema: extracts fenced JSON, validates menu/bounds, and zeroes share for Hold/Underweight/Sell', () => {
  const raw = '```json\n' + JSON.stringify({
    marketView: 'Constructive US open.',
    noTradeReasons: ['NVDA: extended'],
    stocks: {
      AAPL: {
        rating: 'Buy',
        conviction: 0.7,
        thesis: 'Breakout above prior-day high with above-usual volume.',
        entryCondition: 'breakout_above_prior_high',
        invalidation: 'Close below 197 prior close.',
        positionSharePct: 4.5,
      },
      NVDA: {
        rating: 'Hold',
        conviction: 0.1,
        thesis: 'Extended above 20-day average.',
        entryCondition: 'none',
        invalidation: 'Lose 50-day average.',
        positionSharePct: 3.0,
      },
    },
  }) + '\n```';

  const parsed = parseSessionPlan(extractJsonObject(raw), {
    date: '2026-12-07',
    market: 'us',
    generatedAt: '2026-12-07T14:00:00.000Z',
    trigger: 'scheduled',
    mode: 'claude-cli',
    symbols: ['AAPL', 'NVDA'],
    usage: { inputTokens: 10, outputTokens: 20, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0, calls: 7 },
  });

  assert.equal(parsed.stocks.AAPL.positionSharePct, 4.5);
  assert.equal(parsed.stocks.NVDA.positionSharePct, 0);
  assert.equal(parsed.ratings.AAPL, 'Buy');
  assert.equal(parsed.ratings.NVDA, 'Hold');

  assert.throws(() => parseSessionPlan({
    marketView: 'x',
    noTradeReasons: [],
    stocks: {
      AAPL: { rating: 'Buy', conviction: 1.5, thesis: 't', entryCondition: 'none', invalidation: 'i', positionSharePct: 2 },
    },
  }, {
    date: '2026-12-07', market: 'us', generatedAt: '2026-12-07T14:00:00.000Z', trigger: 'manual', mode: 'jev-only', symbols: ['AAPL'],
    usage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0, calls: 0 },
  }), /conviction/);

  assert.throws(() => parseSessionPlan({
    marketView: 'x',
    noTradeReasons: [],
    stocks: {
      AAPL: { rating: 'Buy', conviction: 0.5, thesis: 't', entryCondition: 'custom_condition', invalidation: 'i', positionSharePct: 2 },
    },
  }, {
    date: '2026-12-07', market: 'us', generatedAt: '2026-12-07T14:00:00.000Z', trigger: 'manual', mode: 'jev-only', symbols: ['AAPL'],
    usage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0, calls: 0 },
  }), /entryCondition/);
});

test('Spec Claude API & spend cap: counts tokens/cost, settles into RiskStore, and blocks over US$3/day before calling API', async () => {
  await withTempDir(async (dir) => {
    const riskConfig = loadRiskConfig();
    const riskStore = openRiskStore(path.join(dir, 'risk.sqlite'));
    const now = () => new Date('2026-12-07T14:00:00.000Z');
    const spendCap = createSpendCap({ config: riskConfig, store: riskStore, now });

    let apiCalls = 0;
    const res = await sendWithClaudeApi({
      apiKey: 'sk-ant-test-key',
      spendCap,
      model: 'claude-haiku-4-5',
      system: 'sys',
      request: 'req',
      maxOutputTokens: 1000,
      purpose: 'planner:us:chart-analyst',
      createClient: () => ({
        messages: {
          async create() {
            apiCalls += 1;
            return {
              model: 'claude-haiku-4-5',
              content: [{ type: 'text', text: 'analyst summary' }],
              usage: { input_tokens: 1000, output_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
            };
          },
        },
      }),
    });

    assert.equal(apiCalls, 1);
    assert.equal(res.text, 'analyst summary');
    assert.equal(res.usage.costMicros, 2800);
    assert.equal(spendCap.spentToday(), 2800);

    // Exhaust remaining budget up to US$3.00 so next worst-case reservation is refused before network.
    const capMicros = Math.round(riskConfig.aiDailySpendCapUsd * 1_000_000);
    spendCap.record(capMicros - 2800, 'fill-to-cap');
    await assert.rejects(
      () => sendWithClaudeApi({
        apiKey: 'sk-ant-test-key',
        spendCap,
        model: 'claude-opus-4-5',
        system: 'sys',
        request: 'req',
        maxOutputTokens: 1000,
        purpose: 'planner:us:portfolio-manager',
        createClient: () => ({
          messages: {
            async create() {
              apiCalls += 1;
              return { content: [{ type: 'text', text: 'should not run' }] };
            },
          },
        }),
      }),
      SpendCapError,
    );
    assert.equal(apiCalls, 1);
    assert.ok(worstCaseMicros('claude-opus-4-5', 'sys', 'req', 1000) > 0);
    riskStore.close();
  });
});

test('Spec TradingAgents pipeline: runs 3 analysts -> bull/bear -> research manager -> portfolio manager and strips URLs', async () => {
  const snapshots = [makeSnapshot('AAPL', 'US')];
  const ctx = buildAnalystContext(snapshots);
  assert.ok(!ctx.includes('https://example.com/secret-web'));
  assert.ok(ctx.includes('Apple ships update'));
  assert.ok(ctx.includes('"ageMinutes": 25'));

  const calls: { role: string; name: string }[] = [];
  const plan = await runTradingAgentsPipeline({
    date: '2026-12-07',
    market: 'us',
    generatedAt: '2026-12-07T14:00:00.000Z',
    trigger: 'scheduled',
    mode: 'claude-cli',
    snapshots,
    caller: {
      async call(spec) {
        calls.push({ role: spec.role, name: spec.name });
        if (spec.name === 'portfolio-manager') {
          return {
            text: JSON.stringify({
              marketView: 'Bullish US open.',
              noTradeReasons: [],
              stocks: {
                AAPL: {
                  rating: 'Overweight',
                  conviction: 0.65,
                  thesis: 'Above prior high on strong volume.',
                  entryCondition: 'breakout_above_prior_high',
                  invalidation: 'Below 197 prior close.',
                  positionSharePct: 3.5,
                },
              },
            }),
            usage: { inputTokens: 50, outputTokens: 40, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0 },
          };
        }
        return {
          text: `${spec.name} report`,
          usage: { inputTokens: 20, outputTokens: 10, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0 },
        };
      },
    },
  });

  assert.equal(calls.length, 7);
  assert.deepEqual(calls.slice(0, 3).map(c => c.role), ['analyst', 'analyst', 'analyst']);
  assert.deepEqual(calls.slice(3, 6).map(c => c.role), ['researcher', 'researcher', 'researcher']);
  assert.equal(calls[6].role, 'manager');
  assert.equal(plan.usage.calls, 7);
  assert.equal(plan.stocks.AAPL.rating, 'Overweight');
  assert.ok(ENTRY_CONDITIONS.includes(plan.stocks.AAPL.entryCondition));
});

test('Spec fallback & schedule: falls back to jev-only when claude-cli is off, schedules 07:30 UK / 14:00 US, and caps Jev escalations at 4/day', async () => {
  await withTempDir(async (dir) => {
    const cfg = loadPlannerConfig();
    const store = openPlannerStore(path.join(dir, 'planner.sqlite'));
    const snapshots = [makeSnapshot('AAPL', 'US')];

    const fallbackPlan = await runSessionPlan({
      config: cfg,
      store,
      market: 'us',
      trigger: 'scheduled',
      snapshots,
      jevSignals: { AAPL: { symbol: 'AAPL', entryMatch: 0.85, contradicts: 0.1, promotional: 0.1 } },
      now: () => new Date('2026-12-07T14:05:00.000Z'),
      checkCliState: async () => ({ state: 'off', account: null, note: 'not signed in' }),
    });
    assert.equal(fallbackPlan.mode, 'jev-only');
    assert.equal(fallbackPlan.fallbackFrom, 'claude-cli');
    assert.equal(fallbackPlan.stocks.AAPL.rating, 'Overweight');
    assert.equal(store.latestPlan('2026-12-07', 'us')?.mode, 'jev-only');

    // 07:30 UK on Monday 2026-12-07 (GMT = UTC)
    assert.deepEqual(dueScheduledMarkets(store, cfg, new Date('2026-12-07T07:35:00.000Z')), ['uk']);
    // US already has a scheduled plan on 2026-12-07, so 14:05 is not due again
    assert.deepEqual(dueScheduledMarkets(store, cfg, new Date('2026-12-07T14:05:00.000Z')), []);
    // Next day 14:05 UTC is due for US
    assert.deepEqual(dueScheduledMarkets(store, cfg, new Date('2026-12-08T14:05:00.000Z')), ['us']);
    // Weekend is never due
    assert.deepEqual(dueScheduledMarkets(store, cfg, new Date('2026-12-06T14:05:00.000Z')), []);

    // Jev escalation 4/day cap
    for (let i = 1; i <= 4; i++) {
      const adm = admitEscalation(store, cfg, new Date('2026-12-07T15:00:00.000Z'), `alert-${i}`);
      assert.equal(adm.admitted, true);
      assert.equal(adm.count, i);
    }
    const fifth = admitEscalation(store, cfg, new Date('2026-12-07T16:00:00.000Z'), 'alert-5');
    assert.equal(fifth.admitted, false);
    assert.equal(fifth.count, 4);

    // Build Jev fallback without signals on incomplete snapshot
    const emptyPlan = buildJevFallbackPlan({
      date: londonDate(new Date('2026-12-07T07:30:00.000Z')),
      market: 'uk',
      generatedAt: '2026-12-07T07:30:00.000Z',
      trigger: 'manual',
      snapshots: [makeSnapshot('VOD.L', 'UK', { indicators: null, buckets: null })],
    });
    assert.equal(emptyPlan.stocks['VOD.L'].rating, 'Hold');
    assert.equal(emptyPlan.stocks['VOD.L'].positionSharePct, 0);

    store.close();
  });
});

test('Spec Anthropic key copy: handles empty, whitespace, trailing newline, and Credential Manager failure', () => {
  const saved: Record<string, string> = {};
  class FakeEntry {
    account: string;
    constructor(_service: string, account: string) { this.account = account; }
    getPassword() { return saved[this.account] ?? null; }
    setPassword(v: string) { saved[this.account] = v; }
  }
  assert.equal(copyAnthropicKey(FakeEntry, undefined).code, 2);
  assert.equal(copyAnthropicKey(FakeEntry, '  sk-ant-1  ').code, 3);
  const ok = copyAnthropicKey(FakeEntry, 'sk-ant-123\r\n');
  assert.equal(ok.code, 0);
  assert.equal(saved['anthropic-api-key'], 'sk-ant-123');
});
