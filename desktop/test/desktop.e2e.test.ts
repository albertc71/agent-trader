// End-to-end journey for the desktop app the approved plan asks for: every screen and control, driven
// through the desktop window, its request bridge and its engine process, on recorded eToro answers in a
// scratch data folder. Nothing here reads a key or sends an order anywhere.
// Set AGENT_TRADER_DESKTOP_SHOTS to a folder to keep a picture of each screen, and AGENT_TRADER_DESKTOP_EXE
// to an installed or unpacked agent-trader.exe to run every journey against it instead of the built dist folder.
// AGENT_TRADER_DESKTOP_SHOT_SCALE (such as 2) and AGENT_TRADER_DESKTOP_SHOT_THEME (light or dark) fix the
// pictures' pixel scale and theme whatever this computer's display settings are; desktop/intro uses them.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { build } from "esbuild";
import { createSaxoOAuthStandIn } from "../../src/broker/adapters/saxo/oauth-stand-in.ts";
import { createSaxoStandIn } from "../../src/broker/adapters/saxo/stand-in.ts";
import fuses from "@electron/fuses";
import fuseConstants from "@electron/fuses/dist/constants.js";
import { chromium, type Browser, type CDPSession, type Page } from "playwright-core";
import { acquireEngineLock } from "../../src/loop/runtime.ts";
import { openJournal } from "../../src/orders/journal.ts";
import { loadRiskConfig } from "../../src/risk/config.ts";
import { createRiskEngine } from "../../src/risk/engine.ts";
import { openRiskStore } from "../../src/risk/store.ts";
import { AAPL_BUY, inputs, NOW } from "../../src/risk/test-inputs.ts";
import { restartGateFiles } from "../src/restart-gate.ts";
import { privateDisplay } from "./private-display.ts";
import { startupDiagnostic } from "./startup-diagnostic.ts";
import { desktop, freePort, recordedPlanReview, recordedRun, repo, scratchApp, seedOlderHistory } from "./recorded-run.ts";
import { recordedIbkr, recordedIbkrPlan } from "./recorded-ibkr.ts";
import { recordedSaxo } from "./recorded-saxo.ts";
import type { SaxoCard } from "../src/saxo-worker.ts";
import type { IbkrCard } from "../src/ibkr-worker.ts";

const shots = process.env.AGENT_TRADER_DESKTOP_SHOTS;
const packaged = process.env.AGENT_TRADER_DESKTOP_EXE;
const shotScale = Number(process.env.AGENT_TRADER_DESKTOP_SHOT_SCALE ?? 0);
const shotTheme = process.env.AGENT_TRADER_DESKTOP_SHOT_THEME as "light" | "dark" | undefined;
const scaled = new WeakMap<Page, CDPSession>();
const NOTICE = "TradingView Lightweight Charts™ Copyright (с) 2025 TradingView, Inc. https://www.tradingview.com/";
// On Linux the windows open on an X display of the tests' own; see private-display.ts.
const display = process.platform === "linux" ? await privateDisplay() : undefined;
test.after(() => display?.stop());

type App = { page: Page; quit: () => Promise<void> };

