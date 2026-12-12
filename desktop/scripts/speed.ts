import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import type { SearchResults } from "../src/panel/model.ts";
import { desktop, freePort, recordedRun, scratchApp } from "../test/recorded-run.ts";
import { listReads, median, searchQueries } from "./speed-list-reads.ts";

const linux = process.platform === "linux";
const base = process.env.AGENT_TRADER_SPEED_BASE;

// Keep the debugger round trip out of the click and input times.
async function panelTimings({ base, seeded, cold }: { base: boolean; seeded: boolean; cold: boolean }) {
  // Keep the lab's 150 ms pause. Idle callbacks align clicks with frames and hide differences between screens.
  const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 150));
  const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  async function time(action: () => void, ready: () => boolean) {
    const start = performance.now();
    action();
    while (!ready()) await frame();
    await frame();
    await frame();
    return performance.now() - start;
  }

  const screens = ["Plans", "Orders", "Signals", "Models", "Schedule", "Risk", "Activity", "Overview"];
  const screenSwitchMs: Record<string, number> = {};
  for (const name of cold ? [] : screens) {
    await pause();
    const buttons = document.querySelectorAll<HTMLButtonElement>('nav[aria-label="agent-trader screens"] button');
    const button = [...buttons].find((item) => item.textContent?.trim() === name);
    if (!button) throw new Error(`Missing screen button for ${name}`);
    const target = `#screen-${name.toLowerCase()}`;
    screenSwitchMs[name] = await time(() => button.click(), () => document.querySelector(target) !== null);
  }

  await pause();
  const shortcut = new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true });
  const screenIds = screens.map((name) => name.toLowerCase());
  const listed = (id: string) => document.querySelector(`[data-command="view:${id}"]`) !== null;
  const open = await time(() => window.dispatchEvent(shortcut), () =>
    document.querySelector("#palette-search") !== null && screenIds.every(listed));
  const input = document.querySelector<HTMLInputElement>("#palette-search");
  if (!input) throw new Error("Missing palette search input");
  // Use the native setter so React sees a changed value on each input event.
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  const typeOverview = async (paced: boolean) => {
    const keystrokes: Record<string, number> = {};
    let query = "";
    for (const letter of "overview") {
      if (paced) await pause();
      query += letter;
      // These matches follow the screen names and subtitles in desktop/src/panel/shell.tsx.
      const expected = query === "o" ? ["overview", "plans", "orders", "models", "risk", "activity"] : ["overview"];
      const event = new Event("input", { bubbles: true });
      keystrokes[query] = await time(() => {
        setValue.call(input, query);
        input.dispatchEvent(event);
      }, () => screenIds.every((id) => listed(id) === expected.includes(id)));
    }
    return keystrokes;
  };
  let keystrokes: Record<string, number> = {}, pacedKeystrokes: Record<string, number> = {};
  if (!cold) {
    keystrokes = await typeOverview(false);
    setValue.call(input, "");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    while (!screenIds.every(listed)) await frame();
    pacedKeystrokes = await typeOverview(true);
    setValue.call(input, "");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    while (!screenIds.every(listed)) await frame();
  }
  const searchKeystrokes: Record<string, number> = {};
  let completeMs: number | undefined;
  for (const query of ["a", "aa", "aap", "aapl"]) {
    const settled = () => base
      ? query === "a" ? screenIds.every(listed) : document.querySelector('[role="listbox"]')?.textContent?.trim() === "No matching commands or screens."
      : document.querySelector(`[data-settled-query="${query}"]`);
    const answered = cold && !base && query.length >= 2
      ? () => document.querySelector('[role="listbox"] [data-command]')?.textContent?.includes("AAPL")
      : settled;
    await pause();
    const start = performance.now();
    setValue.call(input, query);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    do { await frame(); } while (!answered());
    searchKeystrokes[query] = performance.now() - start;
    if (cold && query === "aapl") {
      while (!settled()) await frame();
      completeMs = performance.now() - start;
    }
    if (seeded && !cold && !base && query.length >= 2) {
      for (const kind of ["orders", "fills", "plans", "risk", "events"]) {
        if (!document.querySelector(`[data-command^="${kind}:"]`)?.textContent?.includes("AAPL")) {
          throw new Error(`Missing seeded ${kind} result for ${query}`);
        }
      }
    }
  }
  return { screenSwitchMs, open, keystrokes, pacedKeystrokes, searchKeystrokes, completeMs };
}

