// Intent: the approved plan's engine watchdog in the desktop app - the app's engine is started again when
// its heartbeat is missing for 2 minutes, with a notification, and only after a person started it that
// day: the window's first request or Restart engine while no engine runs. The panel's own polling starts nothing, and closing the
// app stops the watchdog. HALT, the panel's one-click stop, is never lost to a restart or to closing the
// app before an engine confirmed it, and a saved HALT that cannot be written, read or removed is never
// silently dropped: its answer says so at once, the engine waits and every answer says why, or Resume is
// refused. The watchdog's three restarts an hour count across closing and opening the app again.
import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createRequests, type EngineProcess } from "../src/requests.ts";
import { inEngineSession, londonDay, watchdogFiles } from "../../src/watchdog/local.ts";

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
  readonly awaitPanel: boolean;
  constructor(halt: boolean, awaitPanel: boolean) {
    super();
    this.halt = halt;
    this.awaitPanel = awaitPanel;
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

// haltOwedPath: the same data folder's file, for the app opened again on it. The watchdog keeps its
// restarts in that folder, as the app does.
function setup(haltOwedPath = path.join(mkdtempSync(path.join(appHomes, "app-")), "data", "desktop-halt-owed")) {
  const store = watchdogFiles(path.dirname(haltOwedPath));
  let now = 0;
  const forks: StandIn[] = [];
  const alerts: string[] = [];
  const killed: number[] = [];
  const halts: string[] = [];
  const logs: string[] = [];
  let quits = 0;
  const requests = createRequests({
    fork: (halt, awaitPanel) => {
      // The engine makes its data folder as it starts.
      mkdirSync(path.dirname(haltOwedPath), { recursive: true });
      const child = new StandIn(halt, awaitPanel);
      forks.push(child);
      return child;
    },
    quit: () => { quits++; },
    haltOwedPath,
    watchdog: {
      monotonic: () => now,
      londonDay,
      inSession: inEngineSession,
      log: (line) => logs.push(line),
      halt: (reason) => halts.push(reason),
      keptRestarts: () => store.keptRestarts(),
      keepRestarts: (ago) => store.keepRestarts(ago),
      alert: (label, restart, halted) => alerts.push(`${label} ${restart} ${halted}`),
      forceKill: (child) => {
        killed.push(child.pid!);
        queueMicrotask(() => (child as StandIn).emit("exit", 137));
      },
    },
  });
  const settle = async () => { for (let turn = 0; turn < 8; turn++) await null; };
  return { requests, forks, alerts, killed, halts, logs, haltOwedPath, quits: () => quits, advance: (ms: number) => { now += ms; }, settle };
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

// The approved plan keeps HALT pressed before the first engine is up, and its watchdog brings a stalled
// engine back to trading, also while the window is hidden and asks for nothing.
test("only the engine the opening window starts leaves its loop for the panel", async () => {
  const s = setup();
  await s.requests.request("trader.state", {});
  s.forks[0].ready();
  s.advance(120_000);
  await s.requests.check();
  await s.settle();
  assert.deepEqual(s.forks.map(child => child.awaitPanel), [true, false]);
});

test("a crashed engine is not started by the panel's polling, and Restart engine starts it without a second restart", async () => {
  const s = setup();
  await s.requests.request("trader.state", {});
  s.forks[0].ready();
  s.forks[0].crash();
  for (let poll = 0; poll < 3; poll++) {
    assert.deepEqual(await s.requests.request("trader.state", {}), { ok: false, message: "The agent-trader engine is stopped. Restart engine starts it." });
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

// A folder's permissions hold back the writes and reads of a user other than root, on POSIX only.
const permissionsHold = process.platform !== "win32" && process.getuid?.() !== 0;

test("a HALT that cannot be saved is answered at once, while the frozen engine has not answered, saying closing the app first loses it; it is still kept for the engine Restart engine starts in its place", { skip: !permissionsHold && "folder permissions hold back only a POSIX user other than root" }, async (t) => {
  const data = path.join(mkdtempSync(path.join(appHomes, "app-")), "data");
  mkdirSync(data);
  chmodSync(data, 0o500);
  t.after(() => chmodSync(data, 0o700));
  const s = setup(path.join(data, "desktop-halt-owed"));
  await s.requests.request("trader.state", {});
  s.forks[0].ready();
  s.forks[0].frozen = true;
  const answers: { ok: boolean; message?: string }[] = [];
  void s.requests.request("trader.halt", {}).then((value) => answers.push(value));
  await s.settle();
  assert.equal(answers.length, 1);
  assert.equal(answers[0].ok, false);
  assert.match(answers[0].message!, /^HALT is sent to the engine\. HALT is kept: if this engine ends before it has it on, the next one starts with it on\. It could not be saved for the next time agent-trader opens \(EACCES[^)]*\), so it is lost if agent-trader closes first\. The panel shows HALT on once the engine has it\.$/);
  assert.deepEqual(s.forks[0].asked, ["trader.state", "trader.halt"]);
  // The watchdog force-stops the frozen engine and, unable to save that restart in the read-only folder, starts none.
  s.advance(120_000);
  await s.requests.check();
  await s.settle();
  assert.deepEqual(s.killed, [s.forks[0].pid]);
  assert.equal(s.forks.length, 1);
  assert.deepEqual(s.alerts, []);
  assert.equal((await s.requests.request("trader.restart", {})).ok, true);
  assert.deepEqual(s.forks.map((fork) => fork.halt), [false, true]);
});

test("a saved HALT that cannot be read holds the engine's start, and the panel's polling is answered why until Restart engine starts it, with that HALT on, once it can be read", { skip: !permissionsHold && "folder permissions hold back only a POSIX user other than root" }, async (t) => {
  const data = path.join(mkdtempSync(path.join(appHomes, "app-")), "data");
  mkdirSync(data);
  writeFileSync(path.join(data, "desktop-halt-owed"), "HALT pressed at 2026-12-07T14:44:00.000Z; no engine has confirmed it yet.\n");
  chmodSync(data, 0o000);
  t.after(() => chmodSync(data, 0o700));
  const s = setup(path.join(data, "desktop-halt-owed"));
  const held = await s.requests.request("trader.state", {});
  assert.equal(held.ok, false);
  assert.match((held as { message: string }).message, /^agent-trader cannot read .*desktop-halt-owed \(EACCES[^)]*\), where a HALT pressed before it last closed is saved, so the engine is not started\. Press Restart engine once it can be read\.$/);
  assert.deepEqual(await s.requests.request("trader.state", {}), held);
  assert.equal(s.forks.length, 0);
  chmodSync(data, 0o700);
  assert.equal((await s.requests.request("trader.restart", {})).ok, true);
  assert.deepEqual(s.forks.map((fork) => fork.halt), [true]);
});

test("Resume is refused while a saved HALT that would turn HALT on at the next open cannot be removed", async () => {
  const haltOwedPath = path.join(mkdtempSync(path.join(appHomes, "app-")), "data", "desktop-halt-owed");
  // A folder in place of the saved HALT stands for one the app cannot remove, such as a file another
  // program holds open on Windows.
  mkdirSync(haltOwedPath, { recursive: true });
  const s = setup(haltOwedPath);
  await s.requests.request("trader.state", {});
  assert.deepEqual(s.forks.map((fork) => fork.halt), [true]);
  s.forks[0].ready();
  assert.ok(s.logs.some((line) => /^HALT could not be cleared from the next time the app opens: /.test(line)));
  const refused = await s.requests.request("trader.resume", { confirm: "RESUME" });
  assert.equal(refused.ok, false);
  assert.match((refused as { message: string }).message, /^Resume refused: .*desktop-halt-owed holds a HALT saved for the next time agent-trader opens and cannot be removed \(.+\)\. Delete it first\.$/);
  assert.deepEqual(s.forks[0].asked, ["trader.state"]);
  rmSync(haltOwedPath, { recursive: true });
  assert.equal((await s.requests.request("trader.resume", { confirm: "RESUME" })).ok, true);
  assert.deepEqual(s.forks[0].asked, ["trader.state", "trader.resume"]);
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

test("the app opened again on its data folder counts the watchdog's restarts of the past hour: after two, its first restart is the third, with HALT on", async () => {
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
  s.requests.beginQuit();
  await s.settle();
  assert.equal(s.quits(), 1);
  const reopened = setup(s.haltOwedPath);
  await reopened.requests.request("trader.state", {});
  reopened.forks[0].ready();
  reopened.forks[0].crash();
  reopened.advance(120_000);
  await reopened.requests.check();
  await reopened.settle();
  assert.deepEqual(reopened.alerts, ["Demo 3 true"]);
  assert.equal(reopened.halts.length, 1);
  assert.equal(reopened.forks.length, 2);
});
