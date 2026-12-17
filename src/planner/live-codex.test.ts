import assert from 'node:assert/strict';
import test from 'node:test';
import type { CliSendSpec } from './cli-process.ts';
import { loadPlannerConfig, PLANNER_ROLES, type PlannerConfig } from './config.ts';
import { parseLlmConfig } from '../llm/config.ts';
import { PROVIDERS } from '../llm/models.ts';
import { draftLiveCodexPlan } from './live-codex.ts';

const beforeOpen = new Date('2026-12-04T14:10:00.000Z');
const atOpen = new Date('2026-12-04T14:30:00.000Z');
const routes = parseLlmConfig({ allowFableModels: false, roles: Object.fromEntries(PLANNER_ROLES.map(role => [role,
  { provider: 'codex-cli', model: 'gpt-6-luna', effort: 'low', maxOutputTokens: 4096 }])) }).roles;
const setup = (mode: PlannerConfig['mode']) => ({
  config: { ...loadPlannerConfig(), mode }, perStockPct: 25, market: 'us' as const, trigger: 'scheduled' as const,
  stocks: [{ symbol: 'AAPL', market: 'US' as const, price: 235.1, account: 'acct-not-for-model', position: 'lot-not-for-model', order: 'order-not-for-model' }], now: () => beforeOpen,
});

// VISION.md: live drafts use Codex only; broker data never goes to a model.
test('Live planning refuses Claude before discovery and sends Codex only public symbols', async () => {
  const requests: CliSendSpec[] = [];
  let discoveries = 0;
  const cli = {
    installed: () => { discoveries++; return { command: ['stand-in'], env: {} }; },
    state: async () => ({ state: 'ready' as const, note: 'ready' }),
    send: async (_: unknown, request: CliSendSpec) => {
      requests.push(request);
      return { model: 'gpt-6-luna', usage: { inputTokens: 65, outputTokens: 70, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
        text: JSON.stringify({ marketView: 'Watch the regular session.', noTradeReasons: ['No current research input.'], stocks: {
          AAPL: { rating: 'Hold', conviction: 0, thesis: 'No basis for buy permission.', entryCondition: 'none', invalidation: 'No entry', positionSharePct: 0 },
        } }) };
    },
  };
  for (const mode of ['claude-cli', 'claude-api', 'jev-only'] as const) {
    await assert.rejects(draftLiveCodexPlan({ ...setup(mode), routes }, cli), /only accepts Codex CLI/);
  }
  await assert.rejects(draftLiveCodexPlan(setup('providers'), cli), /only accepts Codex CLI/);
  for (const role of PLANNER_ROLES) for (const provider of PROVIDERS.filter(item => item !== 'codex-cli')) {
    await assert.rejects(draftLiveCodexPlan({ ...setup('providers'), routes: { ...routes, [role]: { ...routes[role], provider } } }, cli), /only accepts Codex CLI/);
  }
  assert.equal(discoveries, 0);
  const plan = await draftLiveCodexPlan({ ...setup('providers'), routes }, cli);
  assert.equal(requests.length, 1);
  assert.deepEqual(JSON.parse(requests[0].request), { market: 'us', symbols: ['AAPL'] });
  assert.equal(plan.stocks.AAPL.rating, 'Hold');
  assert.equal(plan.stocks.AAPL.positionSharePct, 0);
  assert.ok(plan.liveCodexDraft);
  let at = beforeOpen;
  await assert.rejects(draftLiveCodexPlan({ ...setup('providers'), routes, now: () => at }, {
    ...cli,
    async send(program, request) { at = atOpen; return cli.send(program, request); },
  }), /did not finish before/);
});

// The live plan contract uses the engine's own ceiling in both the output schema and the local check.
test('Live planning accepts a literal share at a tighter Real limit and refuses one basis point more', async () => {
  const input = { ...setup('providers'), routes, perStockPct: 12.5 };
  const draft = (positionSharePct: number) => draftLiveCodexPlan(input, {
    installed: () => ({ command: ['stand-in'], env: {} }),
    state: async () => ({ state: 'ready' as const, note: 'ready' }),
    async send(_, request) {
      assert.partialDeepStrictEqual(request.outputSchema, { properties: { stocks: { properties: {
        AAPL: { properties: { positionSharePct: { type: 'number', minimum: 0, maximum: 12.5 } } },
      } } } });
      return { model: 'gpt-6-luna', usage: { inputTokens: 65, outputTokens: 70, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
        text: JSON.stringify({ marketView: 'Watch the regular session.', noTradeReasons: [], stocks: {
          AAPL: { rating: 'Buy', conviction: 0.8, thesis: 'Breakout', entryCondition: 'breakout_above_prior_high', invalidation: 'Below prior low', positionSharePct },
        } }) };
    },
  });
  assert.equal((await draft(12.5)).stocks.AAPL.positionSharePct, 12.5);
  await assert.rejects(draft(12.51), /positionSharePct/);
});

// Cancelling a queued live draft must not contact Codex or interrupt the active draft.
test('Live planning serializes Codex calls and never sends an aborted queued draft', async () => {
  const active = new AbortController();
  const queued = new AbortController();
  let sent!: () => void;
  let finish!: () => void;
  const sending = new Promise<void>(resolve => { sent = resolve; });
  const finishing = new Promise<void>(resolve => { finish = resolve; });
  const signals: (AbortSignal | undefined)[] = [];
  const cli = {
    installed: () => ({ command: ['stand-in'], env: {} }),
    state: async () => ({ state: 'ready' as const, note: 'ready' }),
    async send(_: unknown, request: CliSendSpec) {
      signals.push(request.signal);
      sent();
      await finishing;
      return { model: 'gpt-6-luna', usage: { inputTokens: 65, outputTokens: 70, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
        text: JSON.stringify({ marketView: 'Wait for a setup.', noTradeReasons: ['No research input.'], stocks: {
          AAPL: { rating: 'Hold', conviction: 0, thesis: 'No basis for buy permission.', entryCondition: 'none', invalidation: 'No entry', positionSharePct: 0 },
        } }) };
    },
  };
  const first = draftLiveCodexPlan({ ...setup('providers'), routes, signal: active.signal }, cli);
  await sending;
  const second = draftLiveCodexPlan({ ...setup('providers'), routes, signal: queued.signal }, cli);
  try {
    // Without serialization the second call reaches the stand-in on this microtask turn.
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(signals, [active.signal]);
  } finally {
    queued.abort(new Error('Queued draft cancelled'));
    finish();
    await assert.rejects(second, /Queued draft cancelled/);
    await first;
  }
  assert.deepEqual(signals, [active.signal]);
});