async function waitFor(what: string, ms: number, done: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([done, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for ${what}`)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function launch(t: import("node:test").TestContext, root: string, args: string[], appFolder = desktop): Promise<App> {
  const [exe, app] = packaged ? [packaged, []] : [createRequire(import.meta.url)("electron") as string, [appFolder]];
  const port = await freePort();
  // Its own Electron profile keeps the app's single-instance lock away from an agent-trader already open,
  // and keeps an installed app's own config and data folder in the scratch folder.
  const diagnostic = process.platform === "linux" && process.env.PLATFORM_PROBE ? startupDiagnostic() : undefined;
  const child = spawn(exe, [...app, `--user-data-dir=${path.join(root, "user-data")}`, `--remote-debugging-port=${port}`, ...args], { stdio: ["ignore", "ignore", diagnostic ? "pipe" : "ignore"], env: display?.env });
  if (diagnostic) child.stderr!.on("data", diagnostic.observe);
  const spawned = once(child, "spawn");
  const closed = new Promise<void>((resolve) => child.once("close", resolve));
  const running = () => child.pid !== undefined && child.exitCode === null && child.signalCode === null;
  const errors: unknown[] = [];
  child.on("error", (error) => {
    if (child.pid !== undefined) errors.push(error);
  });
  let browser: Browser | undefined;
  let page: Page | undefined;
  let quitting: Promise<void> | undefined;
  const disconnect = async () => {
    if (!browser?.isConnected()) return;
    try { await browser.close(); } catch (error) {
      if (browser.isConnected()) throw error;
    }
  };
  const quit = () => quitting ??= (async () => {
    await waitFor("the window to close and the debugger to disconnect", 30_000, (async () => {
      // Playwright's default close tolerates the target disappearing before Chromium replies.
      if (running() && page && !page.isClosed()) await page.close();
      await disconnect();
    })());
    // On Windows the child can stay alive long after Electron has reported quit.
    await waitFor("the Electron child to close", process.platform === "win32" ? 240_000 : 120_000, closed);
    assert.equal(child.exitCode, 0, `Desktop app did not exit normally (signal: ${child.signalCode})`);
  })();
  t.after(async () => {
    const attempt = async (step: () => Promise<void>) => {
      try { await step(); } catch (error) { errors.push(error); }
    };
    if (page && !quitting) await attempt(quit);
    await attempt(async () => {
      if (running()) child.kill();
      if (child.pid !== undefined) await waitFor("the desktop process to close", 10_000, closed);
    });
    await attempt(() => waitFor("the debugger to disconnect", 10_000, disconnect()));
    // Chromium subprocesses can still be releasing profile handles after Electron closes on Windows.
    await attempt(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, "Desktop shutdown and cleanup failed");
  });
  if (diagnostic) await spawned.catch(() => { throw diagnostic.failure(null, null); });
  else await spawned;
  const endpoint = `http://127.0.0.1:${port}`;
  for (let tries = 0; ; tries++) {
    if (!running()) {
      if (!diagnostic) throw new Error(`Desktop app exited with ${child.exitCode} (signal: ${child.signalCode})`);
      // The exit event may precede the last stderr read.
      await waitFor("Electron startup output to close", 10_000, closed).catch(() => { throw diagnostic.failure(null, null); });
      throw diagnostic.failure(child.exitCode, child.signalCode);
    }
    if (await fetch(`${endpoint}/json/version`).then(() => true, () => false)) break;
    if (tries === 1500) throw diagnostic?.failure(null, null) ?? new Error("Desktop app did not open its debugging port");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  browser = await chromium.connectOverCDP(endpoint);
  const context = browser.contexts()[0];
  if (diagnostic) child.stderr!.off("data", diagnostic.observe).resume();
  // The debugger can answer before the window has created or loaded its page.
  page = context.pages()[0] ?? (await context.waitForEvent("page"));
  await page.waitForURL(args.includes("--saxo") ? /saxo\.html$/ : args.includes("--ibkr") ? /ibkr\.html$/ : /panel\.html$/);
  if (shotScale > 0) {
    // Width and height 0 keep the window's own size, so the narrow-window step still narrows the layout.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 0, height: 0, deviceScaleFactor: shotScale, mobile: false });
    // The override belongs to this session, so the pictures are taken through it too.
    scaled.set(page, cdp);
  }
  if (shotTheme) await page.emulateMedia({ colorScheme: shotTheme });
  return { page, quit };
}

async function shot(page: Page, name: string): Promise<void> {
  if (!shots) return;
  if (shotScale > 0) {
    // Playwright sizes a screenshot by the scale it set itself, so on this connected window it draws at 1x
    // whatever the override says; Chromium's own capture keeps the override's scale.
    // Under the override the last click's hover lands at half its coordinates and lights another sidebar
    // item, so the pointer is parked in the top corner, which has no hover style.
    await page.mouse.move(0, 0);
    const { data } = (await scaled.get(page)!.send("Page.captureScreenshot", { format: "png" })) as { data: string };
    fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, "base64"));
  } else await page.screenshot({ path: path.join(shots, `${name}.png`) });
}

// The panel disables Check now while a request runs and enables it again when the answer arrives.
async function idle(page: Page): Promise<void> {
  await page.waitForFunction(() => document.querySelector("#tick:not([disabled])") !== null);
}

async function screen(page: Page, name: string): Promise<void> {
  await page.getByRole("navigation", { name: "agent-trader screens" }).getByRole("button", { name, exact: true }).click();
  await page.locator(`#screen-${name.toLowerCase()}`).waitFor();
}

async function fitsWindow(page: Page) {
  const layout = await page.evaluate(() => {
    const screens = [...document.querySelectorAll('#content > [id^="screen-"]')];
    const visible = screens.filter(screen => screen.getClientRects().length);
    const areas = visible.flatMap(screen => [screen, ...screen.querySelectorAll('[data-slot="table-container"], table, td, th')]);
    const overflow = areas.filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
      .map(el => [el.id || el.tagName, el.clientWidth, el.scrollWidth]);
    const splitWords: string[] = [];
    const range = document.createRange();
    for (const heading of visible.flatMap(screen => [...screen.querySelectorAll("th, [data-column-label]")])) {
      // Compact tables keep a one-pixel header for screen readers and show the labels beside the values.
      if ((heading.closest("thead") ?? heading).getBoundingClientRect().height <= 1) continue;
      const text = document.createTreeWalker(heading, NodeFilter.SHOW_TEXT);
      for (let node = text.nextNode(); node; node = text.nextNode()) {
        for (const word of node.textContent!.matchAll(/\S+/g)) {
          range.setStart(node, word.index);
          range.setEnd(node, word.index + word[0].length);
          const rects = [...range.getClientRects()];
          if (rects.some(rect => Math.abs(rect.top - rects[0].top) > 1)) splitWords.push(word[0]);
        }
      }
    }
    return { screens: screens.length, visible: visible.length, overflow, splitWords };
  });
  assert.deepEqual(layout, { screens: 1, visible: 1, overflow: [], splitWords: [] });
}

function state(page: Page): Promise<any> {
  return page.evaluate(() => (window as any).traderRequest("trader.state"));
}

async function until(what: string, deadline: number, done: () => boolean | Promise<boolean>): Promise<void> {
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// The kill switch as the engine's risk store saved it, read beside the engine that holds the store open.
function savedKillSwitch(data: string): { on: boolean } {
  const db = new DatabaseSync(path.join(data, "risk.sqlite"), { readOnly: true });
  try {
    const row = db.prepare("SELECT value FROM risk_state WHERE key = 'killSwitch'").get() as { value: string } | undefined;
    return row ? JSON.parse(row.value) : { on: false };
  } finally {
    db.close();
  }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// npm start on the same data folder, as a person might run it beside the app.
async function npmStart(args: string[]): Promise<{ code: number | null; output: string }> {
  const child = spawn(process.execPath, ["scripts/start.ts", "--port", "0", ...args], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const timer = setTimeout(() => child.kill(), 20_000);
  const [code] = (await once(child, "exit")) as [number | null];
  clearTimeout(timer);
  return { code, output };
}

// Intent: the captain's ask for an agent-trader app built from shadcn components as Packdeck is, running
// the trader itself, with the controls, screens and route editing of the approved plan.
test("desktop window drives every screen and control through its own engine", { timeout: 360_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-desktop-"));
  const run = recordedRun(root);
  const fixtures = JSON.parse(fs.readFileSync(run.fixturesPath, "utf8"));
  fixtures.plan.stocks.MSFT = { symbol: "MSFT", rating: "Hold", conviction: 0.6, thesis: "Keep the current position", entryCondition: "none", invalidation: "Below 390", positionSharePct: 0 };
  fixtures.plan.ratings.MSFT = "Hold";
  fs.writeFileSync(run.fixturesPath, JSON.stringify(fixtures));
  const app = await launch(t, root, run.args);
  const { page } = app;

  // The page gets the request bridge and nothing of Node.
  assert.deepEqual(await page.evaluate(() => [typeof (globalThis as any).require, typeof (globalThis as any).process, typeof (window as any).traderRequest]), ["undefined", "undefined", "function"]);
  assert.equal(await page.title(), "agent-trader");

  // Overview, once the engine's first tick has run on the recorded answers.
  await page.waitForFunction(() => (document.querySelector("#last-tick")?.textContent ?? "--") !== "--", undefined, { timeout: 60_000 });
  const first = await state(page);
  assert.equal(first.engine.recorded, true);
  assert.equal(first.engine.dataDir, run.data);
  assert.equal(first.status.running, true);
  assert.match(await page.locator("#engine-footer").innerText(), new RegExp(`pid ${first.engine.pid}`));
  assert.match(await page.locator("[data-testid=positions]").innerText(), /3384520392/);
  assert.match(await page.locator("[data-testid=equity]").innerText(), /US\$/);
  const status = page.getByTestId("status-line");
  const badge = page.locator('[data-slot="trader-brand"] [data-slot="badge"]');
  assert.match(await status.innerText(), /Trading/);
  assert.equal(await badge.innerText(), "Trading");
  assert.match(await status.innerText(), /London open · New York open/);
  assert.match(await status.innerText(), /Next plan: UK, Tue 8 Dec 07:30/);
  assert.match(await status.innerText(), /No errors/);
  assert.equal(await page.locator("#tick").innerText(), "Check now");
  assert.equal(await page.locator("#tick").getAttribute("title"), "Run tick");
  await shot(page, "overview");

  // A second engine on the same data folder is refused and names the app's engine.
  const second = await npmStart(["--data", run.data, "--fixtures", run.fixturesPath]);
  assert.equal(second.code, 1);
  assert.match(second.output, new RegExp(`Another trading engine already runs on this data folder: .*engine\\.lock is held by process ${first.engine.pid}`));

  await screen(page, "Plans");
  assert.match(await page.locator("[data-testid=plan-us]").innerText(), /Recorded desktop run/);
  assert.match(await page.locator("[data-testid=plan-us]").innerText(), /AAPL/);
  assert.equal(await page.getByTestId("plan-us").getByText("Confidence", { exact: true }).first().getAttribute("title"), "Conviction");
  await shot(page, "plans");

  for (const market of ["UK", "US"]) {
    const plan = page.getByTestId(`plan-${market.toLowerCase()}`);
    const rows = plan.locator("tbody tr");
    assert.equal(await rows.count(), 2);
    await plan.getByLabel(`${market} session stocks rating`).selectOption("Hold");
    assert.equal(await rows.count(), 1);
    assert.match(await rows.innerText(), /MSFT/);
    await plan.getByRole("button", { name: "Clear filters" }).click();
    await plan.getByLabel(`${market} session stocks stock`).selectOption("AAPL");
    assert.equal(await rows.count(), 1);
    assert.match(await rows.innerText(), /AAPL/);
    await plan.getByRole("button", { name: "Clear filters" }).click();
  }

  await screen(page, "Orders");
  const journal = page.getByRole("table", { name: "All orders" });
  assert.match(await journal.innerText(), /AAPL/);
  assert.doesNotMatch(await journal.innerText(), /instrument:/);
  assert.equal(await journal.getByText("Buy", { exact: true }).getAttribute("title"), "open");
  assert.match(await page.getByRole("tab", { name: /Not settled/ }).innerText(), /Not settled/);
  await shot(page, "orders");

  await screen(page, "Signals");
  await page.locator("#chart-counts").waitFor();
  assert.match(await page.locator("#chart-counts").innerText(), /^20 five-minute bars/);
  await page.locator("#price-chart canvas").first().waitFor();
  assert.equal((await page.locator("#chart-notice").innerText()).trim(), NOTICE);
  // TradingView's attribution logo is drawn in the chart, and like every link in the window it opens nothing.
  const logo = page.locator("#price-chart a[href*='tradingview.com']");
  assert.equal(await logo.count(), 1);
  assert.equal(await page.evaluate(() => window.open("https://www.tradingview.com/") === null), true);
  await shot(page, "signals");

  await screen(page, "Risk");
  assert.match(await page.locator("[data-testid=limits]").innerText(), /Per stock/);
  await shot(page, "risk");

  await screen(page, "Activity");
  assert.ok((await page.locator("[data-testid=loop-events] tbody tr").count()) > 0);
  await shot(page, "activity");

  const activity = page.getByTestId("loop-events");
  const kinds = activity.locator("tbody tr td:nth-child(2)");
  const allKinds = await kinds.allInnerTexts();
  const plans = allKinds.filter(kind => kind === "Plan");
  assert.ok(plans.length > 0 && plans.length < allKinds.length);
  await activity.getByLabel("Loop events kind").selectOption("planner");
  assert.deepEqual(await kinds.allInnerTexts(), plans);
  await screen(page, "Risk");
  await screen(page, "Activity");
  assert.equal(await activity.getByLabel("Loop events kind").inputValue(), "planner");
  assert.deepEqual(await kinds.allInnerTexts(), plans);
  await activity.getByLabel("Loop events stock").selectOption("AAPL");
  assert.equal(await activity.locator(".empty").innerText(), "No rows match");
  await activity.getByRole("button", { name: "Clear filters" }).click();
  assert.deepEqual(await kinds.allInnerTexts(), allKinds);

  // The recorded clock stands still, so only the answer confirms that the check finished.
  await page.click("#tick");
  await idle(page);
  assert.equal(await page.locator("#notice").innerText(), "Check finished.");

  // The palette opens on Ctrl+K and offers the same commands and the screens.
  await page.keyboard.press("Control+K");
  await page.locator("#palette-search").waitFor();
  const offered = await page.locator("[data-command]").evaluateAll((items) => items.map((item) => item.getAttribute("data-command")));
  for (const command of ["halt", "flatten", "tick", "restart", "view:overview", "view:models"]) assert.ok(offered.includes(command), `${command} is offered: ${offered}`);
  assert.equal(await page.locator('[data-command="tick"]').getAttribute("title"), "Run tick");
  assert.match(await page.locator('[data-command="tick"]').innerText(), /Check now/);
  assert.equal(offered.includes("resume"), false, "Resume is not offered while trading runs");
  for (const [alias, id] of [["Run tick", "tick"], ["Jev", "view:signals"], ["journal", "view:orders"], ["kill switch", "view:risk"]]) {
    await page.locator("#palette-search").fill(alias);
    const item = page.locator(`[data-command="${id}"]`);
    assert.ok(await item.isVisible(), alias);
    assert.ok(!(await item.innerText()).toLowerCase().includes(alias.toLowerCase()));
  }
  await page.locator("#palette-search").fill("Overview");
  await page.keyboard.press("Enter");
  await page.locator("#screen-overview").waitFor();
  assert.equal(await page.locator("#palette-search").count(), 0);

  // HALT is one click, from the top bar, with the reason "desktop".
  await page.click("#halt");
  await idle(page);
  await page.locator("#halt-banner").waitFor();
  assert.match(await page.locator("#halt-banner").innerText(), /desktop/);
  assert.equal(await page.locator("#flatten").isDisabled(), true);
  const halted = await state(page);
  assert.equal(halted.killSwitch.on, true);
  assert.match(await status.innerText(), /HALT on/);
  assert.equal(await badge.innerText(), "HALT on");
  assert.match(await status.innerText(), /AI planner paused/);
  assert.doesNotMatch(await status.innerText(), /Next plan/);
  await shot(page, "halt");

  // Resume needs RESUME typed, and is refused while data\HALT exists.
  fs.writeFileSync(path.join(run.data, "HALT"), "");
  await page.click("#resume");
  await page.locator("#resume-dialog").waitFor();
  await page.fill("#resume-word", "resume");
  assert.equal(await page.locator("#resume-confirm").isDisabled(), true);
  await page.fill("#resume-word", "RESUME");
  await page.click("#resume-confirm");
  await page.locator("#resume-error").waitFor();
  assert.match(await page.locator("#resume-error").innerText(), /Resume refused: the halt file .*HALT exists/);
  assert.equal((await state(page)).killSwitch.on, true);
  await shot(page, "resume-refused");
  fs.rmSync(path.join(run.data, "HALT"));
  await page.click("#resume-confirm");
  await page.locator("#resume-dialog").waitFor({ state: "detached" });
  await idle(page);
  assert.equal(await page.locator("#notice").innerText(), "Trading resumed.");
  assert.equal((await state(page)).killSwitch.on, false);
  assert.equal(await page.locator("#halt-banner").count(), 0);

  // Flatten asks once, then turns flatten on and closes the MSFT position through the order journal.
  await page.click("#flatten");
  await page.locator("#flatten-dialog").waitFor();
  assert.match(await page.locator("#flatten-dialog").innerText(), /the 1 open position/);
  await page.click("#flatten-confirm");
  await page.locator("#flatten-dialog").waitFor({ state: "detached" });
  await idle(page);
  await page.locator("#flatten-banner").waitFor();
  const flattened = await state(page);
  assert.equal(flattened.flatten.on, true);
  assert.equal(flattened.flatten.by, "desktop");
  assert.ok(flattened.orders.recentIntents.some((intent: any) => intent.kind === "close" && intent.subject.includes("3384520392")), "Flatten sent a close for the MSFT position");
  assert.match(await status.innerText(), /Flatten on/);
  assert.equal(await badge.innerText(), "Flatten on");
  await shot(page, "flatten");
  await screen(page, "Orders");
  assert.match(await journal.innerText(), /MSFT/);
  assert.doesNotMatch(await journal.innerText(), /instrument:|position:|order:/);
  assert.equal(await journal.locator('[title="position:3384520392"]').innerText(), "MSFT");
  await page.click("#resume");
  await page.fill("#resume-word", "RESUME");
  await page.click("#resume-confirm");
  await page.locator("#resume-dialog").waitFor({ state: "detached" });
  await idle(page);
  assert.equal((await state(page)).flatten.on, false);

  // Models: edit the planner mode and one role's effort, save them through npm start's loaders, restart.
  await screen(page, "Models");
  await page.locator("[data-role=manager]").waitFor();
  assert.equal(await page.locator("#planner-mode").inputValue(), "claude-cli");
  await page.selectOption("#planner-mode", "jev-only");
  await page.selectOption("[aria-label='manager effort']", "high");
  await page.click("#routes-save");
  await idle(page);
  assert.equal(await page.locator("#notice").innerText(), "Saved llm.json and planner.json. Restart the engine to use them.");
  assert.equal(JSON.parse(fs.readFileSync(path.join(run.config, "planner.json"), "utf8")).mode, "jev-only");
  assert.equal(JSON.parse(fs.readFileSync(path.join(run.config, "llm.json"), "utf8")).roles.manager.effort, "high");
  await shot(page, "models");
  const enginePid = (await state(page)).engine.pid;
  // While the restart runs, every other control waits, but HALT stays one click away, and pressing it
  // then leaves the restarted engine halted (the approved plan's one-click HALT).
  // A restart can be over before the window shows it, so the test holds it where the old engine is set
  // aside with its stores still open and the new one has not started, and lets it go only once the closing
  // engine has saved HALT. A HALT the panel holds back until the restart answers, or one only the new
  // engine is given, fails here.
  const gate = restartGateFiles(run.data);
  fs.writeFileSync(gate.hold, "");
  try {
    await page.click("#engine-restart");
    await until("the restart to stop with the old engine closing", Date.now() + 30_000, () => fs.existsSync(gate.closing));
    await page.locator("#app[aria-busy=true]").waitFor();
    const during = await page.evaluate(() => {
      const disabled = (selector: string) => (document.querySelector(selector) as HTMLButtonElement).disabled;
      return { tick: disabled("#tick"), halt: disabled("#halt") };
    });
    assert.deepEqual(during, { tick: true, halt: false });
    await page.click("#halt");
    await until("HALT to reach the closing engine", Date.now() + 30_000, () => savedKillSwitch(run.data).on);
  } finally {
    fs.rmSync(gate.hold, { force: true });
  }
  await idle(page);
  await page.locator("#halt-banner").waitFor();
  assert.equal(await page.locator("#error").count(), 0);
  const restarted = await state(page);
  assert.equal(restarted.killSwitch.on, true);
  assert.ok(restarted.killSwitch.reasons.some((reason: string) => reason.includes("desktop")), `HALT names the desktop: ${restarted.killSwitch.reasons}`);
  assert.equal(restarted.status.plannerMode, "jev-only");
  assert.equal(restarted.engine.pid, enginePid, "the engine restarts inside its own process");

  // The restarted engine's first reconcile records the AAPL buy's fill, which sits on AAPL's chart as a buy marker.
  await screen(page, "Signals");
  await page.waitForFunction(() => /^20 five-minute bars · 1 fill · [1-9]\d* chart checks?$/.test(document.querySelector("#chart-counts")?.textContent ?? ""), undefined, { timeout: 15_000 });
  if (shots) await page.locator("[data-testid=chart-section]").screenshot({ path: path.join(shots, "chart-aapl.png") });
  // Flatten's close of the MSFT position the app did not open is a sell fill on MSFT's chart.
  await page.selectOption("#chart-symbol", "MSFT");
  await page.waitForFunction(() => /^20 five-minute bars · 1 fill · /.test(document.querySelector("#chart-counts")?.textContent ?? ""), undefined, { timeout: 15_000 });
  const msft = await page.evaluate(() => (window as any).traderRequest("trader.chart", { symbol: "MSFT" }));
  assert.deepEqual(msft.fills.map((fill: any) => [fill.kind, fill.price]), [["close", 414.8]]);
  // Both orders record the commit they were built from: the repository's checkout, or for an installed app,
  // which runs outside any checkout, the commit its build stamped in. A packaged app is built from this head.
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  assert.deepEqual((await state(page)).orders.fills.map((fill: any) => [fill.kind, fill.gitHead]).sort(), [["close", head], ["open", head]]);
  if (shots) await page.locator("[data-testid=chart-section]").screenshot({ path: path.join(shots, "chart-msft.png") });
  if (shots) {
    // The whole Signals screen with AAPL's buy on its chart, once trading is resumed so no HALT banner
    // covers it. Nothing after this reads whether HALT is on.
    await page.click("#resume");
    await page.fill("#resume-word", "RESUME");
    await page.click("#resume-confirm");
    await page.locator("#resume-dialog").waitFor({ state: "detached" });
    await idle(page);
    await page.selectOption("#chart-symbol", "AAPL");
    await page.waitForFunction(() => /^20 five-minute bars · 1 fill · /.test(document.querySelector("#chart-counts")?.textContent ?? ""), undefined, { timeout: 15_000 });
    await shot(page, "signals-fill");
  }
  await screen(page, "Orders");
  await page.getByRole("tab", { name: "Fills" }).click();
  const fills = page.getByRole("table", { name: "Fills" });
  assert.match(await fills.innerText(), /MSFT/);
  assert.match(await fills.innerText(), /AAPL/);
  assert.doesNotMatch(await fills.innerText(), /instrument:|position:|order:/);
  await fitsWindow(page);
  await screen(page, "Models");

  // Intent: the captain's ask that the user sets the decision schedule as a cron schedule in a friendly
  // editor, twice a day by default, checked before it is saved. The recorded run decides on every check.
  await screen(page, "Schedule");
  await page.locator("[data-testid=schedule-reading]").waitFor();
  assert.equal(await page.locator("[data-testid=schedule-running]").innerText(), "Every 30-second check while a market is open");
  assert.equal(await page.locator("#schedule-preset").inputValue(), "every-check");
  await page.selectOption("#schedule-preset", "twice-daily");
  await page.waitForFunction(() => /^At 11:00 and 15:00, Monday to Friday/.test(document.querySelector("[data-testid=schedule-reading]")?.textContent ?? ""));
  assert.equal(await page.locator("#schedule-cron").inputValue(), "0 11,15 * * 1-5");
  assert.equal(await page.locator("[data-testid=schedule-next] tbody tr").count(), 6);
  await shot(page, "schedule");
  // A cron that fires every 15 minutes is refused, and Save stays off.
  await page.fill("#schedule-cron", "*/15 9-16 * * 1-5");
  await page.locator("[data-testid=schedule-error]").first().waitFor();
  assert.match(await page.locator("[data-testid=schedule-error]").first().innerText(), /15 minutes apart.*clause 23\.1\(e\)/);
  assert.equal(await page.locator("#schedule-preset").inputValue(), "custom");
  assert.equal(await page.locator("#schedule-save").isDisabled(), true);
  await shot(page, "schedule-refused");
  await page.fill("#schedule-cron", "30 14 * * 1-5");
  await page.waitForFunction(() => document.querySelector("[data-testid=schedule-error]") === null && (document.querySelector("[data-testid=schedule-reading]")?.textContent ?? "").startsWith("At 14:30, Monday to Friday"));
  await page.click("#schedule-save");
  await idle(page);
  assert.equal(await page.locator("#notice").innerText(), "Saved schedule.json. Restart the engine to use it.");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(run.config, "schedule.json"), "utf8")), { mode: "cron", cron: "30 14 * * 1-5", timeZone: "market" });
  await page.click("#schedule-restart");
  await idle(page);
  await page.waitForFunction(() => (document.querySelector("[data-testid=schedule-running]")?.textContent ?? "").startsWith("At 14:30, Monday to Friday"), undefined, { timeout: 30_000 });
  await shot(page, "schedule-saved");

  await screen(page, "Models");
  // A route npm start would refuse is refused here too, and nothing is written.
  const llmBefore = fs.readFileSync(path.join(run.config, "llm.json"), "utf8");
  await page.fill("[aria-label='analyst model']", "");
  await page.click("#routes-save");
  await idle(page);
  assert.ok((await page.locator("#error").innerText()).length > 0);
  assert.equal(fs.readFileSync(path.join(run.config, "llm.json"), "utf8"), llmBefore);

  // Near the 760 px minimum the sidebar becomes its icon rail.
  await page.setViewportSize({ width: 760, height: 560 });
  await page.locator("[data-collapsible=icon]").waitFor();
  // The rail narrows over a short transition and ends at the 48 px icon width.
  await page.waitForFunction(() => document.querySelector("[data-slot=sidebar-gap]")?.getBoundingClientRect().width === 48);
  // In a short window the screen scrolls rather than squeezing its cards, and each role's name keeps
  // clear of its provider.
  const layout = await page.evaluate(() => ({
    clipped: [...document.querySelectorAll("[data-slot=card]")].filter((card) => card.scrollHeight > card.clientHeight + 1).length,
    overlaps: [...document.querySelectorAll("[data-role]")].filter((row) => row.children[0].scrollWidth > row.children[0].clientWidth || row.children[0].getBoundingClientRect().right > row.children[1].getBoundingClientRect().left).map((row) => row.getAttribute("data-role")),
  }));
  assert.deepEqual(layout, { clipped: 0, overlaps: [] });
  await shot(page, "narrow");

  // A table can scroll inside a card even when the screen itself fits.
  for (const [width, height] of [[760, 560], [1180, 760], [1280, 900]]) {
    await page.setViewportSize({ width, height });
    await page.waitForFunction(width => document.querySelector("[data-slot=sidebar-gap]")!.getBoundingClientRect().width === width, width === 760 ? 48 : 212);
    for (const name of ["Overview", "Plans", "Orders", "Signals", "Models", "Schedule", "Risk", "Activity"]) {
      await screen(page, name);
      if (name === "Signals") await page.locator("#price-chart canvas").first().waitFor();
      if (name === "Models") await page.locator("[data-role=manager]").waitFor();
      if (name === "Schedule") await page.getByTestId("schedule-reading").waitFor();
      if (name === "Orders") {
        for (const tab of [/All orders/, /Fills/, /Not settled/]) {
          await page.getByRole("tab", { name: tab }).click();
          await fitsWindow(page);
        }
      } else await fitsWindow(page);
    }
  }

  // Closing the window stops the engine and lets data\engine.lock go.
  const engine = restarted.engine.pid as number;
  await app.quit();
  await until("the engine to stop", Date.now() + 10_000, () => !alive(engine));
  assert.equal(fs.existsSync(path.join(run.data, "engine.lock.pid")), false);
  const lock = acquireEngineLock(run.data);
  lock.release();
});

// User request — "a result opens its screen at its row" and "long lists get Show older through the same request"
test("Ctrl+K opens each matching stock row, Back preserves filters and Show older reaches the end of each list", { timeout: 120_000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-history-"));
  const run = recordedRun(root);
  const recordLateFill = seedOlderHistory(run);
  const app = packaged ? desktop : scratchApp(root).app;
  if (!packaged) fs.appendFileSync(path.join(app, "dist", "preload.cjs"), `
    ;(() => {
      const { ipcRenderer, contextBridge } = require("electron");
      const invoke = ipcRenderer.invoke.bind(ipcRenderer);
      const reads = [];
      ipcRenderer.invoke = (...args) => {
        if (args[1] === "trader.search" && args[2]?.list) reads.push(args[2]);
        return invoke(...args);
      };
      contextBridge.exposeInMainWorld("takeReads", () => reads.splice(0));
    })();
  `);
  const { page } = await launch(t, root, run.args, app);
  const reads = () => page.evaluate(() => (window as unknown as { takeReads(): { list: string; from?: string }[] }).takeReads());
  await page.waitForFunction(() => (document.querySelector("#last-tick")?.textContent ?? "--") !== "--");

  const stock = (label: string) => page.getByRole("combobox", { name: label + " stock", exact: true });
  async function marked(view: string, table?: string) {
    const selector = `#screen-${view} ${table ? `table[aria-label="${table}"] ` : ""}tr[aria-current="true"]`;
    await page.waitForFunction(selector => {
      const row = document.querySelector(selector);
      const screen = row?.closest('[id^="screen-"]');
      if (!row || !screen) return false;
      const box = row.getBoundingClientRect();
      const bounds = screen.getBoundingClientRect();
      return box.height > 0 && box.width > 0
        && box.top >= Math.max(0, bounds.top) && box.bottom <= Math.min(innerHeight, bounds.top + screen.clientHeight)
        && box.left >= Math.max(0, bounds.left) && box.right <= Math.min(innerWidth, bounds.left + screen.clientWidth);
    }, selector);
    return page.locator(selector).innerText();
  }
  const back = async (label: string) => {
    await page.getByRole("button", { name: "Back to newest" }).click();
    assert.equal(await stock(label).inputValue(), "MSFT");
    await stock(label).selectOption("");
  };
  const query = async (word: string) => {
    await page.locator("#palette-search").fill(word);
    await page.locator(`[data-settled-query="${word}"]`).waitFor();
  };
  const open = async (word: string) => {
    await page.keyboard.press("Control+K");
    await query(word);
  };
  async function oldest(section: string, count: number, expected: RegExp) {
    const area = page.getByTestId(section);
    const rows = area.getByRole("table").locator("tbody tr");
    const older = area.getByRole("button", { name: "Show older" });
    await older.waitFor();
    while (await older.count()) {
      const before = await rows.allInnerTexts();
      await older.click();
      await rows.nth(before.length).waitFor();
      const after = await rows.allInnerTexts();
      assert.deepEqual(after.slice(0, before.length), before, section);
      assert.ok(after.length <= before.length + 40, section);
    }
    const seeded = (await rows.allInnerTexts()).filter(row => /1[567]:00:00/.test(row));
    assert.equal(seeded.length, count, section);
    assert.equal(new Set(seeded).size, count, section);
    assert.match(seeded.at(-1)!, expected, section);
    assert.equal(await older.count(), 0);
  }

  await open("aapl");
  const found = page.locator('[role="listbox"] [role="option"]');
  for (const kind of ["positions", "plans", "orders", "fills", "risk", "events"]) {
    const matches = await page.locator(`[data-command^="${kind}:"]`).allInnerTexts();
    assert.ok(matches.length, kind);
    for (const row of matches) {
      assert.match(row, /AAPL/, kind);
      assert.doesNotMatch(row, /MSFT/, kind);
    }
  }
  const selected = page.locator('[data-command][aria-selected="true"]');
  const commands = await found.evaluateAll(items => items.map(item => item.getAttribute("data-command")));
  const fillIndex = commands.indexOf("fills:buy-88");
  assert.ok(commands.includes("more:orders") && fillIndex > commands.indexOf("more:orders"));
  for (let i = 0; i < fillIndex; i++) await page.keyboard.press("ArrowDown");
  assert.equal(await selected.getAttribute("data-command"), "fills:buy-88");
  await page.locator('[data-command="more:orders"] button').evaluate(button => (button as HTMLButtonElement).click());
  await page.locator('[data-command^="orders:"]').nth(5).waitFor();
  assert.equal(await selected.getAttribute("data-command"), "fills:buy-88");
  await page.locator('[data-command="positions:3384520391"] button').click();
  assert.match(await marked("overview"), /3384520391[\s\S]*AAPL/);

  await screen(page, "Plans");
  await stock("US session stocks").selectOption("MSFT");
  await open("aapl");
  await page.locator('[data-command^="plans:"] button').filter({ hasText: "US ·" }).first().click();
  assert.match(await marked("plans"), /AAPL[\s\S]*Breakout above Friday/);
  await page.getByRole("button", { name: "Back to today" }).click();
  assert.equal(await stock("US session stocks").inputValue(), "MSFT");

  await screen(page, "Risk");
  await stock("Risk gates").selectOption("MSFT");
  const size = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  try {
    await page.setViewportSize({ width: 1180, height: 360 });
    assert.ok(await page.getByRole("table", { name: "Risk gates" }).evaluate(table => table.getBoundingClientRect().top >= innerHeight));
    await open("aapl churn");
    await page.locator('[data-command="risk:89"] button').click();
    assert.match(await marked("risk"), /10 Sep.*16:00:00[\s\S]*AAPL[\s\S]*churn brakes/);
  } finally {
    await page.setViewportSize(size);
  }
  await back("Risk gates");
  await oldest("risk-events", 90, /3 Jan.*15:00:00[\s\S]*AAPL[\s\S]*US\$400\.00/);

  await screen(page, "Orders");
  const orders = page.getByRole("table", { name: "All orders" });
  const rows = orders.locator("tbody tr");
  assert.equal(await rows.count(), 40);
  assert.match(await rows.first().innerText(), /13900089/);
  await page.getByRole("button", { name: "Show older" }).click();
  await rows.nth(79).waitFor();
  assert.equal(await rows.count(), 80);
  assert.match(await rows.nth(40).innerText(), /13900049/);
  await stock("All orders").selectOption("MSFT");
  await page.getByRole("tab", { name: "Fills" }).click();
  await stock("Fills").selectOption("MSFT");
  await open("13900000");
  assert.deepEqual(await found.evaluateAll(items => items.map(item => item.getAttribute("data-command"))), ["orders:buy-0", "fills:buy-0"]);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  assert.match(await marked("orders", "Fills"), /AAPL/);
  await back("Fills");
  const fills = page.getByRole("table", { name: "Fills" }).locator("tbody tr");
  await page.getByTestId("fills").getByRole("button", { name: "Show older" }).click();
  await fills.nth(79).waitFor();
  const before = await fills.allInnerTexts();
  const late = fills.filter({ hasText: /27 Feb.*15:00:00[\s\S]*Buy[\s\S]*AAPL/ });
  assert.equal(await late.count(), 0);
  if (!packaged) await reads();
  recordLateFill();
  await late.waitFor();
  if (!packaged) assert.deepEqual(await reads(), [{ list: "fills", limit: 40,
    after: { executedAt: "2024-05-07T15:00:00.000Z", intentId: "buy-70", positionId: 3000000070 } }]);
  const after = await fills.allInnerTexts();
  assert.equal(after.length, 80);
  assert.deepEqual(after.slice(0, 40), before.slice(0, 40));
  const added = await late.innerText();
  assert.deepEqual(after.filter(row => row !== added), before.slice(0, 79));
  await oldest("fills", 180, /3 Jan.*15:00:00[\s\S]*Buy[\s\S]*AAPL/);
  await open("13900000");
  await page.keyboard.press("Enter");
  assert.match(await marked("orders", "All orders"), /13900000/);
  assert.equal(await stock("All orders").inputValue(), "");
  await back("All orders");
  assert.equal(await rows.count(), 80);
  await page.getByRole("button", { name: "Show older" }).click();
  await rows.nth(89).waitFor();
  // Opening the hit reads buy-0. Back reuses the 80 loaded orders, then Show older continues after buy-10.
  if (!packaged) assert.deepEqual((await reads()).filter(r => r.list === "orders"), [
    { list: "orders", limit: 40, from: "buy-0" },
    { list: "orders", limit: 40, after: { updatedAt: "2023-03-14T16:00:00.000Z", createdAt: "2023-03-14T15:00:00.000Z", id: "buy-10" } },
  ]);
  assert.equal(await rows.count(), 90);
  assert.equal(new Set(await rows.allInnerTexts()).size, 90);
  assert.match(await rows.last().innerText(), /13900000/);
  assert.equal(await page.getByRole("button", { name: "Show older" }).count(), 0);

  await screen(page, "Activity");
  await stock("Loop events").selectOption("MSFT");
  await open("auction");
  assert.equal(await found.count(), 1);
  await page.keyboard.press("Enter");
  assert.match(await marked("activity"), /Opening auction/);
  await back("Loop events");
  assert.doesNotMatch(await page.getByTestId("loop-events").innerText(), /Opening auction/);
  await oldest("loop-events", 90, /Opening auction/);

  await screen(page, "Signals");
  await oldest("jev-news", 90, /Apple announces January results date/);
  await oldest("jev-chart", 90, /3 Jan.*15:00:00[\s\S]*AAPL[\s\S]*0\.83/);
});

// Captain's review decision — "Separate indexing from trading; verify HALT before release".
test("HALT pressed in the window while an index batch is held is saved before the batch ends", { timeout: 120_000, skip: packaged && "needs a scratch copy of the index thread" }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-desktop-halt-index-"));
  const run = recordedRun(root);
  seedOlderHistory(run);
  for (const name of ["orders", "risk", "loop", "planner"]) fs.rmSync(path.join(run.data, `${name}.search.sqlite`));
  const held = path.join(root, "index-held"), release = path.join(root, "index-release"), expired = path.join(root, "index-hold-expired");
  const app = scratchApp(root).app;
  // The copy's index thread stops inside its first batch of risk gates, its transactions open, until released.
  const worker = path.join(app, "dist", "search-worker.mjs");
  fs.writeFileSync(worker, `
    import { StatementSync as HeldStatement } from "node:sqlite";
    import { existsSync as heldExists, writeFileSync as heldWrite } from "node:fs";
    const heldRun = HeldStatement.prototype.run;
    HeldStatement.prototype.run = function (...args) {
      if (/risk_events_fts\\(rowid/.test(this.sourceSQL) && !heldExists(${JSON.stringify(release)})) {
        heldWrite(${JSON.stringify(held)}, "");
        const pause = new Int32Array(new SharedArrayBuffer(4));
        const deadline = Date.now() + 90_000;
        while (!heldExists(${JSON.stringify(release)}) && Date.now() < deadline) Atomics.wait(pause, 0, 0, 50);
        if (!heldExists(${JSON.stringify(release)})) heldWrite(${JSON.stringify(expired)}, "");
      }
      return heldRun.apply(this, args);
    };
  ` + fs.readFileSync(worker, "utf8"));
  const { page, quit } = await launch(t, root, run.args, app);
  try {
    await until("an index batch to be held", Date.now() + 60_000, () => fs.existsSync(held));
    assert.equal(savedKillSwitch(run.data).on, false);
    await page.click("#halt");
    // Only HALT's own answer sets this notice; the banner would also come from a later poll.
    await page.locator("#notice").filter({ hasText: "HALT is on" }).waitFor({ timeout: 20_000 });
    assert.equal(savedKillSwitch(run.data).on, true);
    assert.equal(fs.existsSync(expired), false, "the index batch was still held");
  } finally {
    fs.writeFileSync(release, "");
  }
  await quit();
  const risk = openRiskStore(path.join(run.data, "risk.sqlite"));
  const journal = openJournal(path.join(run.data, "orders.sqlite"));
  try {
    const engine = createRiskEngine({ config: loadRiskConfig(), store: risk, haltFile: path.join(run.data, "HALT"), now: () => NOW });
    let sends = 0;
    const bought = await engine.placeBuy(journal, { open: async () => ({ orderId: ++sends }) }, AAPL_BUY, inputs());
    assert.match(JSON.stringify(bought.verdict), /Kill switch on/);
    assert.equal(sends, 0);
  } finally {
    journal.close();
    risk.close();
  }
});