async function seededTimings(queries: string[]) {
  const search = (query: string) => window.traderRequest("trader.search", { query }) as Promise<SearchResults>;
  function check(query: string, answer: SearchResults) {
    const found = query === "10000001"
      ? answer.orders.rows.some(o => o.id === "open-0" && o.orderId === 10000001) &&
        answer.fills.rows.some(f => f.intentId === "open-0" && f.orderId === 10000001)
      : query === "tick" || query === "fin"
        ? answer.events.rows.some(e => e.summary === "Tick finished")
        : answer.orders.rows.some(o => o.symbol === "AAPL" && o.kind === "open") &&
          answer.fills.rows.some(f => f.symbol === "AAPL" && f.kind === "open") &&
          answer.plans.rows.some(p => p.plan.stocks.AAPL?.rating === "Buy") &&
          answer.risk.rows.some(r => r.symbol === "AAPL" && r.limit === "buy");
    if (!found || answer.reading) throw new Error(`Missing seeded search results for ${query}`);
  }

  const start = performance.now();
  const answer = await search("aapl");
  const coldMs = Math.round((performance.now() - start) * 100) / 100;
  check("aapl", answer);
  const warmMs: Record<string, number> = {};
  for (const query of queries) {
    const times: number[] = [];
    for (let i = 0; i < 15; i++) {
      const before = performance.now();
      const result = await search(query);
      times.push(performance.now() - before);
      check(query, result);
    }
    warmMs[query] = Math.round(times.sort((a, b) => a - b)[7] * 100) / 100;
  }
  return { coldMs, warmMs };
}

// Playwright's default timeout does not cover page.evaluate or page.close.
function within<T>(what: string, task: Promise<T>, ms = 60_000) {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${what}`)), ms);
  });
  return Promise.race([task, timeout]).finally(() => clearTimeout(timer));
}

async function launch(root: string, interrupted: AbortSignal, mode: "empty" | "seeded" | "cold" | "unindexed" = "empty") {
  const { app } = scratchApp(root, base);
  const panelUrl = pathToFileURL(fs.realpathSync(path.join(app, "dist", "panel", "panel.html"))).href;
  const run = recordedRun(root);
  const exe = createRequire(import.meta.url)("electron") as string;
  const port = await freePort();
  interrupted.throwIfAborted();
  const endpoint = `http://127.0.0.1:${port}`;
  const args = [
    app, `--user-data-dir=${path.join(root, "user-data")}`, `--remote-debugging-port=${port}`,
    ...(linux ? ["--ozone-platform=x11", "--password-store=basic"] : []),
    ...run.args,
  ];
  const start = performance.now();
  const child = spawn(exe, args, { cwd: app, stdio: "ignore" });
  const closed = new Promise<void>((resolve) => child.once("close", resolve));
  const running = () => child.pid !== undefined && child.exitCode === null && child.signalCode === null;
  const exitError = () => new Error(`Desktop app exited with ${child.signalCode ?? child.exitCode}`);
  const stop = () => {
    if (running() && !child.killed) {
      // Give Electron time to close its engine before removing the stores.
      child.kill("SIGTERM");
      const force = setTimeout(() => { if (running()) child.kill("SIGKILL"); }, 10_000);
      void closed.then(() => clearTimeout(force));
    }
    return closed;
  };
  interrupted.addEventListener("abort", stop, { once: true });
  try {
    await once(child, "spawn");
    const signal = AbortSignal.timeout(60_000);
    for (;;) {
      if (!running()) throw exitError();
      if (signal.aborted) throw new Error("Timed out waiting for the debugging port");
      if (await fetch(`${endpoint}/json/version`, { signal }).then((response) => response.ok, () => false)) break;
      await delay(20);
    }
    const appUp = performance.now() - start;
    const browser = await chromium.connectOverCDP(endpoint, { timeout: 60_000 });
    const context = browser.contexts()[0];
    context.setDefaultTimeout(60_000);
    const page = context.pages()[0] ?? await context.waitForEvent("page");
    await page.waitForURL((url) => url.href === panelUrl);
    await page.waitForSelector("nav");
    const windowDrawn = performance.now() - start;
    await page.waitForFunction(() => document.querySelector("[data-testid=positions]")?.textContent?.includes("MSFT"), undefined, { polling: 10 });
    const firstData = performance.now() - start;

    // How long after launch an unindexed history first shows a real match, and answers in full.
    let backfilling: boolean | undefined, firstMatch: number | undefined, complete: number | undefined;
    while (mode === "unindexed" && complete === undefined) {
      const found = await page.evaluate(async () => await window.traderRequest("trader.search", { query: "aapl" }) as SearchResults);
      backfilling ??= found.reading;
      if (found.orders.rows.length) firstMatch ??= performance.now() - start;
      if (!found.reading) complete = performance.now() - start;
    }
    // Switch screens on the first tick's results, even if the initial state arrived sooner.
    await page.waitForFunction(() => (document.querySelector("#last-tick")?.textContent ?? "--") !== "--", undefined, { polling: 10 });
    // The first timed request and the first palette opening each need a fresh engine.
    const search = mode === "seeded" && !base ? await within("seeded history search", page.evaluate(seededTimings, searchQueries)) : undefined;
    const panel = mode === "unindexed" ? null : await within("screen switches and the Ctrl+K palette", page.evaluate(panelTimings, {
      base: !!base, seeded: mode !== "empty", cold: mode === "cold",
    }));
    if (page.url() !== panelUrl) throw new Error("Refusing to close a page outside this launch's scratch app");
    await within("the window to close", page.close());
    await within("the desktop app to exit", closed, process.platform === "win32" ? 240_000 : 120_000);
    if (child.exitCode !== 0) throw exitError();
    return { appUp, windowDrawn, firstData, backfilling, firstMatch, complete, search, panel };
  } finally {
    await stop();
    interrupted.removeEventListener("abort", stop);
  }
}

