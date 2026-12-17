import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import timers from "node:timers/promises";
import { Worker } from "node:worker_threads";
import type { EngineMessage } from "../../src/watchdog/messages.ts";
import { BEAT_EVERY_MS } from "../../src/watchdog/supervisor.ts";
import type { TraderState } from "../src/panel/model.ts";
import type { Answer } from "../src/requests.ts";
import { recordedPlanReview, recordedRun } from "./recorded-run.ts";

// The approved plan keeps HALT pressed before the engine is up and makes the opening engine's trading wait
// for the window. With --await-panel the loop never runs before the window asks it to start, and once HALT
// has been sent before that, no order intent is written.
const names = ["trader.prewarm", "trader.state", "trader.halt"];
const sequences = [[], ...names.map(a => [a]), ...names.flatMap(a => names.map(b => [a, b]))];
const cases = sequences.flatMap(sequence => [true, false].map(queued => ({ sequence, queued })));

for (const { sequence, queued } of cases) {
  test(`${queued ? "queued at boot" : "after boot"} with ${sequence.join(", ") || "no requests"}`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-worker-"));
    const run = recordedRun(root);
    const { argv } = process;
    const port = new EventEmitter();
    let pending: Promise<unknown>[] = [];
    let id = 0;
    async function request(name: string) {
      const reply = once(port, String(++id));
      port.emit("message", { data: { id, name, input: {} } });
      const [answer] = await reply as [Answer];
      if (!answer.ok) throw new Error(answer.message);
      return answer.value;
    }
    const parentPort = {
      on(event: string, listener: (event: unknown) => void) {
        port.on(event, listener);
        if (queued) pending = sequence.map(request);
      },
      postMessage(answer: Answer & { id: number }) { port.emit(String(answer.id), answer); },
    };
    Object.assign(process, { argv: [...argv.slice(0, 2), ...run.args, "--await-panel"], parentPort });
    t.after(async () => {
      try {
        if (port.listenerCount("message")) await request("trader.stop");
      } finally {
        process.argv = argv;
        Reflect.deleteProperty(process, "parentPort");
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    await import(`../src/engine-worker.ts?run=${path.basename(root)}`);
    if (queued) await Promise.all(pending);
    else await sequence.reduce((previous, name) => previous.then(() => request(name)), request("trader.state"));

    const before = await request("trader.state") as TraderState;
    assert.equal(before.status.running, false);
    const db = new DatabaseSync(path.join(run.data, "orders.sqlite"), { readOnly: true });
    try {
      const intents = db.prepare("SELECT kind, json_extract(payload, '$.symbol') AS symbol FROM intents");
      assert.deepEqual(intents.all(), []);
      const started = await request("trader.start") as TraderState;
      assert.deepEqual(started.account.positions.map(p => p.symbol), ["MSFT"]);
      const after = await request("trader.tick") as TraderState;
      assert.ok(after.status.lastTickAt);
      const halt = sequence.includes("trader.halt");
      assert.deepEqual(intents.all().map(row => [row.kind, row.symbol]), halt ? [] : [["open", "AAPL"]]);
      assert.equal(before.killSwitch.on, halt);
      assert.equal(after.killSwitch.on, halt);
    } finally {
      db.close();
    }
  });
}

// The approved plan's watchdog brings a stalled engine back to trading, so an engine started without
// --await-panel runs its loop with no request from the window, after any HALT it is owed.
for (const halt of [false, true]) {
  test(`started later${halt ? " with HALT owed" : ""}, the loop runs unasked`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-worker-"));
    const run = recordedRun(root);
    const { argv } = process;
    const port = new EventEmitter();
    async function request(name: string) {
      const reply = once(port, name);
      port.emit("message", { data: { id: name, name, input: {} } });
      const [answer] = await reply as [Answer];
      if (!answer.ok) throw new Error(answer.message);
      return answer.value as TraderState;
    }
    const parentPort = {
      on: (event: string, listener: (event: unknown) => void) => port.on(event, listener),
      postMessage(answer: Answer & { id?: string }) { if (answer.id) port.emit(answer.id, answer); },
    };
    Object.assign(process, { argv: [...argv.slice(0, 2), ...run.args, ...(halt ? ["--halt-on-start"] : [])], parentPort });
    t.after(async () => {
      try {
        if (port.listenerCount("message")) await request("trader.stop");
      } finally {
        process.argv = argv;
        Reflect.deleteProperty(process, "parentPort");
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    await import(`../src/engine-worker.ts?run=${path.basename(root)}`);
    assert.equal((await request("trader.state")).status.running, true);
    assert.ok((await request("trader.tick")).status.lastTickAt);
    const db = new DatabaseSync(path.join(run.data, "orders.sqlite"), { readOnly: true });
    try {
      const intents = db.prepare("SELECT kind, json_extract(payload, '$.symbol') AS symbol FROM intents").all();
      assert.deepEqual(intents.map(row => [row.kind, row.symbol]), halt ? [] : [["open", "AAPL"]]);
    } finally {
      db.close();
    }
  });
}

async function panelWorker(t: TestContext, root: string, args: string[]) {
  const port = new EventEmitter();
  const { argv } = process;
  let id = 0, beats = 0;
  async function request(name: string, input?: unknown): Promise<unknown> {
    const reply = once(port, String(++id));
    port.emit("message", { data: { id, name, input } });
    const [answer] = await reply as [Answer];
    if (!answer.ok) throw new Error(answer.message);
    return answer.value;
  }
  const parentPort = {
    on: (event: string, listener: (event: unknown) => void) => port.on(event, listener),
    postMessage(message: EngineMessage | (Answer & { id: number })) {
      if ("id" in message) port.emit(String(message.id), message);
      else if (message.type === "beat") beats++;
    },
  };
  Object.assign(process, { argv: [...argv.slice(0, 2), ...args, "--await-panel"], parentPort });
  let stopped = false;
  async function stop() {
    if (stopped) return;
    stopped = true;
    try {
      if (port.listenerCount("message")) await request("trader.stop");
    } finally {
      process.argv = argv;
      Reflect.deleteProperty(process, "parentPort");
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
  t.after(stop);
  await import(`../src/engine-worker.ts?run=${path.basename(root)}`);
  return { request, stop, beats: () => beats };
}

// A stopped worker must not post beats to the next test's port, or to no port between tests.
for (const restart of [false, true]) for (const polls of [0, 1, 2]) {
  test(`worker stop leaves no callbacks after ${restart ? "restart" : "boot"} (state requests: ${polls})`, async t => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-worker-"));
    const worker = await panelWorker(t, root, recordedRun(root).args);
    if (restart) await worker.request("trader.restart");
    t.mock.timers.tick(BEAT_EVERY_MS);
    assert.equal(worker.beats(), 1);

    // A state reply defers starting the history index until the next turn. Stop in that gap.
    const schedule = setImmediate;
    let lateStarts = 0;
    const jobs = t.mock.method(globalThis, "setImmediate", (callback: () => void) => schedule(() => {
      if (!process.parentPort) lateStarts++;
      callback();
    }));
    for (let i = 0; i < polls; i++) await worker.request("trader.state");
    jobs.mock.restore();
    await worker.stop();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(lateStarts, 0);
    t.mock.timers.tick(BEAT_EVERY_MS);
    assert.equal(worker.beats(), 1);
  });
}

// The first index reply can leave a search warm-up queued past thread exit. Stop must drain it too.
test("worker stop waits for the first search warm-up even when the indexer exits first", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-worker-"));
  const worker = await panelWorker(t, root, recordedRun(root).args);
  const sent = t.mock.method(Worker.prototype, "postMessage");
  await worker.request("trader.state");
  await new Promise<void>(resolve => setImmediate(resolve));
  const indexer = sent.mock.calls[0].this;
  assert.ok(indexer instanceof Worker);
  const exited = once(indexer, "exit");
  const order: string[] = [];
  const warmup = t.mock.method(timers, "setImmediate", async () => {
    await exited;
    await new Promise<void>(resolve => setImmediate(resolve));
    order.push("warm-up");
  });
  // Search uses a named import, which does not follow the mock or its restoration automatically.
  syncBuiltinESMExports();
  try {
    await once(indexer, "message");
    await worker.stop();
    order.push("stop");
    await warmup.mock.calls[0].result;
    assert.deepEqual(order, ["warm-up", "stop"]);
  } finally {
    warmup.mock.restore();
    syncBuiltinESMExports();
  }
});

// VISION.md requires the desktop worker to approve only the displayed plan and only before the session opens.
for (const late of [false, true]) {
  test(`Live plan worker ${late ? "refuses the same ID at the bell" : "refuses malformed or stale IDs and accepts the current ID"}`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-worker-plan-"));
    const args = recordedPlanReview(root, late ? "2026-12-07T14:30:00.000Z" : "2026-12-07T14:20:00.000Z");
    const { request } = await panelWorker(t, root, args);
    const state = await request("trader.state") as TraderState;
    const plan = state.plans.liveReview?.us;
    assert.ok(plan);
    const approve = (id: string) => request("trader.plan.approve", { market: "us", id });
    if (late) {
      assert.equal(plan.status, "closed");
      await assert.rejects(approve(plan.id), /approval window has closed/);
      assert.deepEqual((await request("trader.state") as TraderState).plans.liveReview?.us, plan);
    } else {
      assert.equal(plan.status, "pending");
      await assert.rejects(approve("not-a-fingerprint"), /Refresh Plans/);
      const stale = `${plan.id[0] === "a" ? "b" : "a"}${plan.id.slice(1)}`;
      await assert.rejects(approve(stale), /plan changed/);
      const approved = await approve(plan.id) as TraderState;
      assert.deepEqual(approved.plans.liveReview?.us, { ...plan, status: "approved" });
    }
  });
}
