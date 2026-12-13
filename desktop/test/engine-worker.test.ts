import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { TraderState } from "../src/panel/model.ts";
import type { Answer } from "../src/requests.ts";
import { recordedRun } from "./recorded-run.ts";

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