test("desktop filters narrow Orders, Signals and Risk, and Plans keeps its filters while both markets are closed overnight", { timeout: 120_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-desktop-filters-"));
  const run = recordedRun(root);
  const fixtures = JSON.parse(fs.readFileSync(run.fixturesPath, "utf8"));
  fixtures.portfolio.positions = [];
  fixtures.plan.marketView = "Apple and Microsoft above Friday's highs";
  fixtures.plan.stocks.MSFT = { ...fixtures.plan.stocks.AAPL, symbol: "MSFT", rating: "Overweight", invalidation: "Below 405" };
  fixtures.plan.ratings.MSFT = "Overweight";
  fs.writeFileSync(run.fixturesPath, JSON.stringify(fixtures));
  const { page } = await launch(t, root, run.args);
  await page.waitForFunction(() => (document.querySelector("#last-tick")?.textContent ?? "--") !== "--");

  for (const [view, label, column] of [["Orders", "All orders", 2], ["Signals", "Chart checks", 2], ["Risk", "Risk gates", 3]] as const) {
    await screen(page, view);
    const stocks = page.getByRole("table", { name: label }).locator(`tbody td:nth-child(${column})`);
    assert.deepEqual((await stocks.allInnerTexts()).sort(), ["AAPL", "MSFT"], label);
    const filter = page.getByLabel(`${label} stock`, { exact: true });
    await filter.selectOption("MSFT");
    assert.deepEqual(await stocks.allInnerTexts(), ["MSFT"], label);
    await filter.selectOption("");
    assert.deepEqual((await stocks.allInnerTexts()).sort(), ["AAPL", "MSFT"], label);
  }

  await screen(page, "Plans");
  const sessions = ["UK session stocks", "US session stocks"];
  for (const label of sessions) {
    await page.getByLabel(`${label} stock`).selectOption("MSFT");
    await page.getByLabel(`${label} rating`).selectOption("Overweight");
  }
  // The recorded clock is fixed at engine startup. The palette restarts it with Plans still visible.
  const restartAt = async (now: string) => {
    fixtures.now = now;
    fixtures.plan.date = now.slice(0, 10);
    fixtures.plan.generatedAt = now;
    fs.writeFileSync(run.fixturesPath, JSON.stringify(fixtures));
    await page.keyboard.press("Control+K");
    await page.locator('[data-command="restart"] button').click();
    await idle(page);
  };
  await restartAt("2026-12-08T00:01:00.000Z");
  for (const market of ["uk", "us"]) {
    const plan = page.getByTestId(`plan-${market}`);
    await plan.getByText("No plan for today yet.").waitFor();
    assert.equal(await plan.getByRole("combobox").count(), 0);
    assert.equal(await plan.getByText("No rows match").isVisible(), false);
  }
  await screen(page, "Overview");
  const line = await page.getByTestId("status-line").innerText();
  assert.match(line, /Watching/);
  assert.match(line, /London closed · New York closed/);
  assert.match(line, /Next plan: UK, Tue 8 Dec 07:30/);

  await screen(page, "Plans");
  await restartAt("2026-12-08T14:10:00.000Z");
  for (const label of sessions) {
    const table = page.getByRole("table", { name: label });
    await table.waitFor();
    assert.equal(await page.getByLabel(`${label} stock`).inputValue(), "MSFT");
    assert.equal(await page.getByLabel(`${label} rating`).inputValue(), "Overweight");
    assert.deepEqual(await table.locator("tbody td:first-child").allInnerTexts(), ["MSFT"], label);
  }
});

