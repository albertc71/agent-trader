import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import { desktop, freePort, recordedRun, scratchApp } from "../test/recorded-run.ts";
import { listReads, median } from "./speed-list-reads.ts";

const linux = process.platform === "linux";
let activeApp: ChildProcess | undefined;

// Keep the debugger round trip out of the click and input times.
async function panelTimings() {
  // Keep the lab's 150 ms pause. Idle callbacks align clicks with frames and hide differences between screens.
  const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 150));
  const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  async function time(action: () => void, target?: string) {
    const start = performance.now();
    action();
    while (target && !document.querySelector(target)) await frame();
    await frame();
    await frame();
    return performance.now() - start;
  }

  const screenSwitchMs: Record<string, number> = {};
  for (const name of ["Plans", "Orders", "Signals", "Models", "Schedule", "Risk", "Activity", "Overview"]) {
    await pause();
    const buttons = document.querySelectorAll<HTMLButtonElement>('nav[aria-label="agent-trader screens"] button');
    const button = [...buttons].find((item) => item.textContent?.trim() === name);
    if (!button) throw new Error(`Missing screen button for ${name}`);
    screenSwitchMs[name] = await time(() => button.click(), `#screen-${name.toLowerCase()}`);
  }

  await pause();
  const shortcut = new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true });
  const open = await time(() => window.dispatchEvent(shortcut), "#palette-search");
  const input = document.querySelector<HTMLInputElement>("#palette-search");
  if (!input) throw new Error("Missing palette search input");
  // Use the native setter so React sees a changed value on each input event.
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  const keystrokes: Record<string, number> = {};
  let query = "";
  for (const letter of "overview") {
    query += letter;
    setValue.call(input, query);
    const event = new Event("input", { bubbles: true });
    keystrokes[query] = await time(() => input.dispatchEvent(event));
  }
  return { screenSwitchMs, open, keystrokes };
}

// Playwright's default timeout does not cover page.evaluate or page.close.
function within<T>(what: string, task: Promise<T>, ms = 60_000) {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${what}`)), ms);
  });
  return Promise.race([task, timeout]).finally(() => clearTimeout(timer));
}

async function launch(root: string) {
  const { app } = scratchApp(root);
  const run = recordedRun(root);
  const exe = createRequire(import.meta.url)("electron") as string;
  const port = await freePort();
  const endpoint = `http://127.0.0.1:${port}`;
  const args = [
    app, `--user-data-dir=${path.join(root, "user-data")}`, `--remote-debugging-port=${port}`,
    ...(linux ? ["--ozone-platform=x11", "--password-store=basic"] : []),
    ...run.args,
  ];
  const start = performance.now();
  const child = spawn(exe, args, { cwd: app, stdio: "ignore" });
  activeApp = child;
  const closed = new Promise<void>((resolve) => child.once("close", resolve));
  const running = () => child.pid !== undefined && child.exitCode === null && child.signalCode === null;
  const exitError = () => new Error(`Desktop app exited with ${child.signalCode ?? child.exitCode}`);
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
    await page.waitForURL(/panel\.html$/);
    await page.waitForSelector("nav", { state: "attached" });
    const windowDrawn = performance.now() - start;
    await page.waitForFunction(() => document.querySelector("[data-testid=positions]") !== null, undefined, { polling: 10 });
    const firstData = performance.now() - start;

    // Switch screens on the first tick's results, even if the initial state arrived sooner.
    await page.waitForFunction(() => (document.querySelector("#last-tick")?.textContent ?? "--") !== "--", undefined, { polling: 10 });
    const panel = await within("screen switches and the Ctrl+K palette", page.evaluate(panelTimings));
    await within("the window to close", page.close());
    await within("the desktop app to exit", closed, process.platform === "win32" ? 240_000 : 120_000);
    if (child.exitCode !== 0) throw exitError();
    return { appUp, windowDrawn, firstData, ...panel };
  } finally {
    if (running()) {
      child.kill("SIGKILL");
      await within("the desktop process to stop", closed, 10_000);
    }
    activeApp = undefined;
  }
}

type Launch = Awaited<ReturnType<typeof launch>>;

async function measure() {
  // Keep store creation on the same disk as the app's data. The system temp folder can be in memory.
  const scratch = fs.mkdtempSync(path.join(desktop, ".speed-"));
  const cleanup = () => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  const interrupt = (signal: NodeJS.Signals) => {
    activeApp?.kill("SIGKILL");
    cleanup();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    const runs: Launch[] = [];
    for (let i = 0; i < 5; i++) runs.push(await launch(path.join(scratch, `run-${i}`)));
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
      screenSwitchMs: byName((run) => run.screenSwitchMs),
      slowestScreenSwitchMs: pick((run) => Math.max(...Object.values(run.screenSwitchMs))),
      paletteMs: {
        open: pick((run) => run.open),
        keystrokes: byName((run) => run.keystrokes),
        slowestKeystroke: pick((run) => Math.max(...Object.values(run.keystrokes))),
      },
      listReads: [1, 250, 1250].map((days) => listReads(scratch, days)),
    };
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    cleanup();
  }
}

if (linux && process.argv[2] !== "--under-xvfb") {
  const env: NodeJS.ProcessEnv = { ...process.env, XDG_SESSION_TYPE: "x11" };
  delete env.ELECTRON_OZONE_PLATFORM_HINT;
  delete env.OZONE_PLATFORM;
  delete env.WAYLAND_DISPLAY;
  const result = spawnSync("xvfb-run", ["-a", "-s", "-screen 0 1280x900x24", process.execPath, import.meta.filename, "--under-xvfb"], {
    env, stdio: "inherit",
  });
  if (result.error) throw new Error("Could not start xvfb-run, required for desktop speed measurements on Linux", { cause: result.error });
  process.exitCode = result.status ?? 1;
} else {
  console.log(JSON.stringify(await measure()));
}