type Launch = Awaited<ReturnType<typeof launch>>;

async function measure() {
  // Keep store creation on the same disk as the app's data. The system temp folder can be in memory.
  const scratch = fs.mkdtempSync(path.join(desktop, ".speed-"));
  const controller = new AbortController();
  const { signal } = controller;
  const interrupt = (name: NodeJS.Signals) => {
    if (signal.aborted) return;
    process.exitCode = name === "SIGINT" ? 130 : 143;
    controller.abort();
  };
  const stop = () => interrupt("SIGTERM");
  const message = (value: unknown) => { if (value === "stop") stop(); };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  process.on("message", message);
  process.on("disconnect", stop);
  process.channel?.unref();
  if (process.connected === false) stop();
  try {
    const runs: Launch[] = [];
    for (let i = 0; i < 5; i++) {
      if (signal.aborted) return;
      runs.push(await launch(path.join(scratch, `run-${i}`), signal));
    }
    const histories = [];
    for (const days of [1, 250, 1250]) {
      if (signal.aborted) return;
      histories.push(await listReads(scratch, days));
      await delay(0); // Let signals and stop messages queued during synchronous seeding through.
    }
    if (signal.aborted) return;
    const unindexed = base ? undefined : await launch(path.join(scratch, "unindexed"), signal, "unindexed");
    const history = path.join(scratch, "history-1250", "data");
    function freshLaunch(mode: "seeded" | "cold", i: number) {
      const root = path.join(scratch, `${mode}-${i}`);
      fs.cpSync(history, path.join(root, "data"), { recursive: true });
      return launch(root, signal, mode);
    }
    const seeded = [], cold = [];
    for (let i = 0; i < runs.length; i++) {
      if (signal.aborted) return;
      const run = await freshLaunch("seeded", i);
      seeded.push({ firstData: run.firstData, ...run.search, searchKeystrokes: run.panel!.searchKeystrokes });
      if (signal.aborted) return;
      const { panel } = await freshLaunch("cold", i);
      cold.push({ firstResultMs: panel!.searchKeystrokes, completeMs: panel!.completeMs! });
    }
    const medians = (samples: Record<string, number>[]) =>
      Object.fromEntries(Object.keys(samples[0]).map(key => [key, median(samples.map(sample => sample[key]))]));
    const pick = (read: (run: Launch) => number) => Math.round(median(runs.map(read)));
    const byName = (read: (run: Launch) => Record<string, number>) =>
      Object.fromEntries(Object.keys(read(runs[0])).map((name) => [name, pick((run) => read(run)[name])]));
    return {
      launches: runs.length,
      platform: process.platform,
      startMs: {
        appUp: pick((run) => run.appUp),
        windowDrawn: pick((run) => run.windowDrawn),
        firstData: pick((run) => run.firstData),
      },
      screenSwitchMs: byName((run) => run.panel!.screenSwitchMs),
      // These screens can still show an empty chart or a skeleton after the two frames.
      screenSwitchStopsAtShell: ["Signals", "Models", "Schedule"],
      slowestScreenSwitchMs: pick((run) => Math.max(...Object.values(run.panel!.screenSwitchMs))),
      paletteMs: {
        open: pick((run) => run.panel!.open),
        keystrokes: byName((run) => run.panel!.keystrokes),
        slowestKeystroke: pick((run) => Math.max(...Object.values(run.panel!.keystrokes))),
        pacedKeystrokes: byName((run) => run.panel!.pacedKeystrokes),
        searchKeystrokes: byName((run) => run.panel!.searchKeystrokes),
        slowestPacedKeystroke: pick((run) => Math.max(...Object.values(run.panel!.pacedKeystrokes))),
      },
      listReads: histories,
      unindexedStartMs: unindexed && { firstData: unindexed.firstData, stillBackfilling: unindexed.backfilling, firstMatch: unindexed.firstMatch, complete: unindexed.complete },
      seededSearch: {
        tradingDays: 1250,
        firstData: median(seeded.map(run => run.firstData)),
        coldMs: base ? undefined : median(seeded.map(run => run.coldMs!)),
        warmMs: base ? undefined : medians(seeded.map(run => run.warmMs!)),
        searchKeystrokes: medians(seeded.map(run => run.searchKeystrokes)),
        samples: seeded,
      },
      coldPalette: {
        tradingDays: 1250,
        firstResultMs: medians(cold.map(run => run.firstResultMs)),
        completeMs: median(cold.map(run => run.completeMs)),
        samples: cold,
      },
    };
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    await fs.promises.rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    process.off("message", message);
    process.off("disconnect", stop);
  }
}