test("Flatten shows the resting buy's stock and order number on its Cancel row", { timeout: 120_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-desktop-cancel-"));
  const run = recordedRun(root);
  const fixtures = JSON.parse(fs.readFileSync(run.fixturesPath, "utf8"));
  const buy = fixtures.openLookups[fixtures.firstOrderId];
  const { page } = await launch(t, root, run.args);
  await screen(page, "Orders");
  const journal = page.getByRole("table", { name: "All orders" });
  await journal.getByText(String(buy.orderId), { exact: true }).waitFor();

  // Restart reconciles the buy immediately, so Flatten knows it is still resting.
  buy.status = { id: 12, name: "PendingTriggeredRate", errorCode: 0 };
  buy.positionExecutions = [];
  fixtures.portfolio.heldOrders = [{ orderId: buy.orderId, cents: 1000 }];
  fixtures.portfolio.cashCents -= 1000;
  fs.writeFileSync(run.fixturesPath, JSON.stringify(fixtures));
  await screen(page, "Models");
  await page.click("#engine-restart");
  await idle(page);
  await screen(page, "Orders");
  await journal.getByText("Waiting", { exact: true }).waitFor();
  await page.click("#flatten");
  await page.click("#flatten-confirm");
  await page.locator("#flatten-dialog").waitFor({ state: "detached" });
  await idle(page);

  for (const name of ["All orders", "Not settled"]) {
    await page.getByRole("tab", { name }).click();
    const cancel = page.getByRole("table", { name }).getByRole("row").filter({ hasText: "Cancel order" });
    await cancel.waitFor();
    const cells = cancel.getByRole("cell");
    assert.equal(await cells.nth(1).innerText(), "AAPL");
    assert.equal(await cells.nth(3).innerText(), String(buy.orderId));
  }
});

// A failed recorded plan leaves an error in Activity even after the check itself succeeds.
test("the Overview error opens the recorded failure in Activity", { timeout: 120_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-desktop-error-"));
  const run = recordedRun(root);
  const fixtures = JSON.parse(fs.readFileSync(run.fixturesPath, "utf8"));
  delete fixtures.plan;
  fs.writeFileSync(run.fixturesPath, JSON.stringify(fixtures));
  const { page } = await launch(t, root, run.args);
  const error = page.getByTestId("status-line").getByRole("button");
  assert.match(await error.innerText(), /14:45:00.*Planner failed/);
  await screen(page, "Activity");
  const activity = page.locator("#screen-activity");
  assert.match(await activity.innerText(), /The recorded answers hold no plan/);
  assert.ok(await activity.locator('td [title="error"][data-variant="destructive"]').count() > 0);
  const kind = activity.getByLabel("Loop events kind");
  await kind.selectOption("planner");
  assert.doesNotMatch(await activity.innerText(), /The recorded answers hold no plan/);
  await screen(page, "Overview");
  await error.click();
  assert.equal(await kind.inputValue(), "planner");
  assert.match(await activity.getByRole("alert").innerText(), /Planner failed[\s\S]*The recorded answers hold no plan/);
  assert.equal(await activity.locator('td [title="error"]').count(), 0);
});

// VISION.md requires review of the exact live session plan before the exchange opens.
test("the Real Plans screen reviews and approves the exact draft before the opening bell", { timeout: 120_000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-live-plan-review-"));
  const { page } = await launch(t, root, recordedPlanReview(root, "2026-12-07T14:20:00.000Z"));
  await screen(page, "Plans");
  const plan = page.getByTestId("plan-us");
  await plan.getByRole("cell", { name: "AAPL", exact: true }).waitFor();
  await plan.getByText("Codex CLI", { exact: true }).waitFor();
  await plan.getByRole("cell", { name: "Buy", exact: true }).waitFor();
  await plan.getByRole("cell", { name: "Above the previous day’s high", exact: true }).waitFor();
  const button = plan.getByRole("button", { name: "Approve US session plan" });
  await button.waitFor();
  assert.match(await plan.getByRole("status").innerText(), /09:30 New York/);
  await shot(page, "live-plan-before-approval");
  await button.click();
  await plan.getByText("Approved for this session. Order checks still apply.", { exact: true }).waitFor();
  assert.equal(await button.count(), 0);
  await shot(page, "live-plan-approved");
});

// Intent: the captain's ask that the decision schedule is twice a day by default and the user's to change,
// with the Demo keeping its own cadence. A Real window reads and saves the schedule file it is given,
// named here as the app would never name it itself, and leaves the Demo's file alone.
test("a Real window reads and saves the schedule file it is given and leaves the Demo's file alone", { timeout: 120_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-desktop-real-schedule-"));
  const run = recordedRun(root);
  fs.copyFileSync(path.join(repo, "config", "risk-real.json"), path.join(run.config, "risk-real.json"));
  const given = path.join(run.config, "schedule-real-given.json");
  fs.copyFileSync(path.join(repo, "config", "schedule-real.json"), given);
  const demoFile = path.join(run.config, "schedule.json");
  const demoBefore = fs.readFileSync(demoFile, "utf8");
  // Run from a scratch copy: an app that ignored the given file would fall back to this one, which the
  // copy's home does not have, never to the repository's own.
  const { app, home } = scratchApp(root);
  const fallback = path.join(home, "config", "schedule-real.json");
  const { page } = await launch(t, root, [
    "--env", "real",
    "--data", path.join(root, "data-real"),
    "--risk-config", path.join(run.config, "risk-real.json"),
    "--planner-config", path.join(run.config, "planner.json"),
    "--llm-config", path.join(run.config, "llm.json"),
    "--schedule-config", given,
    "--fixtures", run.fixturesPath,
  ], app);
  await screen(page, "Schedule");
  await page.locator("[data-testid=schedule-reading]").waitFor();
  assert.match(await page.locator("[data-testid=schedule-running]").innerText(), /^At 11:00 and 15:00, Monday to Friday/);
  assert.equal(await page.locator("#schedule-preset").inputValue(), "twice-daily");
  await page.fill("#schedule-cron", "30 14 * * 1-5");
  await page.waitForFunction(() => document.querySelector("[data-testid=schedule-error]") === null && (document.querySelector("[data-testid=schedule-reading]")?.textContent ?? "").startsWith("At 14:30, Monday to Friday"));
  await page.click("#schedule-save");
  await idle(page);
  assert.equal(await page.locator("#notice").innerText(), "Saved schedule-real-given.json. Restart the engine to use it.");
  assert.deepEqual(JSON.parse(fs.readFileSync(given, "utf8")), { mode: "cron", cron: "30 14 * * 1-5", timeZone: "market" });
  assert.equal(fs.readFileSync(demoFile, "utf8"), demoBefore);
  assert.equal(fs.existsSync(fallback), false);
  await page.click("#schedule-restart");
  await idle(page);
  await page.waitForFunction(() => (document.querySelector("[data-testid=schedule-running]")?.textContent ?? "").startsWith("At 14:30, Monday to Friday"), undefined, { timeout: 30_000 });
});

