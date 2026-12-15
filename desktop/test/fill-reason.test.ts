// Intent: a fill bought on a signed strategy's signal names that signal as its reason, with the plan's entry
// condition shown as the plan's context, so a breakout buy never reads as a pullback that did not happen.
import assert from "node:assert/strict";
import test from "node:test";
import { searchResults } from "../src/panel/search-results.ts";
import type { SearchResults } from "../src/panel/model.ts";

const fill = (strategyId: string | null) => ({
  intentId: "i-1", kind: "open", symbol: "AAPL", orderId: 77001, positionId: 88001, instrument: "etoro:1001", price: 205.1, units: 0.2, conversionRate: 1, feesUsd: 0,
  executedAt: "2026-12-07T14:45:30.000Z", slippageBps: null, realizedPnlCents: null, strategyId, planSeq: 1, entryCondition: "pullback_to_20_avg", conviction: 0.8,
  exitReason: null, gitHead: null, riskConfigSha256: null, plannerConfigSha256: null,
});
const answer = (strategyId: string | null) => ({ positions: { rows: [] }, plans: { rows: [] }, orders: { rows: [] }, fills: { rows: [fill(strategyId)] }, risk: { rows: [] }, events: { rows: [] } }) as unknown as SearchResults;

test("Fill reason: a buy on a signed strategy's signal shows the signal first and the plan's condition as plan context", () => {
  const [signed] = searchResults(answer(`breakout-20@1#${"a".repeat(64)}`), "");
  assert.match(signed.subtitle, /Signal breakout-20@1 · plan: Back near the 20-day average$/);
  const [plain] = searchResults(answer("plan:jev-only"), "");
  assert.match(plain.subtitle, /Position 88001 · Back near the 20-day average$/);
});
