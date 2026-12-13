import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadRiskConfig } from '../risk/config.ts';
import { londonDate, openRiskStore } from '../risk/store.ts';
import { createSpendCap } from '../risk/spend.ts';
import { copyAnthropicKey } from '../secrets.ts';
import type { Snapshot } from '../market/snapshot.ts';
import { loadPlannerConfig, parsePlannerConfig } from './config.ts';
import { ENTRY_CONDITIONS, extractJsonObject, parseSessionPlan } from './schema.ts';
import { openPlannerStore } from './store.ts';
import { ClaudeApiError, sendWithClaudeApi, SpendCapError, worstCaseMicros } from './claude-api.ts';
import { buildJevFallbackPlan } from './jev-fallback.ts';
import { buildAnalystContext, runSessionPlan, runTradingAgentsPipeline, sessionPlanJsonSchema } from './agents.ts';
import { admitEscalation, dueScheduledMarkets } from './scheduler.ts';
import { parseLlmConfig } from '../llm/config.ts';
import type { FetchLike } from '../llm/http.ts';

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

test('Spec config: default config/planner.json uses 5.5 API models, jevFallbackCanPermitBuys=false, and invalid config is rejected', () => {
  const cfg = loadPlannerConfig();
  assert.equal(cfg.mode, 'claude-cli');
  assert.equal(cfg.jevFallbackCanPermitBuys, false);
  assert.deepEqual(cfg.apiModels, {
    analyst: 'claude-haiku-5-5',
    researcher: 'claude-sonnet-5-5',
    manager: 'claude-opus-5-5',
  });
  assert.equal(cfg.schedule.ukTime, '07:30');
  assert.equal(cfg.schedule.usTime, '09:00');
  assert.equal(cfg.schedule.timeZone, 'market');
  assert.throws(() => parsePlannerConfig({ ...cfg, mode: 'unknown' }), /Planner mode/);
  assert.throws(() => parsePlannerConfig({ ...cfg, schedule: { ...cfg.schedule, ukTime: '25:00' } }), /HH:MM/);
});

test('Spec schema: fixed 4-entry menu, validates bounds, and zeroes share for Hold/Underweight/Sell', () => {
  assert.deepEqual(ENTRY_CONDITIONS, [
    'breakout_above_prior_high',
    'pullback_to_20_avg',
    'gap_holding_after_30_minutes',
    'none',
  ]);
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
      AAPL: { rating: 'Buy', conviction: 0.5, thesis: 't', entryCondition: 'pullback_to_50_avg', invalidation: 'i', positionSharePct: 2 },
    },
  }, {
    date: '2026-12-07', market: 'us', generatedAt: '2026-12-07T14:00:00.000Z', trigger: 'manual', mode: 'jev-only', symbols: ['AAPL'],
    usage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0, calls: 0 },
  }), /entryCondition/);
});