// Intent: the captain's choice for an installed app that kept the planner.json an earlier version shipped,
// whose US plan at 14:00 London starts after New York opens in the weeks the US and UK clocks change on
// different dates: offer once to start it at 09:00 New York time, change nothing until the person answers,
// and keep the answer.
test("a kept planner.json with the old 14:00 London US time is offered 09:00 New York time once", { timeout: 300_000 }, async (t) => {
  const shipped = JSON.parse(fs.readFileSync(path.join(repo, "config", "planner.json"), "utf8"));
  const oldCopy = `${JSON.stringify({ ...shipped, schedule: { ukTime: "07:30", usTime: "14:00", timeZone: "Europe/London", windowMinutes: 30 } }, null, 2)}\n`;
  const ticked = (page: Page) => page.waitForFunction(() => (document.querySelector("#last-tick")?.textContent ?? "--") !== "--", undefined, { timeout: 60_000 });

  // Start it at 09:00 New York time: saved at once, used by the engine after a restart. The reminder to
  // restart stays while the engine still reads 14:00 London, a restart that failed included, and ends once
  // an engine restarted from any control reads 09:00 New York.
  const updated = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-desktop-planner-time-"));
  const updatedRun = recordedRun(updated);
  fs.writeFileSync(path.join(updatedRun.config, "planner.json"), oldCopy);
  const { page } = await launch(t, updated, updatedRun.args);
  await page.locator("#planner-time").waitFor();
  await ticked(page);
  assert.match(await page.locator("#planner-time").innerText(), /^The US plan starts at 14:00 London time\n/);
  assert.deepEqual((await state(page)).plans.times, { uk: "07:30 London", us: "14:00 London" });
  await shot(page, "planner-time-offer");
  await page.click("#planner-time-update");
  await page.locator("#planner-time-restart").waitFor();
  assert.equal(await page.locator("#notice").innerText(), "Saved planner.json. Restart the engine to use it.");
  assert.match(await page.locator("#planner-time").innerText(), /^The US plan starts at 09:00 New York time once the engine restarts\n/);
  assert.deepEqual((await state(page)).plans.times, { uk: "07:30 London", us: "14:00 London" });
  await shot(page, "planner-time-saved");
  // A risk.json the engine refuses makes the reminder's own restart fail.
  const riskPath = path.join(updatedRun.config, "risk.json");
  const risk = fs.readFileSync(riskPath, "utf8");
  fs.writeFileSync(riskPath, "{");
  await page.click("#planner-time-restart");
  await page.locator("#error").waitFor();
  await page.locator("#engine-error").waitFor();
  assert.equal(await page.locator("#planner-time-restart").isVisible(), true);
  fs.writeFileSync(riskPath, risk);
  await screen(page, "Models");
  await page.click("#engine-restart");
  await idle(page);
  await page.waitForFunction(() => document.querySelector("#planner-time") === null);
  assert.deepEqual((await state(page)).plans.times, { uk: "07:30 London", us: "09:00 New York" });

  // Keep 14:00 London: nothing changes, and the app does not ask again when it next opens. Before it, an
  // update refused while planner.json still holds the old time, here for a setting the engine does not know,
  // leaves the offer up to answer again.
  const kept = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-desktop-planner-time-"));
  const keptRun = recordedRun(kept);
  const keptPlanner = path.join(keptRun.config, "planner.json");
  fs.writeFileSync(keptPlanner, oldCopy);
  const first = await launch(t, kept, keptRun.args);
  await first.page.locator("#planner-time").waitFor();
  const unknownSetting = oldCopy.replace(/\n}\n$/, ',\n  "extra": 1\n}\n');
  fs.writeFileSync(keptPlanner, unknownSetting);
  await first.page.click("#planner-time-update");
  await first.page.locator("#error").waitFor();
  await idle(first.page);
  assert.match(await first.page.locator("#error").innerText(), /Unknown planner setting extra/);
  assert.equal(await first.page.locator("#planner-time-keep").isVisible(), true);
  assert.equal(fs.readFileSync(keptPlanner, "utf8"), unknownSetting);
  fs.writeFileSync(keptPlanner, oldCopy);
  await first.page.click("#planner-time-keep");
  await first.page.waitForFunction(() => document.querySelector("#planner-time") === null);
  assert.equal(await first.page.locator("#notice").innerText(), "The US plan keeps 14:00 London time. This is not asked again.");
  await first.quit();
  const again = await launch(t, kept, keptRun.args);
  await ticked(again.page);
  assert.deepEqual(await again.page.evaluate(() => (window as any).traderRequest("trader.planner.time")), { offered: false });
  assert.equal(await again.page.locator("#planner-time").count(), 0);
  assert.deepEqual((await state(again.page)).plans.times, { uk: "07:30 London", us: "14:00 London" });

  // A schedule edited by hand while the offer is up is the person's own: Update is refused, the file keeps the
  // edit and the offer is withdrawn rather than refused again on every press.
  const edited = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-desktop-planner-time-"));
  const editedRun = recordedRun(edited);
  const editedPlanner = path.join(editedRun.config, "planner.json");
  fs.writeFileSync(editedPlanner, oldCopy);
  const editing = await launch(t, edited, editedRun.args);
  await editing.page.locator("#planner-time").waitFor();
  const handEdit = oldCopy.replace('"usTime": "14:00"', '"usTime": "14:30"');
  fs.writeFileSync(editedPlanner, handEdit);
  await editing.page.click("#planner-time-update");
  await editing.page.locator("#error").waitFor();
  await editing.page.waitForFunction(() => document.querySelector("#planner-time") === null);
  assert.match(await editing.page.locator("#error").innerText(), /no longer holds the old 14:00 London US time/);
  assert.equal(fs.readFileSync(editedPlanner, "utf8"), handEdit);
});

// Intent: an Update the person chose is saved to planner.json and still needs a restart, so the app keeps
// asking for that restart even when the answer cannot be kept beside planner.json. A link someone left at the
// answer's place, here into a missing folder, makes that one write fail; Windows needs Developer Mode to make
// such a link.
test("a saved update whose answer cannot be kept still asks for the restart that applies it", { timeout: 120_000, skip: process.platform === "win32" && "a file link needs Developer Mode on Windows" }, async (t) => {
  const shipped = JSON.parse(fs.readFileSync(path.join(repo, "config", "planner.json"), "utf8"));
  const oldCopy = `${JSON.stringify({ ...shipped, schedule: { ukTime: "07:30", usTime: "14:00", timeZone: "Europe/London", windowMinutes: 30 } }, null, 2)}\n`;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-desktop-planner-time-"));
  const run = recordedRun(root);
  const planner = path.join(run.config, "planner.json");
  fs.writeFileSync(planner, oldCopy);
  fs.symlinkSync(path.join(run.config, "missing", "answer.json"), path.join(run.config, "planner.json.time-update.json"));
  const { page } = await launch(t, root, run.args);
  await page.locator("#planner-time").waitFor();
  await page.click("#planner-time-update");
  await page.locator("#planner-time-restart").waitFor();
  assert.equal(await page.locator("#notice").innerText(), "Saved planner.json. Restart the engine to use it.");
  assert.match(await page.locator("#error").innerText(), /^The answer could not be kept beside planner\.json: EEXIST/);
  assert.deepEqual(JSON.parse(fs.readFileSync(planner, "utf8")), shipped);
  await page.click("#planner-time-restart");
  await idle(page);
  await page.waitForFunction(() => document.querySelector("#planner-time") === null);
  assert.deepEqual((await state(page)).plans.times, { uk: "07:30 London", us: "09:00 New York" });
});