type Xvfb = { pid: number; start: string };

function xvfbStart(pid: number, parent?: number) {
  let stat: string;
  try { stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8"); } catch { return; }
  const end = stat.lastIndexOf(")");
  if (stat.slice(0, end + 1) !== `${pid} (Xvfb)`) return;
  // After the command name, stat starts at field 3 (state). Start time is field 22.
  const fields = stat.slice(end + 1).trim().split(/\s+/);
  if (fields[0] === "Z" || (parent !== undefined && fields[1] !== String(parent))) return;
  return fields[19];
}

async function trackXvfb(wrapper: ChildProcess): Promise<Xvfb | undefined> {
  const parent = wrapper.pid;
  while (parent !== undefined && wrapper.exitCode === null && wrapper.signalCode === null) {
    let children: string;
    try { children = fs.readFileSync(`/proc/${parent}/task/${parent}/children`, "utf8"); } catch { return; }
    for (const id of children.match(/\d+/g) ?? []) {
      const pid = Number(id);
      const start = xvfbStart(pid, parent);
      if (start) return { pid, start };
    }
    await delay(50);
  }
}

async function stopXvfb({ pid, start }: Xvfb) {
  const running = () => xvfbStart(pid) === start;
  try {
    if (!running()) return;
    process.kill(pid, "SIGTERM");
    for (let i = 0; i < 20 && running(); i++) await delay(50);
    if (running()) process.kill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

if (linux && process.argv[2] !== "--under-xvfb") {
  // xvfb-run can leave its authority file on interruption. Keep Chromium's socket paths short.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-xvfb-"));
  const restore = process.env.TMPDIR === undefined ? ["-u", "TMPDIR"] : [`TMPDIR=${process.env.TMPDIR}`];
  const env: NodeJS.ProcessEnv = { ...process.env, XDG_SESSION_TYPE: "x11", TMPDIR: tmp };
  delete env.ELECTRON_OZONE_PLATFORM_HINT;
  delete env.OZONE_PLATFORM;
  delete env.WAYLAND_DISPLAY;
  let interrupted: number | undefined;
  let report: unknown;
  let closed: Promise<void> | undefined;
  let tracking: Promise<Xvfb | undefined> | undefined;
  try {
    const child = spawn("xvfb-run", [
      "-a", "-s", "-screen 0 1280x900x24", "env", ...restore, process.execPath, import.meta.filename, "--under-xvfb",
    ], { env, stdio: ["inherit", "inherit", "inherit", "ipc"] });
    tracking = trackXvfb(child);
    child.once("message", (value) => { report = value; });
    if (child.pid !== undefined) closed = new Promise<void>((resolve) => child.once("close", resolve));
    const interrupt = (signal: NodeJS.Signals) => {
      interrupted ??= signal === "SIGINT" ? 130 : 143;
      if (child.connected) child.send("stop", () => {});
    };
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);
    // A stranded Xvfb holds the IPC channel open, so cleanup must start at the shell's exit.
    await once(child, "exit");
    process.exitCode = child.exitCode ?? 1;
  } catch (error) {
    throw new Error("Could not start xvfb-run, required for desktop speed measurements on Linux", { cause: error });
  } finally {
    try {
      const xvfb = await tracking;
      if (xvfb) await stopXvfb(xvfb);
      if (closed) await within("xvfb-run to close", closed);
    } finally {
      await fs.promises.rm(tmp, { recursive: true, force: true });
    }
  }
  if (interrupted) process.exitCode = interrupted;
  else if (process.exitCode === 0) {
    if (!report) throw new Error("The desktop speed command returned no report");
    console.log(JSON.stringify(report));
  }
} else {
  const report = await measure();
  if (report && !process.exitCode) {
    if (linux) await new Promise<void>((resolve, reject) => {
      process.send!(report, (error) => error ? reject(error) : resolve());
    });
    else console.log(JSON.stringify(report));
  }
}