test('Spec Claude API & spend cap: uses 5.5 rates, sends structured output_config, rejects max_tokens/unpriced, and enforces US$3/day cap', async () => {
  await withTempDir(async (dir) => {
    const riskConfig = loadRiskConfig();
    const riskStore = openRiskStore(path.join(dir, 'risk.sqlite'));
    try {
      const now = () => new Date('2026-12-07T14:00:00.000Z');
      const spendCap = createSpendCap({ config: riskConfig, store: riskStore, now });

      let apiCalls = 0;
      let seenOutputConfig: unknown = null;
      const schema = { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'], additionalProperties: false };
      const res = await sendWithClaudeApi({
        apiKey: 'sk-ant-test-key',
        spendCap,
        model: 'claude-haiku-5-5',
        system: 'sys',
        request: 'req',
        maxOutputTokens: 4096,
        purpose: 'planner:us:technical-analyst:AAPL',
        outputSchema: schema,
        createClient: () => ({
          messages: {
            async create(params) {
              apiCalls += 1;
              seenOutputConfig = params.output_config;
              return {
                model: 'claude-haiku-5-5',
                stop_reason: 'end_turn',
                content: [{ type: 'text', text: '{"summary":"ok","keyPoints":[]}' }],
                usage: { input_tokens: 1000, output_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
              };
            },
          },
        }),
      });

      assert.equal(apiCalls, 1);
      // Haiku 5.5 published rate: 1000 * $0.10/1M + 500 * $0.50/1M = 100 + 250 = 350 micro-dollars.
      assert.equal(res.usage.costMicros, 350);
      assert.equal(spendCap.spentToday(), 350);
      assert.deepEqual(seenOutputConfig, { effort: 'low', format: { type: 'json_schema', schema } });

      // Unpriced model is refused before any API call.
      await assert.rejects(
        () => sendWithClaudeApi({
          apiKey: 'sk-ant-test-key',
          spendCap,
          model: 'claude-haiku-4-5',
          system: 'sys',
          request: 'req',
          maxOutputTokens: 1024,
          purpose: 'unpriced',
          createClient: () => ({
            messages: {
              async create() {
                apiCalls += 1;
                return { content: [{ type: 'text', text: 'should not run' }] };
              },
            },
          }),
        }),
        ClaudeApiError,
      );
      assert.equal(apiCalls, 1);

      // max_tokens stop_reason is treated as a failed call.
      await assert.rejects(
        () => sendWithClaudeApi({
          apiKey: 'sk-ant-test-key',
          spendCap,
          model: 'claude-sonnet-5-5',
          system: 'sys',
          request: 'req',
          maxOutputTokens: 4096,
          purpose: 'truncated',
          createClient: () => ({
            messages: {
              async create() {
                return {
                  model: 'claude-sonnet-5-5',
                  stop_reason: 'max_tokens',
                  content: [{ type: 'text', text: '{"summary":"cut' }],
                  usage: { input_tokens: 100, output_tokens: 4096 },
                };
              },
            },
          }),
        }),
        /output limit/,
      );

      // Exhaust remaining budget up to US$3.00 so next worst-case reservation is refused before network.
      const capMicros = Math.round(riskConfig.aiDailySpendCapUsd * 1_000_000);
      spendCap.record(capMicros - spendCap.spentToday(), 'fill-to-cap');
      const callsBefore = apiCalls;
      await assert.rejects(
        () => sendWithClaudeApi({
          apiKey: 'sk-ant-test-key',
          spendCap,
          model: 'claude-opus-5-5',
          system: 'sys',
          request: 'req',
          maxOutputTokens: 4096,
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
      assert.equal(apiCalls, callsBefore);
      assert.ok(worstCaseMicros('claude-opus-5-5', 'sys', 'req', 4096) > 0);
      // Intent (Phase 0 spend accounting): the structured output schema is billed as input, so the
      // reservation covers it. Opus 5.5 input is US$4/M (4 micros a token), output US$20/M:
      // (3 + 3 + 256) tokens x 4 + 10 x 20 = 1248 without a schema; the 17-byte schema adds 68.
      assert.equal(worstCaseMicros('claude-opus-5-5', 'sys', 'req', 10), 1248);
      assert.equal(worstCaseMicros('claude-opus-5-5', 'sys', 'req', 10, { type: 'object' }), 1316);
    } finally {
      riskStore.close();
    }
  });
});

// Intent (Phase 0 hygiene): no licensed feed carries UK news or filings, so a UK session must not
// pay for news and fundamentals analyst calls that could only read empty lists.
test('Spec TradingAgents pipeline: a UK stock gets the technical analyst only, with fixed no-feed news and fundamentals reports', async () => {
  const calls: { name: string; request: string }[] = [];
  const plan = await runTradingAgentsPipeline({
    date: '2026-12-07',
    market: 'uk',
    generatedAt: '2026-12-07T07:30:00.000Z',
    trigger: 'scheduled',
    mode: 'claude-cli',
    snapshots: [makeSnapshot('VOD.L', 'UK')],
    caller: {
      async call(spec) {
        calls.push({ name: spec.name, request: spec.request });
        const text = spec.name === 'portfolio-manager'
          ? JSON.stringify({ marketView: 'Quiet UK open.', noTradeReasons: [], stocks: { 'VOD.L': {
            rating: 'Hold', conviction: 0, thesis: 'No setup.', entryCondition: 'none', invalidation: 'n/a', positionSharePct: 0 } } })
          : JSON.stringify({ summary: `${spec.name} report`, keyPoints: [] });
        return { text, usage: { inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0 } };
      },
    },
  });
  assert.deepEqual(calls.map(c => c.name), ['technical-analyst:VOD.L', 'bull-researcher:VOD.L', 'bear-researcher:VOD.L', 'research-manager:VOD.L', 'portfolio-manager']);
  assert.equal(plan.usage.calls, 5);
  const bullRequest = calls[1].request;
  const noFeed = '{"summary":"No licensed news feed; chart and plan only."';
  assert.ok(bullRequest.includes(`=== VOD.L NEWS ===\n${noFeed}`));
  assert.ok(bullRequest.includes(`=== VOD.L FUNDAMENTALS ===\n${noFeed}`));
});

test('Spec TradingAgents pipeline: runs 3 analysts + bull/bear + research manager per stock, then 1 portfolio manager, stripping URLs', async () => {
  const snapshots = [makeSnapshot('AAPL', 'US'), makeSnapshot('MSFT', 'US')];
  const ctx = buildAnalystContext(snapshots);
  assert.ok(!ctx.includes('https://example.com/secret-web'));
  assert.ok(ctx.includes('Apple ships update'));
  assert.ok(ctx.includes('"ageMinutes": 25'));

  const calls: { role: string; name: string; hasSchema: boolean }[] = [];
  const plan = await runTradingAgentsPipeline({
    date: '2026-12-07',
    market: 'us',
    generatedAt: '2026-12-07T14:00:00.000Z',
    trigger: 'scheduled',
    mode: 'claude-cli',
    snapshots,
    caller: {
      async call(spec) {
        calls.push({ role: spec.role, name: spec.name, hasSchema: Boolean(spec.outputSchema) });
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
                MSFT: {
                  rating: 'Hold',
                  conviction: 0.1,
                  thesis: 'Waiting for pullback.',
                  entryCondition: 'pullback_to_20_avg',
                  invalidation: 'Below 194.',
                  positionSharePct: 0,
                },
              },
            }),
            usage: { inputTokens: 50, outputTokens: 40, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0 },
          };
        }
        return {
          text: JSON.stringify({ summary: `${spec.name} report`, keyPoints: ['point 1'] }),
          usage: { inputTokens: 20, outputTokens: 10, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0 },
        };
      },
    },
  });

  // 2 stocks * 6 per-stock calls + 1 portfolio manager = 13 calls, every call with a structured schema.
  assert.equal(calls.length, 13);
  assert.ok(calls.every(c => c.hasSchema));
  assert.deepEqual(
    calls.slice(0, 6).map(c => c.name),
    [
      'technical-analyst:AAPL',
      'news-analyst:AAPL',
      'fundamentals-analyst:AAPL',
      'bull-researcher:AAPL',
      'bear-researcher:AAPL',
      'research-manager:AAPL',
    ],
  );
  assert.deepEqual(
    calls.slice(6, 12).map(c => c.name),
    [
      'technical-analyst:MSFT',
      'news-analyst:MSFT',
      'fundamentals-analyst:MSFT',
      'bull-researcher:MSFT',
      'bear-researcher:MSFT',
      'research-manager:MSFT',
    ],
  );
  assert.equal(calls[12].name, 'portfolio-manager');
  assert.equal(plan.usage.calls, 13);
  assert.equal(plan.stocks.AAPL.rating, 'Overweight');
  assert.equal(plan.stocks.MSFT.rating, 'Hold');

  // Structured output schemas sent directly to Anthropic must not include unsupported numeric
  // constraint keywords (minimum, maximum, exclusiveMinimum, exclusiveMaximum, multipleOf).
  const unsupported = new Set(['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf']);
  const walk = (node: unknown, pathLabel: string) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((item, idx) => walk(item, `${pathLabel}[${idx}]`));
      return;
    }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      assert.ok(!unsupported.has(k), `unsupported structured-output keyword ${k} at ${pathLabel}`);
      walk(v, `${pathLabel}.${k}`);
    }
  };
  walk(sessionPlanJsonSchema(['AAPL', 'MSFT']), 'sessionPlanJsonSchema');
});