// Intent: the approved plan's isolation of the window: only its own panel files load, nothing outside
// loads or opens, and only the panel's own top frame reaches the engine.
test("the window loads only its own panel and only the panel reaches the engine", { timeout: 120_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-desktop-"));
  const run = recordedRun(root);
  let hits = 0;
  const server = http.createServer((_request, response) => { hits++; response.end("outside"); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const elsewhere = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/`;
  const { page } = await launch(t, root, run.args);

  await assert.rejects(page.evaluate(() => (window as any).traderRequest("trader.nothing")), /Unknown agent-trader request: trader\.nothing/);
  assert.equal(await page.evaluate((url) => window.open(url) === null, elsewhere), true);

  // The panel's content security policy refuses an outside fetch; with the policy bypassed, only the
  // window's request filter can refuse it, which Chromium reports as blocked by client.
  await assert.rejects(page.evaluate((url) => fetch(url), elsewhere));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Page.setBypassCSP", { enabled: true });
  await page.reload();
  const refused = page.waitForEvent("requestfailed", { predicate: (request) => request.url() === elsewhere, timeout: 5000 });
  await assert.rejects(page.evaluate((url) => fetch(url), elsewhere));
  assert.match((await refused).failure()?.errorText ?? "", /ERR_BLOCKED_BY_CLIENT/);
  await page.evaluate((url) => { location.href = url; }, elsewhere);
  await assert.rejects(page.waitForURL(elsewhere, { timeout: 500 }));
  assert.match(page.url(), /panel\.html$/);
  assert.equal(hits, 0);

  // A frame inside the panel gets no request bridge, so it cannot reach the engine.
  await page.evaluate(() => new Promise((resolve) => {
    const frame = document.createElement("iframe");
    frame.srcdoc = "<p>inner</p>";
    frame.onload = resolve;
    document.body.append(frame);
  }));
  const inner = page.frames().find((frame) => frame !== page.mainFrame());
  assert.ok(inner, "the inner frame loaded");
  assert.equal(await inner.evaluate(() => typeof (window as any).traderRequest), "undefined");
  assert.equal(await page.evaluate(() => typeof (window as any).traderRequest), "function");
});

// An empty or bare --max-order-cents is refused, as npm start refuses it, rather than lifting the order cap.
test("an empty or bare order cap stops the engine from starting", { timeout: 120_000 }, async (t) => {
  for (const cap of [["--max-order-cents="], ["--max-order-cents"]]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-desktop-"));
    const run = recordedRun(root);
    const args = run.args.filter((arg, i, all) => arg !== "--max-order-cents" && all[i - 1] !== "--max-order-cents");
    const { page } = await launch(t, root, [...args, ...cap]);
    await page.locator("#engine-error").waitFor();
    assert.match(await page.locator("#engine-error").innerText(), /--max-order-cents must be a positive integer/, cap[0]);
    assert.equal(await page.locator("#halt").isEnabled(), true);
  }
});

// The approved plan's engine watchdog starts the app's engine again only after its heartbeat is missing
// for two minutes; until then a crashed engine stays down, the panel's polling starts nothing, and the
// error banner's Restart engine, a person's start, starts it at once.
test("a crashed engine is started again by Restart engine, not by the panel's polling", { timeout: 120_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-desktop-"));
  const run = recordedRun(root);
  const { page } = await launch(t, root, run.args);
  const first = (await state(page)).engine.pid;
  await page.locator("#engine-footer").getByText(`pid ${first}`).waitFor();
  process.kill(first, "SIGKILL");
  // A request in flight at the kill, such as the panel's start, puts its own failure in the banner until the
  // next poll.
  const stopped = page.locator("#engine-error", { hasText: /The agent-trader engine is stopped\. Restart engine starts it\./ });
  await stopped.waitFor();
  // The killed engine's last values stay on screen under the banner, but the Engine card and the sidebar's
  // engine row say it is not answering instead of showing it Running with its process number.
  const card = await page.getByTestId("engine").innerText();
  assert.match(card, /Status\s+Not answering/);
  assert.doesNotMatch(card, /\bRunning\b/);
  const footer = await page.locator("#engine-footer").innerText();
  assert.match(footer, /Not answering/);
  assert.doesNotMatch(footer, /\bpid\b/);
  // Three polls later the engine is still down: the lock's process number is still the killed engine's,
  // which a new engine would have replaced.
  await new Promise((resolve) => setTimeout(resolve, 6_500));
  assert.equal(Number(fs.readFileSync(path.join(run.data, "engine.lock.pid"), "utf8")), first);
  assert.equal(alive(first), false);
  assert.equal(await page.locator("#engine-error").isVisible(), true);

  await page.locator("#engine-error").getByRole("button", { name: "Restart engine" }).click();
  await page.locator("#engine-error").waitFor({ state: "detached" });
  const second = (await state(page)).engine.pid;
  assert.notEqual(second, first);
  assert.match(await page.getByTestId("engine").innerText(), /Status\s+Running/);
  assert.match(await page.locator("#engine-footer").innerText(), new RegExp(`pid ${second}\\b`));
  const log = fs.readFileSync(path.join(run.data, "watchdog.log"), "utf8");
  assert.equal(log.match(/Watching the engine a person started on 2026-12-07/g)?.length, 2, log);
});

test("Overview does not show an empty portfolio when the first valuation fails", { timeout: 120_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-desktop-"));
  const run = recordedRun(root);
  const fixtures = JSON.parse(fs.readFileSync(run.fixturesPath, "utf8"));
  fixtures.portfolio.positions[0].units = null;
  fs.writeFileSync(run.fixturesPath, JSON.stringify(fixtures));
  const { page } = await launch(t, root, run.args);
  await page.getByTestId("status-line").getByText(/missing units/).waitFor();
  assert.match(await page.locator("[data-testid=positions-count] .metric").innerText(), /^-- \/ \d+$/);
  assert.doesNotMatch(await page.getByTestId("positions").innerText(), /No open positions/);
});

// A restart waits for the tick in flight before the old engine closes; HALT pressed in that wait is not
// lost, and the restarted engine starts halted (the approved plan's one-click HALT).
test("HALT pressed while a restart waits for a tick leaves the restarted engine halted", { timeout: 120_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-desktop-"));
  const run = recordedRun(root);
  const fixtures = JSON.parse(fs.readFileSync(run.fixturesPath, "utf8"));
  fs.writeFileSync(run.fixturesPath, JSON.stringify({ ...fixtures, portfolioDelayMs: 1500 }));
  const { page } = await launch(t, root, run.args);
  assert.equal((await state(page)).killSwitch.on, false);

  // The three requests reach the engine in this order: the tick is running when the restart begins
  // closing the old engine, and HALT arrives while that close waits for the tick.
  const answers = await page.evaluate(async () => {
    const request = (window as any).traderRequest;
    const sent = [request("trader.tick"), request("trader.restart"), request("trader.halt")];
    const settled = await Promise.allSettled(sent);
    return settled.map((answer) => answer.status === "fulfilled" ? { on: answer.value.killSwitch.on } : { error: String(answer.reason) });
  });
  assert.deepEqual(answers[2], { on: true }, `HALT's answer: ${JSON.stringify(answers)}`);
  const after = await state(page);
  assert.equal(after.killSwitch.on, true);
  assert.ok(after.killSwitch.reasons.some((reason: string) => reason.includes("desktop")), `${after.killSwitch.reasons}`);
});

// The approved plan says closing the window stops the engine, even while the window's start request
// is waiting for the first positions to arrive. The window must not call a starting engine stopped.
test("closing the window before the first valuation stops the engine and releases its lock", { timeout: 360_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-desktop-"));
  const run = recordedRun(root);
  const fixtures = JSON.parse(fs.readFileSync(run.fixturesPath, "utf8"));
  fs.writeFileSync(run.fixturesPath, JSON.stringify({ ...fixtures, portfolioDelayMs: 3000 }));
  const app = await launch(t, root, run.args);
  const count = app.page.getByTestId("positions-count");
  await count.waitFor();
  assert.equal(await app.page.locator('[data-slot="trader-brand"] [data-slot="badge"]').innerText(), "Trading");
  assert.match(await count.locator(".metric").innerText(), /^-- \/ \d+$/);
  let starting: any;
  await until("the loop to start before the first valuation", Date.now() + 30_000, async () => {
    starting = await state(app.page);
    return starting.status.running === true && starting.account.cashCents === null;
  });
  assert.equal(starting.status.running, true);
  assert.equal(starting.account.cashCents, null);
  const engine = starting.engine.pid as number;
  await app.quit();
  await until("the engine to stop", Date.now() + 10_000, () => !alive(engine));
  assert.equal(fs.existsSync(path.join(run.data, "engine.lock.pid")), false);
  const lock = acquireEngineLock(run.data);
  lock.release();
});

// Closing the window lets the engine's work in flight finish and lets data\engine.lock go, also when the
// window closes during a restart: the engine the restart starts is stopped, not cut off.
test("closing the window during a restart stops the restarted engine before the app exits", { timeout: 360_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-desktop-"));
  const run = recordedRun(root);
  const fixtures = JSON.parse(fs.readFileSync(run.fixturesPath, "utf8"));
  fs.writeFileSync(run.fixturesPath, JSON.stringify({ ...fixtures, portfolioDelayMs: 1500 }));
  const app = await launch(t, root, run.args);
  const engine = (await state(app.page)).engine.pid as number;

  // The restart waits for the tick in flight. Dispatch both IPCs before closing the window, without
  // waiting for replies that may be lost when the window closes.
  await app.page.evaluate(() => {
    const request = (window as any).traderRequest;
    void request("trader.tick").catch(() => undefined);
    void request("trader.restart").catch(() => undefined);
  });
  await app.quit();
  await until("the engine to stop", Date.now() + 10_000, () => !alive(engine));
  assert.equal(fs.existsSync(path.join(run.data, "engine.lock.pid")), false, "the restarted engine let engine.lock go");
  const lock = acquireEngineLock(run.data);
  lock.release();
});

async function armRecordedLive(page: Page) {
  const card = page.getByRole("region", { name: "IBKR Live", exact: true });
  await card.getByRole("button", { name: "Arm recorded Live" }).click();
  const confirm = page.getByRole("dialog");
  await confirm.getByRole("textbox").fill("ARM RECORDED LIVE");
  await confirm.getByRole("button", { name: "Arm and start" }).click();
  await card.getByText("Recorded session confirmed", { exact: true }).waitFor();
  return card;
}

// The Real allocation limit must reject the whole draft before it can be approved.
test("IBKR Live shows a held session planner and an invalid draft error", { timeout: 120_000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-ibkr-plan-notice-"));
  const recording = await recordedIbkrPlan(root, t, 25.01);
  const plans = (page: Page) => page.getByRole("region", { name: "IBKR Live · Session plans" });
  const held = await launch(t, root, recording.args);
  await held.page.getByRole("region", { name: "IBKR Live", exact: true }).getByRole("button", { name: "Start held" }).click();
  await plans(held.page).getByText("Session planner paused · Real order writes are not armed", { exact: true }).waitFor();
  await shot(held.page, "ibkr-plan-held");
  await held.quit();

  const armed = await launch(t, root, recording.args);
  await armRecordedLive(armed.page);
  await plans(armed.page).getByText("Last engine error: Live session plan unavailable", { exact: true }).waitFor();
  await plans(armed.page).getByText(/Plan positionSharePct for F must be from 0 to 25$/).waitFor();
  assert.equal(await plans(armed.page).getByRole("button", { name: "Approve US session plan" }).count(), 0);
  await shot(armed.page, "ibkr-plan-error");
});

// VISION.md and the IBKR cost limits: a 25% draft must retain its approved ID and fit the US$50 order cap.
test("IBKR Live approves the reviewed desktop draft before opening and journals that same plan on the buy", { timeout: 180_000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-ibkr-plan-"));
  const recording = await recordedIbkrPlan(root, t, 25);
  const before = await launch(t, root, recording.args);
  await armRecordedLive(before.page);
  const plan = before.page.getByTestId("plan-us");
  await plan.getByRole("cell", { name: "F", exact: true }).waitFor();
  await plan.getByRole("cell", { name: "Buy", exact: true }).waitFor();
  await plan.getByRole("cell", { name: "25%", exact: true }).waitFor();
  await plan.getByText("Above the previous day’s high", { exact: true }).waitFor();
  await plan.getByText(/Approval closes at 09:30 New York/).waitFor();
  const id = await before.page.evaluate(async () => {
    const state = await window.traderRequest("ibkr.state") as { live: IbkrCard };
    return state.live.engine?.plans?.liveReview?.us?.id;
  });
  assert.match(id ?? "", /^[a-f0-9]{64}$/);
  const refuse = async (page: Page, mode: "paper" | "live", wrongId: string) => page.evaluate(async input => {
    try { await window.traderRequest("ibkr.action", input); return "accepted"; }
    catch (error) { return (error as Error).message; }
  }, { mode, command: "plan-approval", market: "us", id: wrongId });
  assert.match(await refuse(before.page, "live", "f".repeat(64)), /plan changed|approval window/);
  assert.match(await refuse(before.page, "paper", id!), /Paper does not take/);
  await shot(before.page, "ibkr-plan-pending");
  await plan.getByRole("button", { name: "Approve US session plan" }).click();
  await plan.getByText("Approved for this session. Order checks still apply.", { exact: true }).waitFor();
  await shot(before.page, "ibkr-plan-approved");
  await before.quit();

  // Move the replay clock to the scheduled intraday decision, keeping the same approval store.
  recording.openMarket();
  const after = await launch(t, root, recording.args);
  const card = await armRecordedLive(after.page);
  assert.match(await refuse(after.page, "live", id!), /approval window/);
  const approvals = after.page.getByRole("region", { name: "IBKR Live · First-ten approvals" });
  const buy = approvals.getByRole("row").filter({ has: after.page.getByRole("cell", { name: "F", exact: true }) });
  await buy.getByText(`via plan:${id}`, { exact: false }).waitFor({ timeout: 50_000 });
  await buy.getByRole("cell", { name: "4 / 12", exact: true }).waitFor();
  await buy.scrollIntoViewIfNeeded();
  await shot(after.page, "ibkr-plan-size");
  await buy.getByRole("button", { name: "Approve", exact: true }).click();
  await card.getByRole("button", { name: "Orders", exact: true }).click();
  const orders = after.page.getByRole("region", { name: "IBKR Live · Orders" });
  const accepted = orders.getByRole("row").filter({ has: after.page.getByRole("cell", { name: "F", exact: true }) })
    .filter({ has: after.page.getByRole("cell", { name: "Accepted", exact: true }) });
  await accepted.scrollIntoViewIfNeeded({ timeout: 50_000 });
  await shot(after.page, "ibkr-plan-order");
  await after.quit();
  const journal = openJournal(recording.journal, undefined, { owner: "ibkr-real-recorded" });
  try {
    const entry = journal.recent(5).find(row => row.kind === "open");
    assert.equal(entry?.state, "accepted");
    assert.equal(journal.attributionOf(entry!.id)?.planId, id);
    const { units, limitRate } = entry!.payload as { units: number; limitRate: number };
    assert.deepEqual({ units, limitRate }, { units: 4, limitRate: 12 });
    t.diagnostic(JSON.stringify({ recordedOrder: entry?.orderId, symbol: "F", units, limitRate, shownDraft: id, journalDraft: journal.attributionOf(entry!.id)?.planId }));
  } finally { journal.close(); }
});

// AGT-257: launch both IBKR engines, surface a Gateway lapse, and use only the selected engine’s journal and controls.
test("the IBKR window keeps recorded engines, journals, controls and first-ten approvals separate", { timeout: 360_000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-desktop-ibkr-"));
  const { args, data, positionId, awaitingId } = await recordedIbkr(root, t);
  const actionError = (page: Page, input: Record<string, unknown>) => page.evaluate(async payload => {
    try { await window.traderRequest("ibkr.action", payload); return "accepted"; }
    catch (error) { return (error as Error).message; }
  }, input);
  const held = await launch(t, root, args);
  const liveCard = held.page.getByRole("region", { name: "IBKR Live" });
  const paperCard = held.page.getByRole("region", { name: "IBKR Paper" });
  await liveCard.getByText("Stopped", { exact: true }).waitFor();
  await paperCard.getByText("Stopped", { exact: true }).waitFor();
  await shot(held.page, "ibkr-engines");
  await paperCard.getByRole("button", { name: "Start Paper" }).click();
  await paperCard.getByText("Sign in to IB Gateway", { exact: true }).waitFor();
  await liveCard.getByRole("button", { name: "Start held" }).click();
  await liveCard.getByText("Recorded session confirmed", { exact: true }).waitFor();
  await liveCard.getByText("Orders held", { exact: true }).waitFor();
  await shot(held.page, "ibkr-sign-in");

  await liveCard.getByRole("button", { name: "Orders", exact: true }).click();
  let history = held.page.getByRole("region", { name: "IBKR Live · Orders" });
  await history.getByRole("row").filter({ has: held.page.getByRole("cell", { name: "F", exact: true }) }).waitFor();
  await shot(held.page, "ibkr-orders");
  await liveCard.getByRole("button", { name: "Fills", exact: true }).click();
  history = held.page.getByRole("region", { name: "IBKR Live · Fills" });
  const bought = history.getByRole("row").filter({ has: held.page.getByRole("cell", { name: "F", exact: true }) });
  await bought.waitFor();
  assert.deepEqual((await bought.getByRole("cell").allTextContents()).slice(0, 5), ["F", "Buy", "1", "12", String(positionId)]);
  await shot(held.page, "ibkr-fills");
  await liveCard.getByRole("button", { name: "Not settled", exact: true }).click();
  history = held.page.getByRole("region", { name: "IBKR Live · Not settled" });
  await history.getByRole("cell", { name: String(awaitingId), exact: true }).waitFor();
  await shot(held.page, "ibkr-not-settled");
  for (const [screen, empty] of [["Orders", "No orders recorded."], ["Fills", "No fills recorded."], ["Not settled", "No unsettled orders."]]) {
    await paperCard.getByRole("button", { name: screen, exact: true }).click();
    await held.page.getByRole("region", { name: `IBKR Paper · ${screen}` }).getByText(empty).waitFor();
  }

  await paperCard.getByRole("button", { name: "HALT", exact: true }).click();
  await paperCard.getByText("HALT on", { exact: true }).waitFor();
  assert.equal(await paperCard.getByRole("button", { name: "Flatten", exact: true }).isDisabled(), true);
  assert.equal(await liveCard.getByText("HALT on", { exact: true }).count(), 0);
  assert.match(await actionError(held.page, { mode: "paper", command: "flatten" }), /HALT freezes every order/);
  assert.match(await actionError(held.page, { mode: "paper", command: "resume", confirm: "resume" }), /Type RESUME/);
  await paperCard.getByRole("button", { name: "Resume", exact: true }).click();
  let dialog = held.page.getByRole("dialog");
  await dialog.getByRole("textbox").fill("resume");
  assert.equal(await dialog.getByRole("button", { name: "Resume" }).isDisabled(), true);
  await dialog.getByRole("textbox").fill("RESUME");
  await dialog.getByRole("button", { name: "Resume" }).click();
  await paperCard.getByText("HALT on", { exact: true }).waitFor({ state: "hidden" });
  const globalHalt = path.join(data, "HALT");
  fs.writeFileSync(globalHalt, "Watchdog HALT\n");
  await paperCard.getByText("HALT on", { exact: true }).waitFor();
  await liveCard.getByText("HALT on", { exact: true }).waitFor();
  assert.match(await actionError(held.page, { mode: "live", command: "resume", confirm: "RESUME" }), /HALT file is still in force/);
  fs.rmSync(globalHalt);
  await held.quit();

  const owed = path.join(data, "desktop-live-halt-owed");
  const sharedOwed = path.join(data, "desktop-halt-owed");
  fs.writeFileSync(owed, "A Live HALT whose engine did not answer\n");
  fs.writeFileSync(sharedOwed, "A shared HALT whose engine did not answer\n");

  const armed = await launch(t, root, args);
  const { page } = armed;
  const card = page.getByRole("region", { name: "IBKR Live" });
  await card.getByRole("button", { name: "Arm recorded Live" }).click();
  assert.equal(fs.existsSync(owed), true, "the desktop worker being ready does not acknowledge an engine’s HALT");
  assert.equal(fs.existsSync(sharedOwed), true, "the desktop worker being ready does not clear the shared marker either");
  fs.rmSync(sharedOwed);
  dialog = page.getByRole("dialog");
  assert.equal(await dialog.getByRole("button", { name: "Arm and start" }).isDisabled(), true);
  await dialog.getByRole("textbox").fill("ARM RECORDED LIVE");
  await dialog.getByRole("button", { name: "Arm and start" }).click();
  await card.getByText("Recorded session confirmed", { exact: true }).waitFor();
  await card.getByText("HALT on", { exact: true }).waitFor();
  assert.equal(fs.existsSync(owed), false, "the Live engine has kept the outstanding HALT in its own risk store");
  await card.getByRole("button", { name: "Resume", exact: true }).click();
  dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox").fill("RESUME");
  await dialog.getByRole("button", { name: "Resume", exact: true }).click();
  await card.getByRole("button", { name: "Flatten", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Flatten", exact: true }).click();
  await card.getByText("Flatten on", { exact: true }).waitFor();
  const approvals = page.getByRole("region", { name: "IBKR Live · First-ten approvals" });
  const close = approvals.getByRole("row").filter({ hasText: `Close position ${positionId}` });
  await close.getByRole("button", { name: "Decline" }).waitFor();
  const secondClose = approvals.getByRole("row").filter({ has: page.getByRole("cell", { name: "T", exact: true }) });
  await secondClose.getByRole("button", { name: "Approve", exact: true }).waitFor();
  assert.equal(await close.getByRole("cell", { name: "USD 12.00", exact: true }).count(), 1);
  await shot(page, "ibkr-approval");
  const { first, second } = await page.evaluate(async () => {
    const state = await window.traderRequest("ibkr.state") as { live: IbkrCard };
    const approvals = state.live.engine?.real?.approvals;
    return { first: approvals?.find(item => item.kind === "close" && item.symbol === "F"),
      second: approvals?.find(item => item.kind === "close" && item.symbol === "T") };
  });
  assert.ok(first?.token);
  assert.ok(second?.token);
  const reply = (mode: string, id: number) => actionError(page, { mode, command: "approval", id, token: first.token, approve: true });
  assert.match(await reply("paper", first.id), /Paper does not take/);
  assert.notEqual(await reply("live", second.id), "accepted", "the Ford token cannot approve the AT&T close");
  await close.getByRole("button", { name: "Decline" }).click();
  await approvals.getByRole("list", { name: "Recent approval answers" }).getByText("F · close · declined").waitFor();
  assert.notEqual(await reply("live", first.id), "accepted", "a used approval token cannot authorize the close");
  await secondClose.getByRole("button", { name: "Approve", exact: true }).click();
  const answers = approvals.getByRole("list", { name: "Recent approval answers" });
  await answers.getByText(/^T · close · (approved|used)$/).waitFor();
  await armed.quit();
});

// The Saxo desktop approval plan calls for a full offline trip through engine cards, journals,
// simulated OAuth, both disclaimer surfaces and explicit first-ten order decisions.
test("the Saxo window keeps recorded engines, warnings and operator decisions separate", { timeout: 240_000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-desktop-saxo-"));
  const replay = await recordedSaxo(root).catch(async error => { await fs.promises.rm(root, { recursive: true, force: true }); throw error; });
  const held = await launch(t, root, replay.args);
  const { page } = held;
  const card = (label: string) => page.getByRole("region", { name: label, exact: true });
  const sim = card("Saxo Sim"), live = card("Saxo Live");
  await sim.getByText("Stopped", { exact: true }).waitFor();
  await live.getByText("ISA · Cash only", { exact: true }).waitFor();
  await shot(page, "saxo-engines");
  await sim.getByRole("button", { name: "Start Sim" }).click();
  await live.getByRole("button", { name: "Start held" }).click();
  await sim.getByText("Sign in to Saxo UK", { exact: true }).waitFor();
  await live.getByText("Sign in to Saxo UK", { exact: true }).waitFor();
  await shot(page, "saxo-sign-in");
  const requestError = (name: string, input: Record<string, unknown>) => page.evaluate(async ({ name, input }) => {
    try { await window.traderRequest(name, input); return "accepted"; }
    catch (error) { return (error as Error).message; }
  }, { name, input });
  assert.match(await requestError("saxo.sign-in", { mode: "sim", endpoint: "https://live.logonvalidation.net/authorize" }), /endpoint refused/);
  const signIn = (surface: typeof sim) => surface.getByRole("button", { name: "Replay browser sign-in" }).click();
  await signIn(sim);
  await sim.getByText("Recorded session confirmed", { exact: true }).waitFor();
  await signIn(live);
  await live.getByText("Recorded session confirmed", { exact: true }).waitFor();
  await live.getByText("Orders held", { exact: true }).waitFor();
  await live.getByText(/^Scheduled /).waitFor();
  await sim.getByText(/^Weekly reminder:/).waitFor();

  for (const [surface, mode, symbol] of [[sim, "Saxo Sim", "AAPL"], [live, "Saxo Live", "VOD.L"]] as const) {
    for (const tab of ["Orders", "Fills", "Not settled"] as const) {
      await surface.getByRole("button", { name: tab, exact: true }).click();
      const history = card(`${mode} · ${tab}`);
      if (tab === "Not settled" && mode === "Saxo Sim") await history.getByText("No unsettled orders.").waitFor();
      else await history.getByRole("cell", { name: tab === "Not settled" ? "KO" : symbol, exact: true }).waitFor();
      assert.equal(await history.getByRole("cell", { name: mode === "Saxo Sim" ? "VOD.L" : "AAPL", exact: true }).count(), 0);
      if (mode === "Saxo Live") await shot(page, `saxo-${tab.toLowerCase().replace(" ", "-")}`);
    }
  }
  await sim.getByRole("button", { name: "HALT", exact: true }).click();
  await sim.getByText("HALT on", { exact: true }).waitFor();
  assert.equal(await sim.getByRole("button", { name: "Flatten" }).isDisabled(), true);
  assert.equal(await live.getByText("HALT on", { exact: true }).count(), 0);
  assert.match(await requestError("saxo.action", { mode: "sim", command: "flatten" }), /HALT/);
  const watchdog = path.join(replay.data, "HALT");
  fs.writeFileSync(watchdog, "Watchdog HALT\n");
  await live.getByText("HALT on", { exact: true }).waitFor();
  assert.match(await requestError("saxo.action", { mode: "sim", command: "resume", confirm: "RESUME" }), /HALT file/);
  fs.rmSync(watchdog);
  await sim.getByRole("button", { name: "Resume" }).click();
  await page.getByRole("dialog").getByRole("textbox").fill("RESUME");
  await page.getByRole("dialog").getByRole("button", { name: "Resume" }).click();
  await sim.getByText("HALT on", { exact: true }).waitFor({ state: "hidden" });

  async function completeReview(view: Page, title: string, evidence: string) {
    await view.getByRole("button", { name: `Review ${title}`, exact: true }).click();
    const dialog = view.getByRole("dialog");
    const legal = dialog.getByRole("region", { name: "Saxo disclaimer text" });
    await legal.getByText("End of disclaimer.", { exact: true }).waitFor();
    const accept = dialog.getByRole("button", { name: "I Accept", exact: true });
    assert.equal(await accept.isDisabled(), true);
    await shot(view, evidence);
    await legal.press("End");
    await dialog.getByText(/Complete the required conditions/).waitFor();
    assert.equal(await accept.isDisabled(), true);
    await dialog.getByRole("checkbox").check();
    await dialog.getByRole("textbox").fill("User disclaimer declined");
    assert.equal(await accept.isDisabled(), true);
    await dialog.getByRole("textbox").fill("User disclaimer accepted");
    await accept.click();
    await view.getByText("Saxo recorded your response. No order was sent again.").waitFor({ timeout: 5_000 }).catch(async error => {
      const messages = await dialog.getByRole("alert").allTextContents();
      throw new Error(`Saxo disclaimer acceptance did not complete: ${messages.join("; ")}`, { cause: error });
    });
  }
  await completeReview(page, "Malaysian Ringgit declaration", "saxo-desktop-disclaimer");
  const nextWindow = page.context().waitForEvent("page");
  await sim.getByRole("button", { name: "Local approval dashboard" }).click();
  const dashboard = await nextWindow;
  await dashboard.getByRole("heading", { name: "Review Saxo disclaimers" }).waitFor();
  await dashboard.getByText("Saxo Sim · Recorded replay", { exact: true }).waitFor();
  // Lose the acceptance acknowledgement after the review closes, without losing access to the engine controls.
  await dashboard.evaluate(() => {
    const original = window.fetch;
    window.fetch = (input, init) => {
      if (input !== "/api/saxo-disclaimers" || init?.method !== "POST") return original(input, init);
      window.fetch = original;
      return new Promise((_resolve, reject) => {
        document.addEventListener("offline-saxo-receipt-lost", () => reject(new Error("Recorded acknowledgement lost")), { once: true });
      });
    };
  });
  await dashboard.getByRole("button", { name: "Review Settlement notice" }).click();
  const waitingReview = dashboard.getByRole("dialog");
  await waitingReview.getByRole("region", { name: "Saxo disclaimer text" }).press("End");
  await waitingReview.getByRole("checkbox").check();
  await waitingReview.getByRole("textbox").fill("User disclaimer accepted");
  await waitingReview.getByRole("button", { name: "I Accept", exact: true }).click();
  await waitingReview.getByRole("button", { name: "Dismiss" }).click();
  await dashboard.getByText("Review closed. Saxo has not yet confirmed the response.").waitFor();
  await dashboard.evaluate(() => document.dispatchEvent(new Event("offline-saxo-receipt-lost")));
  await dashboard.getByText("Saxo did not confirm the response: Recorded acknowledgement lost").waitFor();
  await sim.getByRole("button", { name: "Review Settlement notice" }).click();
  await page.getByRole("dialog").getByText("Saxo Sim · Recorded replay", { exact: true }).waitFor();
  await completeReview(dashboard, "Settlement notice", "saxo-dashboard-disclaimer");
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(await sim.getByRole("button", { name: "HALT", exact: true }).isEnabled(), true);
  await dashboard.getByRole("button", { name: "Review Trading restriction" }).click();
  const blocked = dashboard.getByRole("dialog");
  await blocked.getByText("The account is not eligible to trade this instrument.").waitFor();
  assert.equal(await blocked.getByRole("button", { name: "I Accept" }).count(), 0);
  await shot(dashboard, "saxo-disclaimer-blocking");
  await blocked.getByRole("button", { name: "Dismiss" }).click();
  await dashboard.getByText("Review closed.", { exact: true }).waitFor();
  await dashboard.close();
  await held.quit();

  const armed = await launch(t, root, replay.args);
  const armedCard = armed.page.getByRole("region", { name: "Saxo Live", exact: true });
  await armedCard.getByRole("button", { name: "Arm recorded Live" }).click();
  const arming = armed.page.getByRole("dialog");
  await arming.getByRole("textbox").fill("ARM RECORDED LIVE");
  await arming.getByRole("button", { name: "Arm and start" }).click();
  await signIn(armedCard);
  await armedCard.getByText("Recorded session confirmed", { exact: true }).waitFor();
  await armedCard.getByRole("button", { name: "Flatten" }).click();
  await armed.page.getByRole("dialog").getByRole("button", { name: "Flatten" }).click();
  await armedCard.getByText("Flatten requested", { exact: true }).waitFor();
  const approvals = armed.page.getByRole("region", { name: "Saxo Live · First-ten approvals" });
  const vod = approvals.getByRole("row").filter({ has: armed.page.getByRole("cell", { name: "VOD.L", exact: true }) });
  const barc = approvals.getByRole("row").filter({ has: armed.page.getByRole("cell", { name: "BARC.L", exact: true }) });
  await vod.getByRole("button", { name: "Decline" }).waitFor();
  await barc.getByRole("button", { name: "Approve" }).waitFor();
  await shot(armed.page, "saxo-approvals");
  const pending = await armed.page.evaluate(async () => {
    const state = await window.traderRequest("saxo.state") as { live: SaxoCard };
    return state.live.engine!.real!.approvals.map(({ id, token }) => ({ id, token }));
  });
  assert.equal(pending.length, 2);
  const refusedAnswer = (mode: string, id: number, token: string | null) => armed.page.evaluate(async input => {
    try { await window.traderRequest("saxo.action", input); return false; } catch { return true; }
  }, { mode, id, token, command: "approval", approve: true });
  assert.equal(await refusedAnswer("sim", pending[0].id, pending[0].token), true);
  assert.equal(await refusedAnswer("live", pending[1].id, pending[0].token), true);
  await vod.getByRole("button", { name: "Decline" }).click();
  await approvals.getByText("VOD.L · close · declined").waitFor();
  await barc.getByRole("button", { name: "Approve" }).click();
  await approvals.getByText(/^BARC\.L · close · (approved|used)$/).waitFor();
  await armed.quit();

  replay.warningReplay();
  const warnings = await launch(t, root, replay.args);
  const simWarn = warnings.page.getByRole("region", { name: "Saxo Sim", exact: true });
  const liveWarn = warnings.page.getByRole("region", { name: "Saxo Live", exact: true });
  await simWarn.getByRole("button", { name: "Start Sim" }).click();
  await liveWarn.getByRole("button", { name: "Start held" }).click();
  await signIn(simWarn);
  await signIn(liveWarn);
  await simWarn.getByText(/Session expired/).waitFor();
  await liveWarn.getByText("Saxo app is read only (403)", { exact: true }).waitFor();
  await shot(warnings.page, "saxo-expiry-and-read-only");
  await warnings.quit();

  replay.delayedReplay();
  const delayed = await launch(t, root, replay.args);
  const liveDelayed = delayed.page.getByRole("region", { name: "Saxo Live", exact: true });
  await liveDelayed.getByRole("button", { name: "Start held" }).click();
  await signIn(liveDelayed);
  await liveDelayed.getByText("Delayed Saxo quotes", { exact: true }).waitFor();
  await shot(delayed.page, "saxo-delayed-quotes");
  await delayed.quit();
});

// Intent: the approved plan's installer packs the app with Packdeck's fuses, which docs/operator-reference.md describes:
// no running as plain Node, no NODE_OPTIONS or inspect switches, and only its own checked app archive.
test("the packaged app carries Packdeck's fuses", { skip: !packaged && "needs AGENT_TRADER_DESKTOP_EXE" }, async () => {
  const wire = await fuses.getCurrentFuseWire(packaged!);
  const { ENABLE, DISABLE } = fuseConstants.FuseState;
  const { FuseV1Options: fuse } = fuses;
  assert.deepEqual({
    runAsNode: wire[fuse.RunAsNode],
    enableNodeOptionsEnvironmentVariable: wire[fuse.EnableNodeOptionsEnvironmentVariable],
    enableNodeCliInspectArguments: wire[fuse.EnableNodeCliInspectArguments],
    enableEmbeddedAsarIntegrityValidation: wire[fuse.EnableEmbeddedAsarIntegrityValidation],
    onlyLoadAppFromAsar: wire[fuse.OnlyLoadAppFromAsar],
    enableCookieEncryption: wire[fuse.EnableCookieEncryption],
  }, {
    runAsNode: DISABLE,
    enableNodeOptionsEnvironmentVariable: DISABLE,
    enableNodeCliInspectArguments: DISABLE,
    enableEmbeddedAsarIntegrityValidation: ENABLE,
    onlyLoadAppFromAsar: ENABLE,
    enableCookieEncryption: ENABLE,
  });
});

// Intent: the approved plan's installed app keeps a data folder of its own, since it has no repository.
// It starts from the config files it was built with and keeps a file the person already has. The engine
// is held at its data folder's lock, so it stops there and never reads a key or reaches eToro.
test("the installed app keeps its own config and data folder in its user data folder", { skip: !packaged && "needs AGENT_TRADER_DESKTOP_EXE", timeout: 120_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-desktop-"));
  const userData = path.join(root, "user-data");
  const config = path.join(userData, "config");
  fs.mkdirSync(config, { recursive: true });
  const edited = JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(repo, "config", "planner.json"), "utf8")), mode: "jev-only" }, null, 2);
  fs.writeFileSync(path.join(config, "planner.json"), edited);
  const data = path.join(userData, "data");
  fs.mkdirSync(data);
  const held = acquireEngineLock(data);
  t.after(() => held.release());

  // Recorded answers need a data folder other than the app's own, so the live store is never written.
  const recorded = spawn(packaged!, [`--user-data-dir=${userData}`, "--fixtures", path.join(root, "fixtures.json")], { stdio: ["ignore", "ignore", "pipe"], env: display?.env });
  let refusal = "";
  recorded.stderr.on("data", (chunk) => { refusal += chunk; });
  assert.equal((await once(recorded, "exit"))[0], 1);
  assert.ok(refusal.includes(`--fixtures requires an explicit --data folder other than ${data}`), refusal);

  const { page } = await launch(t, root, []);
  await page.locator("#engine-error").waitFor();
  const error = await page.locator("#engine-error").innerText();
  assert.ok(error.includes(`${path.join(data, "engine.lock")} is held by process ${process.pid}`), error);
  for (const file of ["risk.json", "llm.json"]) assert.equal(fs.readFileSync(path.join(config, file), "utf8"), fs.readFileSync(path.join(repo, "config", file), "utf8"), file);
  assert.equal(fs.readFileSync(path.join(config, "planner.json"), "utf8"), edited);
});

