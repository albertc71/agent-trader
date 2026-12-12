// Intent: the approved plan's engine watchdog in the desktop app - the app's engine is started again when
// its heartbeat is missing for 2 minutes, with a notification, and only after a person started it that
// day: the window's first request or Try again. The panel's own polling starts nothing, and closing the
// app stops the watchdog. HALT, the panel's one-click stop, is never lost to a restart or to closing the
// app before an engine confirmed it.
import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createRequests, type EngineProcess } from "../src/requests.ts";
import { inEngineSession, londonDay } from "../../src/watchdog/local.ts";

// Monday 7 December 2026, 14:45 in London, inside the London and New York sessions.
const AT = Date.parse("2026-12-07T14:45:00.000Z");

// A stand-in for Electron's utility process running the engine worker: it reports ready as the worker
// does once its engine is up, and answers each request with its own process number unless it is frozen.
class StandIn extends EventEmitter implements EngineProcess {
  static next = 5000;
  readonly pid = StandIn.next++;
  readonly asked: string[] = [];
  frozen = false;
  readonly halt: boolean;
  constructor(halt: boolean) {
    super();
    this.halt = halt;
  }
  postMessage(message: { id: number; name: string }): void {
    this.asked.push(message.name);
    if (this.frozen) return;
    queueMicrotask(() => this.emit("message", { id: message.id, ok: true, value: { pid: this.pid, name: message.name } }));
  }
  kill(): boolean {
    queueMicrotask(() => this.emit("exit", 0));
    return true;
  }
  ready(at = AT): void {
    this.emit("message", { type: "ready", at, dataDir: "data", label: "Demo" });
  }
  crash(): void {
    this.emit("exit", 1);
  }
}

const appHomes = mkdtempSync(path.join(tmpdir(), "agent-trader-requests-"));
after(() => rmSync(appHomes, { recursive: true, force: true }));

// haltOwedPath: the same data folder's file, for the app opened again on it.
function setup(haltOwedPath = path.join(mkdtempSync(path.join(appHomes, "app-")), "data", "desktop-halt-owed")) {
  let now = 0;
  const forks: StandIn[] = [];
  const alerts: string[] = [];
  const killed: number[] = [];
  const halts: string[] = [];
  let quits = 0;
  const requests = createRequests({
    fork: (halt) => {
      const child = new StandIn(halt);
      forks.push(child);
      return child;
    },
    quit: () => { quits++; },
    haltOwedPath,
    watchdog: {
      monotonic: () => now,
      londonDay,
      inSession: inEngineSession,
      log: () => {},
      halt: (reason) => halts.push(reason),
      alert: (label, restart, halted) => alerts.push(`${label} ${restart} ${halted}`),
      forceKill: (child) => {
        killed.push(child.pid!);
        queueMicrotask(() => (child as StandIn).emit("exit", 137));
      },
    },
  });
  const settle = async () => { for (let turn = 0; turn < 8; turn++) await null; };
  return { requests, forks, alerts, killed, halts, haltOwedPath, quits: () => quits, advance: (ms: number) => { now += ms; }, settle };
}

test("the panel's first request starts the engine; a frozen engine is force-stopped and started again after 2 minutes", async () => {
  const s = setup();
  const first = await s.requests.request("trader.state", {});
  assert.equal(first.ok && (first.value as { pid: number }).pid, s.forks[0].pid);
  s.forks[0].ready();
  s.advance(119_999);
  await s.requests.check();
  assert.equal(s.forks.length, 1);
  s.advance(1);
  await s.requests.check();
  await s.settle();
  assert.deepEqual(s.killed, [s.forks[0].pid]);
  assert.equal(s.forks.length, 2);
  assert.deepEqual(s.alerts, ["Demo 1 false"]);
  const answer = await s.requests.request("trader.state", {});
  assert.equal(answer.ok && (answer.value as { pid: number }).pid, s.forks[1].pid);
});

test("a crashed engine is not started by the panel's polling, and Try again starts it without a second restart", async () => {
  const s = setup();
  await s.requests.request("trader.state", {});
  s.forks[0].ready();
  s.forks[0].crash();
  for (let poll = 0; poll < 3; poll++) {
    assert.deepEqual(await s.requests.request("trader.state", {}), { ok: false, message: "The agent-trader engine is stopped. Try again starts it." });
  }
  assert.equal(s.forks.length, 1);
  const answer = await s.requests.request("trader.restart", {});
  assert.equal(s.forks.length, 2);
  // The new engine is the restart asked for: it is asked for its state, not to restart again.
  assert.deepEqual(s.forks[1].asked, ["trader.state"]);
  assert.equal(answer.ok, true);
});

test("HALT starts an engine that is not running, with HALT on before its first tick", async () => {
  const s = setup();
  await s.requests.request("trader.state", {});
  s.forks[0].crash();
  await s.requests.request("trader.halt", {});
  assert.deepEqual(s.forks[1]?.asked, ["trader.halt"]);
  assert.deepEqual(s.forks.map((fork) => fork.halt), [false, true]);
});

