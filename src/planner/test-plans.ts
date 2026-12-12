import type { SessionPlan } from './schema.ts';

// A scheduled plan already saved for a market and London date. A plan stays due until 30 minutes before its
// session ends, so a loop test that runs after 12:00 London on a trading day, and is about something else,
// saves the UK one first to keep its planner counts to the plan it is about.
export function seedScheduledPlan(plannerStore: { savePlan(plan: SessionPlan): number }, market: 'uk' | 'us', date: string): void {
  plannerStore.savePlan({
    version: 'tradingagents-v0.7.1', date, market, generatedAt: `${date}T07:31:00.000Z`, trigger: 'scheduled', mode: 'jev-only',
    marketView: 'Plan saved before the test', noTradeReasons: [], stocks: {}, ratings: {},
    usage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0, calls: 0 },
  });
}
