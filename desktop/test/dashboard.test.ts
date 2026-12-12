import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createRuntime } from "../../src/loop/runtime.ts";
import { openLoopStore } from "../../src/loop/store.ts";
import { nameOrders } from "../../src/loop/order-symbols.ts";
import { openJournal } from "../../src/orders/journal.ts";
import { planTime } from "../src/panel/model.ts";
import { activitySummary } from "../src/panel/words.ts";
import { recordedRun } from "./recorded-run.ts";

async function recordedRuntime(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "trader-state-"));
  const run = recordedRun(root);
  const runtime = await createRuntime({
    dataDir: run.data, fixturesPath: run.fixturesPath, maxOrderCents: 1000,
    plannerConfigPath: path.join(run.config, "planner.json"), riskConfigPath: path.join(run.config, "risk.json"),
    scheduleConfigPath: path.join(run.config, "schedule.json"), llmConfigPath: path.join(run.config, "llm.json"),
  });
  t.after(async () => {
    await runtime.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await runtime.service.tick();
  await runtime.service.flush();
  return runtime;
}

test("Activity rewords the recorded engine's messages and leaves other text alone", async (t) => {
  const { service } = await recordedRuntime(t);
  const events = service.getState().loopEvents;
  const plan = events.find(e => e.summary.startsWith("Planned US"))!;
  assert.equal(activitySummary(plan), "US plan · Scheduled · Quick checks only");
  assert.equal(plan.summary, "Planned US (scheduled, jev-only)");
  assert.equal(activitySummary({ kind: plan.kind, summary: plan.detail! }), plan.detail);
  const catchUp = events.find(e => e.summary.startsWith("Catching up"))!;
  assert.equal(activitySummary(catchUp), catchUp.summary);
  assert.equal(activitySummary(events.find(e => e.kind === "jev-chart")!), "Chart check · Entry match 0.90 · Invalidated 0.05");
  assert.equal(activitySummary(events.find(e => e.kind === "proposal")!), "Proposed buy US$10.00 at 205 · Above the previous day’s high · Confidence 0.80");

  service.setFlatten(true);
  await service.tick();
  service.setFlatten(false);
  service.setKillSwitch(true);
  service.setKillSwitch(false);
  await service.tick();
  const controls = service.getState().loopEvents;
  assert.equal(activitySummary(controls.find(e => e.kind === "ai-paused")!), "AI planner and checks paused · Flatten on");
  assert.equal(activitySummary(controls.find(e => e.kind === "ai-resumed")!), "AI planner and checks resumed");
  assert.equal(activitySummary(controls.find(e => e.kind === "kill-switch")!), "HALT switch turned off");
});

test("the recorded account names orders and fills, including a close without an opening order", async (t) => {
  const { service, broker } = await recordedRuntime(t);
  const before = service.getState();
  assert.deepEqual(before.markets, { uk: true, us: true });
  assert.equal(before.plans.next?.market, "uk");
  assert.equal(planTime(before.plans.next!.at), "Tue 8 Dec 07:30");
  assert.equal(before.status.lastError, null);
  assert.deepEqual(before.loopEvents.filter(event => event.kind === "error"), []);
  assert.equal(before.orders.recentIntents.find(i => i.kind === "open")?.symbol, "AAPL");

  service.setFlatten(true);
  await service.tick();
  await service.reconcile();
  const after = service.getState();
  assert.equal(after.plans.next, null);
  assert.equal(after.aiPausedFor, "flatten on");
  assert.equal(after.orders.recentIntents.find(i => i.kind === "close")?.symbol, "MSFT");
  const sold = after.orders.fills.find(f => f.kind === "close")!;
  assert.equal(sold.symbol, "MSFT");
  const withoutPosition = nameOrders([], [], [{ ...sold, symbol: null }], [], new Map([[broker.key(1002), "MSFT"]]));
  assert.equal(withoutPosition.fills[0].symbol, "MSFT");

  const journal = openJournal(":memory:");
  t.after(() => journal.close());
  const position = after.account.positions[0];
  const edit = await journal.submitEdit(broker, position.positionId, { stopLossRate: 390 });
  const cancel = await journal.submitCancel(broker, { orderId: 13902598, instrument: broker.key(1001) });
  const unknown = await journal.submitEdit(broker, 42, { takeProfitRate: 100 });
  const orders = nameOrders([edit, cancel, unknown], [cancel], [], [position], new Map([[broker.key(1001), "AAPL"]]));
  assert.deepEqual(orders.recentIntents.map(i => i.symbol), ["MSFT", "AAPL", null]);
  assert.equal(orders.unresolved[0].symbol, "AAPL");
});

test("the newest error survives a restart and more than a page of later events", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "trader-errors-"));
  const file = path.join(root, "loop.sqlite");
  let loop = openLoopStore(file);
  t.after(() => {
    loop.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const at = "2026-12-07T14:45:00.000Z";
  assert.equal(loop.lastError(), null);
  loop.logEvent(at, "error", "AAPL", "Chart unavailable");
  for (let i = 0; i < 40; i++) loop.logEvent(at, "decision", "AAPL", "No buy");
  assert.ok(loop.events(40).every(event => event.kind !== "error"));
  loop.close();
  loop = openLoopStore(file);
  assert.equal(loop.lastError()?.summary, "Chart unavailable");
  loop.logEvent(at, "error", "MSFT", "Check failed");
  assert.deepEqual(loop.lastError(), loop.events(1)[0]);
});