test("HALT sent to a frozen engine is kept: the engine started in its place has HALT on, and the one after does not", async () => {
  const s = setup();
  await s.requests.request("trader.state", {});
  s.forks[0].ready();
  s.forks[0].frozen = true;
  const halt = s.requests.request("trader.halt", {});
  s.advance(120_000);
  await s.requests.check();
  await s.settle();
  assert.deepEqual(await halt, { ok: false, message: "The agent-trader engine stopped (exit code 137). HALT is kept: the next engine starts with it on." });
  assert.deepEqual(s.forks.map((fork) => fork.halt), [false, true]);
  // Its ready report says HALT is on in its store, which every later engine on that data folder reads.
  s.forks[1].ready();
  s.forks[1].crash();
  s.advance(120_000);
  await s.requests.check();
  assert.deepEqual(s.forks.map((fork) => fork.halt), [false, true, false]);
});

test("HALT an engine answered is not carried to the next one", async () => {
  const s = setup();
  await s.requests.request("trader.state", {});
  s.forks[0].ready();
  assert.equal((await s.requests.request("trader.halt", {})).ok, true);
  s.forks[0].crash();
  s.advance(120_000);
  await s.requests.check();
  assert.deepEqual(s.forks.map((fork) => fork.halt), [false, false]);
  const reopened = setup(s.haltOwedPath);
  await reopened.requests.request("trader.state", {});
  assert.deepEqual(reopened.forks.map((fork) => fork.halt), [false]);
});

test("HALT sent to a frozen engine is kept when the app is closed: the next time it opens, its first engine starts with HALT on", async () => {
  const s = setup();
  await s.requests.request("trader.state", {});
  s.forks[0].ready();
  s.forks[0].frozen = true;
  void s.requests.request("trader.halt", {});
  assert.equal(s.requests.beginQuit(), true);
  s.advance(120_000);
  await s.requests.check();
  await s.settle();
  assert.deepEqual([s.killed, s.quits()], [[s.forks[0].pid], 1]);
  const reopened = setup(s.haltOwedPath);
  await reopened.requests.request("trader.state", {});
  assert.deepEqual(reopened.forks.map((fork) => fork.halt), [true]);
  // Its ready report says HALT is on in its store, which keeps it until Resume, so nothing more is owed.
  reopened.forks[0].ready();
  const third = setup(s.haltOwedPath);
  await third.requests.request("trader.state", {});
  assert.deepEqual(third.forks.map((fork) => fork.halt), [false]);
});

test("closing the app stops the watchdog: a frozen engine is force-stopped after 2 minutes, not started again, and the app quits", async () => {
  const s = setup();
  await s.requests.request("trader.state", {});
  s.forks[0].ready();
  s.forks[0].frozen = true;
  assert.equal(s.requests.beginQuit(), true);
  assert.deepEqual(s.forks[0].asked, ["trader.state", "trader.stop"]);
  s.advance(119_999);
  await s.requests.check();
  await s.settle();
  assert.deepEqual([s.killed, s.quits()], [[], 0]);
  s.advance(1);
  await s.requests.check();
  await s.settle();
  assert.deepEqual(s.killed, [s.forks[0].pid]);
  assert.equal(s.forks.length, 1);
  assert.deepEqual(s.alerts, []);
  assert.equal(s.quits(), 1);
});

test("Restart engine on a frozen engine leaves it watched: it is force-stopped and started again after 2 minutes", async () => {
  const s = setup();
  await s.requests.request("trader.state", {});
  s.forks[0].ready();
  s.forks[0].frozen = true;
  void s.requests.request("trader.restart", {});
  s.advance(120_000);
  await s.requests.check();
  await s.settle();
  assert.deepEqual(s.killed, [s.forks[0].pid]);
  assert.equal(s.forks.length, 2);
  assert.deepEqual(s.alerts, ["Demo 1 false"]);
});

test("Restart engine starts a new watch for the day, in which the hour's restarts by the watchdog still count", async () => {
  const s = setup();
  await s.requests.request("trader.state", {});
  s.forks[0].ready();
  for (let restart = 0; restart < 2; restart++) {
    s.advance(120_000);
    await s.requests.check();
    await s.settle();
    s.forks.at(-1)!.ready();
  }
  assert.deepEqual(s.alerts, ["Demo 1 false", "Demo 2 false"]);
  await s.requests.request("trader.restart", {});
  s.forks.at(-1)!.ready();
  s.advance(120_000);
  await s.requests.check();
  await s.settle();
  assert.deepEqual(s.alerts, ["Demo 1 false", "Demo 2 false", "Demo 3 true"]);
  assert.equal(s.halts.length, 1);
  assert.equal(s.forks.length, 4);
});
