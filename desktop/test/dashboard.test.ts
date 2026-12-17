import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createRuntime } from "../../src/loop/runtime.ts";
import { openLoopStore, type LoopStore } from "../../src/loop/store.ts";
import { nameOrders } from "../../src/loop/order-symbols.ts";
import { openJournal, type Journal } from "../../src/orders/journal.ts";
import { displayStatus, planTime } from "../src/panel/model.ts";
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
  // node:test runs after hooks in the order they were added, so a store a test opens in this folder is closed
  // through closeBeforeRemoval rather than its own later hook: Windows refuses to delete a file still open.
  const closers: (() => unknown)[] = [];
  t.after(async () => {
    // Newest first, and every step runs even when one before it throws, so one failed close does not stop the others.
    const failures: unknown[] = [];
    for (const close of [...closers.reverse(), () => runtime.close(), () => fs.rmSync(root, { recursive: true, force: true })]) {
      try { await close(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw failures.length === 1 ? failures[0] : new AggregateError(failures, "Cleanup failed");
  });
  await runtime.service.tick();
  await runtime.service.flush();
  return { ...runtime, data: run.data, closeBeforeRemoval: (close: () => unknown) => { closers.push(close); } };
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
  assert.ok(before.plans.next?.at);
  assert.equal(planTime(before.plans.next.at), "Tue 8 Dec 07:30");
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
  assert.equal(service.chartData().fills.find(f => f.kind === "close")?.symbol, "MSFT");
  assert.ok(before.jev.chartScreens.length > 0);
  assert.deepEqual(service.chartData().chartScreens, after.jev.chartScreens);

  const journal = openJournal(":memory:");
  t.after(() => journal.close());
  const withoutPosition = nameOrders([], [], [{ ...sold, symbol: null }], [], new Map([[broker.key(1002), "MSFT"]]), journal);
  assert.equal(withoutPosition.fills[0].symbol, "MSFT");
  const position = after.account.positions[0];
  const edit = await journal.submitEdit(broker, position.positionId, { stopLossRate: 390 });
  const cancel = await journal.submitCancel(broker, { orderId: 13902598, instrument: broker.key(1001) });
  const unknown = await journal.submitEdit(broker, 42, { takeProfitRate: 100 });
  const orders = nameOrders([edit, cancel, unknown], journal.unresolved(), [], [position], new Map([[broker.key(1001), "AAPL"]]), journal);
  assert.deepEqual(orders.recentIntents.map(i => i.symbol), ["MSFT", "AAPL", null]);
  assert.equal(cancel.orderId, null);
  for (const rows of [orders.recentIntents, orders.unresolved]) {
    const target = rows.find(row => row.kind === "cancel")!;
    assert.equal(target.symbol, "AAPL");
    assert.equal(target.orderId, 13902598);
  }
});

test("orders keep their symbols after restart beyond the last 40 orders and fills", async (t) => {
  const { service, broker, data, close, closeBeforeRemoval } = await recordedRuntime(t);
  await service.reconcile();
  const buy = service.getState().orders.fills.find(fill => fill.kind === "open")!;
  assert.equal(buy.symbol, "AAPL");
  await close();
  const file = path.join(data, "orders.sqlite");
  let now = Math.max(Date.now(), Date.parse(buy.executedAt));
  let journal: Journal | null = openJournal(file, () => new Date(now));
  closeBeforeRemoval(() => journal?.close());
  const sale = await broker.lookupClose(13904638);
  assert.ok(sale.state === "filled" && sale.fill);
  const fill = sale.fill;
  for (let i = 1; i <= 41; i++) {
    now += 1000;
    const positionId = sale.positionId + i;
    await journal.submitClose(broker, positionId, broker.key(1002), "MSFT");
    await journal.reconcile({ ...broker, lookupClose: async () => ({
      state: "filled", positionId, remainingUnits: 0, fill: { ...fill, at: new Date(now).toISOString() },
    }) });
  }
  now += 1000;
  await journal.submitClose(broker, buy.positionId, buy.instrument);
  await journal.submitEdit(broker, buy.positionId, { stopLossRate: 195 });
  await journal.submitClose(broker, 87, broker.key(8001), "OUTSIDE");
  await journal.submitEdit(broker, 88, { stopLossRate: 390 }, "OTHER");
  journal.close();
  // Cleared first, so a reopen that throws leaves cleanup no closed journal to close again.
  journal = null;
  journal = openJournal(file);
  const recent = journal.recent(40);
  const fills = journal.fills(40);
  assert.equal(fills.length, 40);
  assert.ok(!fills.some(f => f.positionId === buy.positionId));
  assert.ok(!recent.some(i => i.kind === "open"));
  const orders = nameOrders(recent, journal.unresolved(), fills, [], new Map(), journal);
  for (const rows of [orders.recentIntents, orders.unresolved]) {
    assert.equal(rows.find(i => i.subject === `position:${buy.positionId}`)?.symbol, "AAPL");
    assert.equal(rows.find(i => i.subject === `position-stops:${buy.positionId}`)?.symbol, "AAPL");
    assert.equal(rows.find(i => i.subject === "position:87")?.symbol, "OUTSIDE");
    assert.equal(rows.find(i => i.subject === "position-stops:88")?.symbol, "OTHER");
  }
});

test("the Orders screen skips placeholder symbols in older fills and orders after restart", async (t) => {
  const { broker, data, closeBeforeRemoval } = await recordedRuntime(t);
  const file = path.join(data, "mixed-symbols.sqlite");
  let journal: Journal | null = openJournal(file);
  closeBeforeRemoval(() => journal?.close());
  const instrument = broker.key(1002);
  const positionId = 3384520392;
  const order = await journal.submitOpen(broker, {
    symbol: "ID:1002", instrument, units: 2, limitRate: 410, stopLossRate: 389.5, takeProfitRate: 451,
  });
  await journal.reconcile({ ...broker, lookupOpen: async () => ({
    state: "filled", orderId: order.orderId!, positionId,
    fill: { price: 410, units: 2, at: "2026-12-07T14:40:00.000Z", conversionRate: 1, feesUsd: 0 },
  }) });
  assert.equal(journal.fills(1)[0].symbol, "ID:1002");
  await journal.submitClose(broker, positionId, instrument, "UNKNOWN");
  await journal.submitEdit(broker, positionId, { stopLossRate: 390 }, "MSFT");
  journal.close();
  journal = null;
  journal = openJournal(file);
  assert.equal(journal.savedSymbol(positionId, null), "MSFT");
});

test("Overview distinguishes a failed refresh from a stopped engine and a closed market", async (t) => {
  const { service } = await recordedRuntime(t);
  const state = service.getState();
  state.status.running = true;
  assert.equal(displayStatus(state, null), "Trading");
  assert.equal(displayStatus(state, "Refresh failed"), "Not answering");
  assert.equal(displayStatus(null, "First request failed"), "Not answering");
  state.markets = { uk: false, us: false };
  assert.equal(displayStatus(state, null), "Watching");
  state.status.running = false;
  assert.equal(displayStatus(state, null), "Stopped");
});

test("the newest error survives a restart and more than a page of later events", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "trader-errors-"));
  const file = path.join(root, "loop.sqlite");
  let loop: LoopStore | null = openLoopStore(file);
  t.after(() => {
    loop?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const at = "2026-12-07T14:45:00.000Z";
  assert.equal(loop.lastError(), null);
  loop.logEvent(at, "error", "AAPL", "Chart unavailable");
  for (let i = 0; i < 40; i++) loop.logEvent(at, "decision", "AAPL", "No buy");
  assert.ok(loop.events(40).every(event => event.kind !== "error"));
  loop.close();
  loop = null;
  loop = openLoopStore(file);
  assert.equal(loop.lastError()?.summary, "Chart unavailable");
  loop.logEvent(at, "error", "MSFT", "Check failed");
  assert.deepEqual(loop.lastError(), loop.events(1)[0]);
});