// The approved browser handoff uses the configured worker, not the separate replay IPC branch.
test("configured Saxo starts after scoped feed consent and restores the confirmed session", { skip: Boolean(packaged), timeout: 120_000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-configured-saxo-"));
  const first = path.join(root, "first"), second = path.join(root, "second"), third = path.join(root, "third");
  const data = path.join(root, "data"), captured = path.join(root, "authorize"), refuse = path.join(root, "refuse");
  const vault = path.join(root, "test-vault.json"), interruptHalt = path.join(root, "interrupt-halt");
  for (const folder of [first, second, third, data]) fs.mkdirSync(folder);
  const accountKey = "saxo-live-acct-1", appKey = "stand-in-live-app-key";
  const simAccount = "saxo-sim-acct-1", simAppKey = "stand-in-sim-app-key";
  fs.writeFileSync(vault, JSON.stringify({ "saxo-live-app-key": appKey, "saxo-sim-app-key": simAppKey }));
  fs.writeFileSync(refuse, "refuse first launch");
  const { app, home } = scratchApp(root);
  fs.cpSync(path.join(repo, "config"), path.join(home, "config"), { recursive: true });
  const apps: App[] = [];
  const oauth = createSaxoOAuthStandIn({ appKey, tokenPrefix: "offline-live" });
  const broker = createSaxoStandIn({ accountKey, accountSubType: "UKISA", currency: "GBP" });
  const simOauth = createSaxoOAuthStandIn({ appKey: simAppKey, tokenPrefix: "offline-sim" });
  const simBroker = createSaxoStandIn({ accountKey: simAccount });
  t.after(async () => {
    try { for (const launched of apps) await launched.quit(); }
    finally {
      await Promise.all([oauth.close(), broker.close(), simOauth.close(), simBroker.close()]);
      fs.rmSync(root, { force: true, recursive: true, maxRetries: 10, retryDelay: 200 });
    }
  });
  const oauthUrl = await oauth.start(), brokerUrl = await broker.start();
  const simOauthUrl = await simOauth.start(), simBrokerUrl = await simBroker.start();
  const replace = (source: string, from: string, to: string) => {
    assert.equal(source.split(from).length, 2, `Replace one disposable I/O boundary: ${from}`);
    return source.replace(from, to);
  };
  // Compile separate copies to replace external I/O and interrupt the handoff after keeping the HALT.
  // Neither a packaged binary nor the production main/worker takes a test flag to change these boundaries.
  await build({ bundle: true, platform: "node", target: "node22", format: "esm", logLevel: "warning",
    external: ["electron", "@napi-rs/keyring"], entryPoints: ["main", "saxo-worker"].map(name => path.join(desktop, `src/${name}.ts`)),
    outdir: path.join(app, "dist"), outExtension: { ".js": ".mjs" },
    banner: { js: "import { createRequire as testCreateRequire } from 'node:module'; const require = testCreateRequire(import.meta.url);" },
    plugins: [{ name: "disposable-saxo-boundaries", setup(builder) {
      builder.onLoad({ filter: /[/\\](main|saxo-worker|session)\.ts$/ }, ({ path: file }) => {
        const original = fs.readFileSync(file, "utf8");
        let contents = original;
        if (file === path.join(desktop, "src", "main.ts")) {
          contents = replace(contents, "url => shell.openExternal(url)", `async url => {
            fs.writeFileSync(${JSON.stringify(captured)}, url);
            if (fs.existsSync(${JSON.stringify(refuse)})) throw new Error('Browser sink refused launch');
          }`);
          contents = replace(contents, '      return requests.request(name, input);\n    });', `
            if (saxoTarget && fs.existsSync(${JSON.stringify(interruptHalt)})) {
              return { ok: false, message: 'Recorded interruption after keeping HALT' };
            }
            return requests.request(name, input);
          });`);
        } else if (file === path.join(desktop, "src", "saxo-worker.ts")) {
          contents = replace(contents, "entry: replay ? Entry : undefined", `entry: class {
            constructor(_service, account) { this.account = account; }
            read() { return JSON.parse(readFileSync(${JSON.stringify(vault)}, 'utf8')); }
            getPassword() { return this.read()[this.account] ?? null; }
            setPassword(value) { writeTestVault(${JSON.stringify(vault)}, JSON.stringify({ ...this.read(), [this.account]: value })); }
          }`);
          contents = replace(contents, "standInOrigin: await broker?.start()", `standInOrigin: mode === "live" ? ${JSON.stringify(brokerUrl)} : ${JSON.stringify(simBrokerUrl)}`);
          contents = replace(contents, "sessionGuard: replay ? createFileSessionGuard(mode, folder) : undefined", "sessionGuard: createFileSessionGuard(mode, folder)");
          contents = "import { writeFileSync as writeTestVault } from 'node:fs';\n" + contents;
        } else if (file === path.join(repo, "src", "broker", "adapters", "saxo", "session.ts")) {
          contents = replace(contents, "new URL('/token', origin)", `new URL('/token', environment === "live" ? ${JSON.stringify(oauthUrl)} : ${JSON.stringify(simOauthUrl)})`);
        }
        if (contents !== original) return { contents, loader: "ts", resolveDir: path.dirname(file) };
      });
    } }],
  });
  const args = ["--saxo", "--saxo-live-account", accountKey, "--saxo-sim-account", simAccount, "--data", data];
  const launched = await launch(t, first, args, app);
  apps.push(launched);
  const { page, quit } = launched;
  const live = page.getByRole("region", { name: "Saxo Live", exact: true });
  await live.getByRole("button", { name: "Start held" }).click();
  await live.getByText("Sign in to Saxo UK", { exact: true }).waitFor();
  assert.ok(fs.statSync(path.join(data, "saxo-desktop-controls")).isDirectory());
  const open = live.getByRole("button", { name: "Open browser to sign in" });
  await open.click();
  await page.getByText(/Browser sink refused launch/).waitFor();
  const firstUrl = new URL(fs.readFileSync(captured, "utf8"));
  assert.equal(`${firstUrl.origin}${firstUrl.pathname}`, "https://live.logonvalidation.net/authorize");
  assert.equal(firstUrl.searchParams.get("code_challenge_method"), "S256");
  await until("the cancelled callback listener to close", Date.now() + 10_000, async () => {
    try { await fetch(firstUrl.searchParams.get("redirect_uri")!); return false; }
    catch { return true; }
  });
  fs.rmSync(refuse);
  await open.click();
  await until("the second pinned browser handoff", Date.now() + 10_000, () => fs.readFileSync(captured, "utf8") !== firstUrl.href);
  const secondUrl = new URL(fs.readFileSync(captured, "utf8"));
  assert.equal(`${secondUrl.origin}${secondUrl.pathname}`, "https://live.logonvalidation.net/authorize");
  const authorization = await fetch(new URL(secondUrl.pathname + secondUrl.search, oauthUrl));
  assert.equal(authorization.ok, true);
  await live.getByText("Session confirmed", { exact: true }).waitFor();
  await live.getByText("Market-data permission required").waitFor();
  const dashboardUrl = await page.evaluate(async () => {
    const cards = await window.traderRequest("saxo.state") as { live: SaxoCard };
    return cards.live.engine!.dashboardUrl;
  });
  const dashboard = new URL("/", dashboardUrl);
  const html = await (await fetch(dashboard)).text();
  const csrf = /const CSRF_TOKEN = "([0-9a-f]+)"/.exec(html)![1];
  const call = (route: string, body?: object) => fetch(new URL(route, dashboard), { method: "POST",
    headers: { "x-csrf-token": csrf, "content-type": "application/json" }, body: body && JSON.stringify(body) });
  assert.equal((await call("/api/tick")).status, 409);
  assert.equal((await call("/api/flatten", { on: true })).status, 409);
  assert.match(await (await call("/api/kill-switch", { on: false })).text(), /typed Resume/);
  const marketReads = () => broker.state.requests.filter(request => /^\/(ref|chart|trade\/v1)\//.test(request.path)).length;
  assert.equal(marketReads(), 0);
  await live.getByRole("button", { name: "Confirm feed permission" }).click();
  await shot(page, "saxo-configured-feed-confirmation");
  await page.getByRole("dialog").getByRole("textbox").fill("PERMIT FEED");
  await page.getByRole("button", { name: "Confirm permission", exact: true }).click();
  await live.getByText("Market-data permission required").waitFor({ state: "hidden" });
  await until("permitted Live polling", Date.now() + 10_000, () => marketReads() > 0);
  const sim = page.getByRole("region", { name: "Saxo Sim", exact: true });
  await sim.getByRole("button", { name: "Start Sim" }).click();
  await sim.getByRole("button", { name: "Open browser to sign in" }).click();
  await until("the pinned Sim browser handoff", Date.now() + 10_000, () => fs.readFileSync(captured, "utf8") !== secondUrl.href);
  const simUrl = new URL(fs.readFileSync(captured, "utf8"));
  assert.equal(`${simUrl.origin}${simUrl.pathname}`, "https://sim.logonvalidation.net/authorize");
  assert.equal((await fetch(new URL(simUrl.pathname + simUrl.search, simOauthUrl))).ok, true);
  await sim.getByText("Session confirmed", { exact: true }).waitFor();
  await sim.getByText("Market-data permission required").waitFor();
  const simReads = () => simBroker.state.requests.filter(request => /^\/(ref|chart|trade\/v1)\//.test(request.path)).length;
  assert.equal(simReads(), 0, "Live permission did not unblock Sim polling");
  fs.writeFileSync(interruptHalt, "stop before worker receives HALT");
  await live.getByRole("button", { name: "HALT", exact: true }).click();
  await page.getByText(/Recorded interruption after keeping HALT/).waitFor();
  await quit();
  fs.rmSync(interruptHalt);
  const other = await launch(t, second, args.map(arg => arg === accountKey ? "saxo-live-acct-2" : arg), app);
  apps.push(other);
  const otherCard = other.page.getByRole("region", { name: "Saxo Live", exact: true });
  await otherCard.getByRole("button", { name: "Start held" }).click();
  await otherCard.getByText("Market-data permission required").waitFor();
  assert.equal(await otherCard.getByText("HALT on", { exact: true }).count(), 0);
  await other.quit();
  const beforeRestart = marketReads();
  const restarted = await launch(t, third, args, app);
  apps.push(restarted);
  const restartedCard = restarted.page.getByRole("region", { name: "Saxo Live", exact: true });
  await restartedCard.getByRole("button", { name: "Start held" }).click();
  await restartedCard.getByText("Session confirmed", { exact: true }).waitFor();
  await restartedCard.getByText("HALT on", { exact: true }).waitFor();
  await restartedCard.getByRole("button", { name: "Resume" }).click();
  const resume = restarted.page.getByRole("dialog");
  await resume.getByRole("textbox").fill("RESUME");
  await resume.getByRole("button", { name: "Resume", exact: true }).click();
  await restartedCard.getByText("HALT on", { exact: true }).waitFor({ state: "hidden" });
  await until("automatic restored-session polling", Date.now() + 10_000, () => marketReads() > beforeRestart);
  assert.equal(oauth.requests.length, 1, "restoring an eligible session did not perform another token exchange");
  const restoredSim = restarted.page.getByRole("region", { name: "Saxo Sim", exact: true });
  await restoredSim.getByRole("button", { name: "Start Sim" }).click();
  await restoredSim.getByText("Session confirmed", { exact: true }).waitFor();
  await restoredSim.getByText("Market-data permission required").waitFor();
  assert.equal(simReads(), 0);
  assert.equal(simOauth.requests.length, 1);
  assert.equal(fs.readFileSync(captured, "utf8"), simUrl.href, "the restored sessions did not open the browser");
  assert.ok(!broker.state.requests.some(request => request.path === "/trade/v2/orders" && request.method === "POST"));
  await restarted.quit();
});
