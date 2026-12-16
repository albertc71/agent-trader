import assert from 'node:assert/strict';
import test from 'node:test';
import type { CliSendSpec } from './cli-process.ts';
import { loadPlannerConfig, type PlannerConfig } from './config.ts';
import { parseLlmConfig } from '../llm/config.ts';
import { draftLiveCodexPlan } from './live-codex.ts';

const beforeOpen = new Date('2026-12-04T14:10:00.000Z');
const atOpen = new Date('2026-12-04T14:30:00.000Z');
const setup = (mode: PlannerConfig['mode']) => ({
  config: { ...loadPlannerConfig(), mode }, market: 'us' as const, trigger: 'scheduled' as const,
  stocks: [{ symbol: 'AAPL', market: 'US' as const, price: 235.1, account: 'do not send' }], now: () => beforeOpen,
});

// AGT-257 Part 6 and VISION.md: live drafts use Codex only; broker data never goes to a model.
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
  const roles = parseLlmConfig({ allowFableModels: false, roles: { livePlan: { provider: 'anthropic-api', model: 'claude-opus-5-5', effort: 'none', maxOutputTokens: 4096 } } }).roles;
  for (const mode of ['claude-cli', 'claude-api', 'jev-only'] as const) {
    await assert.rejects(draftLiveCodexPlan(setup(mode), cli), /only accepts Codex CLI/);
  }
  await assert.rejects(draftLiveCodexPlan({ ...setup('providers'), route: roles.livePlan }, cli), /only accepts Codex CLI/);
  assert.equal(discoveries, 0);
  const plan = await draftLiveCodexPlan(setup('providers'), cli);
  assert.equal(requests.length, 1);
  assert.deepEqual(JSON.parse(requests[0].request), { market: 'us', symbols: ['AAPL'] });
  assert.equal(plan.stocks.AAPL.rating, 'Hold');
  assert.equal(plan.stocks.AAPL.positionSharePct, 0);
  assert.ok(plan.liveCodexDraft);
  let first = true;
  await assert.rejects(draftLiveCodexPlan({ ...setup('providers'), now: () => {
    if (first) { first = false; return beforeOpen; }
    return atOpen;
  } }, cli), /did not finish before/);
});