test('Spec fallback & schedule: falls back to jev-only, enforces gap 30-min rule, schedules 07:30 London UK / 09:00 New York US, and CLI refuses out-of-window scheduled runs', async () => {
  await withTempDir(async (dir) => {
    const cfg = loadPlannerConfig();
    const store = openPlannerStore(path.join(dir, 'planner.sqlite'));
    try {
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
      // jevFallbackCanPermitBuys is false in the shipped config, so a strong plan-time Jev signal alone
      // does not permit a buy (docs/operator-reference.md: with jevFallbackCanPermitBuys false, fallback plans hold every stock).
      assert.equal(fallbackPlan.stocks.AAPL.rating, 'Hold');
      assert.equal(store.latestPlan('2026-12-07', 'us')?.mode, 'jev-only');

      // Gap entry requires at least 30 minutes since open.
      const earlyGapPlan = buildJevFallbackPlan({
        date: '2026-12-07',
        market: 'us',
        generatedAt: '2026-12-07T14:05:00.000Z',
        trigger: 'manual',
        snapshots: [makeSnapshot('AAPL', 'US', {
          indicators: { ...makeSnapshot('AAPL', 'US').indicators!, minutesSinceOpen: 20 },
          buckets: { ...makeSnapshot('AAPL', 'US').buckets!, priorHigh: 'below prior-day high', average20: 'above 20-day average', gap: 'gap up, first 30 minutes' },
        })],
      });
      assert.equal(earlyGapPlan.stocks.AAPL.entryCondition, 'none');

      const heldGapPlan = buildJevFallbackPlan({
        date: '2026-12-07',
        market: 'us',
        generatedAt: '2026-12-07T14:35:00.000Z',
        trigger: 'manual',
        snapshots: [makeSnapshot('AAPL', 'US', {
          indicators: { ...makeSnapshot('AAPL', 'US').indicators!, minutesSinceOpen: 35 },
          buckets: { ...makeSnapshot('AAPL', 'US').buckets!, priorHigh: 'below prior-day high', average20: 'above 20-day average', gap: 'gap up holding after 30 minutes' },
        })],
      });
      assert.equal(heldGapPlan.stocks.AAPL.entryCondition, 'gap_holding_after_30_minutes');

      // 07:30 UK on Monday 2026-12-07 (GMT = UTC)
      assert.deepEqual(dueScheduledMarkets(store, cfg, new Date('2026-12-07T07:35:00.000Z')), ['uk']);
      // US already has a scheduled plan on 2026-12-07, so 14:05 is not due again; the UK plan, saved on no
      // day here, is caught up until 16:00
      assert.deepEqual(dueScheduledMarkets(store, cfg, new Date('2026-12-07T14:05:00.000Z')), ['uk']);
      // Next day 14:05 UTC is due for US, and for the UK plan that day's window missed
      assert.deepEqual(dueScheduledMarkets(store, cfg, new Date('2026-12-08T14:05:00.000Z')), ['uk', 'us']);
      // Weekend is never due
      assert.deepEqual(dueScheduledMarkets(store, cfg, new Date('2026-12-06T14:05:00.000Z')), []);

      // CLI refuses --trigger scheduled outside schedule window and saves nothing.
      const cliOut = spawnSync(
        process.execPath,
        ['scripts/plan.ts', 'run', '--market', 'us', '--mode', 'jev-only', '--trigger', 'scheduled', '--data', dir, '--now', '2026-12-07T09:00:00.000Z'],
        { encoding: 'utf8' },
      );
      assert.equal(cliOut.status, 2);
      assert.match(cliOut.stderr, /before the planning window/);

      // Jev escalation cap comes from risk config's maxEscalationsPerDay.
      const riskCfg = loadRiskConfig();
      for (let i = 1; i <= riskCfg.maxEscalationsPerDay; i++) {
        const adm = admitEscalation(store, riskCfg.maxEscalationsPerDay, new Date('2026-12-07T15:00:00.000Z'), `alert-${i}`);
        assert.equal(adm.admitted, true);
        assert.equal(adm.count, i);
      }
      const fifth = admitEscalation(store, riskCfg.maxEscalationsPerDay, new Date('2026-12-07T16:00:00.000Z'), 'alert-5');
      assert.equal(fifth.admitted, false);
      assert.equal(fifth.count, riskCfg.maxEscalationsPerDay);

      // CLI honors a custom risk config limit (maxEscalationsPerDay: 2 -> refuses 3rd escalation).
      const customRiskDir = path.join(dir, 'risk-limit-2');
      fs.mkdirSync(customRiskDir, { recursive: true });
      const customRiskPath = path.join(customRiskDir, 'risk.json');
      fs.writeFileSync(customRiskPath, JSON.stringify({ ...riskCfg, maxEscalationsPerDay: 2 }), 'utf8');
      for (let i = 1; i <= 2; i++) {
        const escOk = spawnSync(
          process.execPath,
          ['scripts/plan.ts', 'run', '--market', 'us', '--mode', 'jev-only', '--trigger', 'jev-escalation', '--reason', `r-${i}`, '--symbol', 'AAPL', '--risk-config', customRiskPath, '--data', customRiskDir, '--now', '2026-12-07T15:00:00.000Z'],
          { encoding: 'utf8' },
        );
        assert.equal(escOk.status, 0);
      }
      const esc3 = spawnSync(
        process.execPath,
        ['scripts/plan.ts', 'run', '--market', 'us', '--mode', 'jev-only', '--trigger', 'jev-escalation', '--reason', 'r-3', '--symbol', 'AAPL', '--risk-config', customRiskPath, '--data', customRiskDir, '--now', '2026-12-07T15:00:00.000Z'],
        { encoding: 'utf8' },
      );
      assert.equal(esc3.status, 2);
      assert.match(esc3.stderr, /2 of 2 used/);

      const emptyPlan = buildJevFallbackPlan({
        date: londonDate(new Date('2026-12-07T07:30:00.000Z')),
        market: 'uk',
        generatedAt: '2026-12-07T07:30:00.000Z',
        trigger: 'manual',
        snapshots: [makeSnapshot('VOD.L', 'UK', { indicators: null, buckets: null })],
      });
      assert.equal(emptyPlan.stocks['VOD.L'].rating, 'Hold');
      assert.equal(emptyPlan.stocks['VOD.L'].positionSharePct, 0);

      // With jevFallbackCanPermitBuys=false (default) and no Jev signal, even an aligned chart holds
      // with the setting's reason, while a non-aligned chart gets the chart-alignment reason.
      const safeHoldPlan = buildJevFallbackPlan({
        date: '2026-12-07',
        market: 'us',
        generatedAt: '2026-12-07T14:05:00.000Z',
        trigger: 'manual',
        snapshots: [
          ...snapshots,
          makeSnapshot('MSFT', 'US', {
            buckets: { ...makeSnapshot('MSFT', 'US').buckets!, trend: '20-day average at or below 50-day average' },
          }),
        ],
      });
      assert.equal(safeHoldPlan.stocks.AAPL.rating, 'Hold');
      assert.equal(safeHoldPlan.stocks.AAPL.positionSharePct, 0);
      assert.ok(safeHoldPlan.noTradeReasons.some(r => r.includes('AAPL: jevFallbackCanPermitBuys is off')));
      assert.ok(safeHoldPlan.noTradeReasons.some(r => r.includes('MSFT: chart buckets do not align')));
      // With the setting on, an aligned chart that a plan-time Jev entry_match of 0.6 disagrees with
      // holds with the Jev reason, not the chart-alignment one.
      const jevDisagrees = buildJevFallbackPlan({
        date: '2026-12-07', market: 'us', generatedAt: '2026-12-07T14:05:00.000Z', trigger: 'manual', snapshots,
        jevSignals: { AAPL: { symbol: 'AAPL', entryMatch: 0.6 } }, allowBuys: true,
      });
      assert.equal(jevDisagrees.stocks.AAPL.rating, 'Hold');
      assert.ok(jevDisagrees.noTradeReasons.includes('AAPL: Jev entry_match 0.60 is under 0.8'), jevDisagrees.noTradeReasons.join('; '));

      // With jevFallbackCanPermitBuys=true, jev-only mode and both Claude fallbacks pass allowBuys.
      const jevModeOptIn = await runSessionPlan({
        config: { ...cfg, mode: 'jev-only', jevFallbackCanPermitBuys: true },
        market: 'us',
        trigger: 'manual',
        snapshots,
        now: () => new Date('2026-12-07T14:05:00.000Z'),
      });
      assert.equal(jevModeOptIn.mode, 'jev-only');
      assert.equal(jevModeOptIn.stocks.AAPL.rating, 'Overweight');

      const cliFallbackOptIn = await runSessionPlan({
        config: { ...cfg, mode: 'claude-cli', jevFallbackCanPermitBuys: true },
        market: 'us',
        trigger: 'manual',
        snapshots,
        now: () => new Date('2026-12-07T14:05:00.000Z'),
        checkCliState: async () => ({ state: 'off', account: null, note: 'not signed in' }),
      });
      assert.equal(cliFallbackOptIn.fallbackFrom, 'claude-cli');
      assert.equal(cliFallbackOptIn.stocks.AAPL.rating, 'Overweight');

      const apiFallbackOptIn = await runSessionPlan({
        config: { ...cfg, mode: 'claude-api', jevFallbackCanPermitBuys: true },
        market: 'us',
        trigger: 'manual',
        snapshots,
        apiKey: null,
        now: () => new Date('2026-12-07T14:05:00.000Z'),
      });
      assert.equal(apiFallbackOptIn.fallbackFrom, 'claude-api');
      assert.equal(apiFallbackOptIn.stocks.AAPL.rating, 'Overweight');
      assert.equal(apiFallbackOptIn.stocks.AAPL.entryCondition, 'breakout_above_prior_high');
      assert.ok(apiFallbackOptIn.stocks.AAPL.positionSharePct > 0);

      // claude-cli runSessionPlan forwards outputSchema (including sessionPlanJsonSchema for portfolio-manager).
      const forwardedSchemas: { model: string; outputSchema?: Record<string, unknown> }[] = [];
      const cliOk = await runSessionPlan({
        config: { ...cfg, mode: 'claude-cli', fallbackToJev: false },
        market: 'us',
        trigger: 'manual',
        snapshots,
        now: () => new Date('2026-12-07T14:05:00.000Z'),
        checkCliState: async () => ({ state: 'ready', account: 'trader@example.com', note: 'ready' }),
        sendCli: async (_prog, spec) => {
          forwardedSchemas.push({ model: spec.model, outputSchema: spec.outputSchema });
          if (spec.model === 'opus') {
            return {
              model: 'opus',
              text: JSON.stringify({
                marketView: 'Constructive.',
                noTradeReasons: [],
                stocks: {
                  AAPL: {
                    rating: 'Buy',
                    conviction: 0.7,
                    thesis: 'Breakout.',
                    entryCondition: 'breakout_above_prior_high',
                    invalidation: 'Below 197.',
                    positionSharePct: 3,
                  },
                },
              }),
              usage: { inputTokens: 10, outputTokens: 10, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
            };
          }
          return {
            model: spec.model,
            text: JSON.stringify({ summary: 'ok', keyPoints: ['p'] }),
            usage: { inputTokens: 10, outputTokens: 10, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
          };
        },
      });
      assert.equal(cliOk.mode, 'claude-cli');
      assert.equal(forwardedSchemas.length, 7);
      assert.deepEqual(forwardedSchemas[6].outputSchema, sessionPlanJsonSchema(['AAPL']));
    } finally {
      store.close();
    }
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

  class FailingEntry {
    getPassword() { return null; }
    setPassword() { throw new Error('vault locked'); }
  }
  const fail = copyAnthropicKey(FailingEntry, 'sk-ant-secret-456');
  assert.equal(fail.code, 4);
  assert.ok(!fail.message.includes('sk-ant-secret-456'));
});

test('Spec providers mode: the planner runs analysts on OpenAI, researchers on xAI and the portfolio manager on Gemini, and falls back to Jev when a key is missing', async () => {
  const llmConfig = parseLlmConfig({
    allowFableModels: false,
    baseUrls: { openai: 'http://127.0.0.1:7101/v1', xai: 'http://127.0.0.1:7102/v1', google: 'http://127.0.0.1:7103/v1beta' },
    roles: {
      analyst: { provider: 'openai', model: 'gpt-6-luna', effort: 'none', maxOutputTokens: 4096 },
      researcher: { provider: 'xai', model: 'grok-4.3', effort: 'none', maxOutputTokens: 4096 },
      manager: { provider: 'google', model: 'gemini-4-neon', effort: 'medium', maxOutputTokens: 8192 },
    },
  });
  const report = JSON.stringify({ summary: 'ok', keyPoints: ['p'] });
  const plan = JSON.stringify({
    marketView: 'Constructive.',
    noTradeReasons: [],
    stocks: { AAPL: { rating: 'Buy', conviction: 0.6, thesis: 'Breakout.', entryCondition: 'breakout_above_prior_high', invalidation: 'Below 197.', positionSharePct: 3 } },
  });
  const hosts: string[] = [];
  const fetch: FetchLike = async (url) => {
    hosts.push(new URL(url).port);
    const responses = { status: 'completed', model: 'm', output: [{ type: 'message', content: [{ type: 'output_text', text: report }] }], usage: { input_tokens: 100, output_tokens: 20 } };
    const gemini = { candidates: [{ content: { parts: [{ text: plan }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 80 }, modelVersion: 'gemini-4-neon' };
    return { status: 200, body: new Response(JSON.stringify(url.includes('7103') ? gemini : responses)).body };
  };
  await withTempDir(async (dir) => {
    const riskStore = openRiskStore(path.join(dir, 'risk.sqlite'));
    try {
      const spendCap = createSpendCap({ config: loadRiskConfig(), store: riskStore, now: () => new Date('2026-12-07T14:05:00.000Z') });
      const cfg = { ...loadPlannerConfig(), mode: 'providers' as const, fallbackToJev: true };
      const keys: Record<string, string> = { openai: 'sk-o', xai: 'xai-k', google: 'g-k' };
      const base = { config: cfg, market: 'us' as const, trigger: 'manual' as const, snapshots: [makeSnapshot('AAPL', 'US')], now: () => new Date('2026-12-07T14:05:00.000Z'), spendCap, llmConfig, fetch };

      const ok = await runSessionPlan({ ...base, readLlmKey: route => keys[route.provider] ?? null });
      assert.equal(ok.mode, 'providers');
      assert.equal(ok.stocks.AAPL.rating, 'Buy');
      // 3 analysts (OpenAI), bull, bear and research manager (xAI), then the portfolio manager (Gemini).
      assert.deepEqual(hosts, ['7101', '7101', '7101', '7102', '7102', '7102', '7103']);
      assert.equal(ok.usage.calls, 7);
      assert.equal(ok.usage.costMicros, spendCap.spentToday());

      // A missing key for the last role stops the session before any call is paid for.
      const spentBefore = spendCap.spentToday();
      const missing = await runSessionPlan({ ...base, readLlmKey: route => (route.provider === 'google' ? null : keys[route.provider]) });
      assert.equal(hosts.length, 7);
      assert.equal(spendCap.spentToday(), spentBefore);
      assert.equal(missing.mode, 'jev-only');
      assert.equal(missing.fallbackFrom, 'providers');
      assert.match(missing.marketView, /providers unavailable/);
    } finally {
      riskStore.close();
    }
  });
});

test('Spec providers mode on subscriptions: analysts on Codex, researchers on Grok and the manager on an installed Antigravity run one call at a time per CLI at no cost, and a signed-out CLI falls back to Jev before any call', async () => {
  const llmConfig = parseLlmConfig({
    allowFableModels: false,
    roles: {
      analyst: { provider: 'codex-cli', model: 'gpt-6-luna', effort: 'low', maxOutputTokens: 4096 },
      researcher: { provider: 'grok-cli', model: 'grok-4.7', effort: 'low', maxOutputTokens: 4096 },
      manager: { provider: 'antigravity-cli', model: 'gemini-4-neon', effort: 'medium', maxOutputTokens: 8192 },
    },
  });
  const report = JSON.stringify({ summary: 'ok', keyPoints: ['p'] });
  const plan = JSON.stringify({
    marketView: 'Constructive.',
    noTradeReasons: [],
    stocks: { AAPL: { rating: 'Buy', conviction: 0.6, thesis: 'Breakout.', entryCondition: 'breakout_above_prior_high', invalidation: 'Below 197.', positionSharePct: 3 } },
  });
  const sent: string[] = [];
  const running: Record<string, number> = {};
  let most = 0;
  const sendPlanCli = async (provider: string, _program: unknown, spec: { model: string; effort: string }) => {
    sent.push(`${provider} ${spec.model} ${spec.effort}`);
    running[provider] = (running[provider] ?? 0) + 1;
    most = Math.max(most, running[provider]);
    await new Promise(resolve => setTimeout(resolve, 20));
    running[provider] -= 1;
    const text = provider === 'antigravity-cli' ? plan : report;
    return { model: spec.model, text, usage: { inputTokens: 100, outputTokens: 20, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 } };
  };
  const cliPrograms = { 'codex-cli': { command: ['codex'], env: {} }, 'grok-cli': { command: ['grok'], env: {} }, 'antigravity-cli': { command: ['agy'], env: {} } };
  await withTempDir(async (dir) => {
    const riskStore = openRiskStore(path.join(dir, 'risk.sqlite'));
    try {
      const spendCap = createSpendCap({ config: loadRiskConfig(), store: riskStore, now: () => new Date('2026-12-07T14:05:00.000Z') });
      const cfg = { ...loadPlannerConfig(), mode: 'providers' as const, fallbackToJev: true };
      const base = { config: cfg, market: 'us' as const, trigger: 'manual' as const, snapshots: [makeSnapshot('AAPL', 'US')], now: () => new Date('2026-12-07T14:05:00.000Z'), spendCap, llmConfig, cliPrograms, sendPlanCli };

      const checked: string[] = [];
      // Antigravity's status reads installed, since its sign-in is known only once a call runs.
      const ok = await runSessionPlan({ ...base, checkPlanCli: async (provider) => { checked.push(provider); return provider === 'antigravity-cli' ? { state: 'installed', note: 'installed' } : { state: 'ready', note: 'ready' }; } });
      assert.equal(ok.mode, 'providers');
      assert.equal(ok.stocks.AAPL.rating, 'Buy');
      assert.deepEqual(checked.sort(), ['antigravity-cli', 'codex-cli', 'grok-cli']);
      // 3 analysts (Codex), bull, bear and research manager (Grok), then the portfolio manager (Antigravity).
      assert.deepEqual(sent, [
        'codex-cli gpt-6-luna low', 'codex-cli gpt-6-luna low', 'codex-cli gpt-6-luna low',
        'grok-cli grok-4.7 low', 'grok-cli grok-4.7 low', 'grok-cli grok-4.7 low',
        'antigravity-cli gemini-4-neon medium',
      ]);
      // The pipeline asks for the three analysts at once; each CLI still takes one call at a time.
      assert.equal(most, 1);
      assert.equal(ok.usage.costMicros, 0);
      assert.equal(spendCap.spentToday(), 0);

      const signedOut = await runSessionPlan({ ...base, checkPlanCli: async provider => (provider === 'grok-cli' ? { state: 'off', note: 'Grok is not signed in; run grok login' } : { state: 'ready', note: 'ready' }) });
      assert.equal(sent.length, 7);
      assert.equal(signedOut.mode, 'jev-only');
      assert.equal(signedOut.fallbackFrom, 'providers');
    } finally {
      riskStore.close();
    }
  });
});
