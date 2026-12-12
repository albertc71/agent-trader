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
import { fileURLToPath } from "node:url";
import fuses from "@electron/fuses";
import fuseConstants from "@electron/fuses/dist/constants.js";
import { chromium, type Browser, type CDPSession, type Page } from "playwright-core";
import { acquireEngineLock, portfolioHoldFiles } from "../../src/loop/runtime.ts";

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repo = path.resolve(desktop, "..");
const shots = process.env.AGENT_TRADER_DESKTOP_SHOTS;
const packaged = process.env.AGENT_TRADER_DESKTOP_EXE;
const shotScale = Number(process.env.AGENT_TRADER_DESKTOP_SHOT_SCALE ?? 0);
const shotTheme = process.env.AGENT_TRADER_DESKTOP_SHOT_THEME as "light" | "dark" | undefined;
const scaled = new WeakMap<Page, CDPSession>();
const NOTICE = "TradingView Lightweight Charts™ Copyright (с) 2025 TradingView, Inc. https://www.tradingview.com/";

// Each five-minute close's distance below the recorded price, oldest first: a climb with pullbacks into
// that price, so the chart pictures read as a market. The newest close is the recorded price itself.
const CLIMB = [2.6, 2.35, 2.5, 2.1, 1.85, 2, 1.7, 1.45, 1.6, 1.2, 1.3, 0.95, 1.05, 0.7, 0.8, 0.45, 0.55, 0.25, 0.1, 0];

// Five-minute bars ending at the recorded moment, as eToro's candles answer them, newest first. Each
// opens at the close before it.
function bars(instrumentId: number, nowMs: number, count: number, close: number) {
  const cent = (value: number) => Math.round(value * 100) / 100;
  const closes = CLIMB.slice(-count).map((below) => cent(close - below));
  return closes.map((barClose, oldest) => {
    const open = oldest === 0 ? cent(barClose - 0.2) : closes[oldest - 1];
    const wick = 0.12 + (oldest % 3) * 0.08;
    return {
      instrumentId,
      fromDate: new Date(nowMs - (count - oldest) * 5 * 60_000).toISOString(),
      open, high: cent(Math.max(open, barClose) + wick), low: cent(Math.min(open, barClose) - wick), close: barClose,
      volume: 8_000 + (oldest % 4) * 1_500,
    };
  }).reverse();
}

function eligible(symbol: string, instrumentId: number) {
  return {
    symbol, instrumentId, canOpen: true, canClose: true, allowOpenPosition: true, allowEntryOrders: true, fractionalUnits: true,
    maxUnits: 1000, minimumCents: 1000, allowedOrderQuantityType: "All", unitsQuantityType: "Fractional",
  };
}

// Recorded eToro, news, Jev and planner answers at 14:45 London time on a trading day, inside New York's
// regular hours: an MSFT position Flatten can close, and an AAPL buy plan the first tick can act on.
function recordedRun(root: string) {
  const now = "2026-12-07T14:45:00.000Z";
  const nowMs = Date.parse(now);
  const daily = (instrumentId: number, close: number) => [
    { instrumentId, fromDate: "2026-12-07T00:00:00.000Z", open: close - 2, high: close + 1, low: close - 3, close, volume: 100_000 },
    { instrumentId, fromDate: "2026-12-04T00:00:00.000Z", open: close - 7, high: close - 3, low: close - 8, close: close - 5, volume: 100_000 },
  ];
  const fixtures = {
    now,
    // While the data folder's hold file exists, eToro's portfolio answer waits, so a tick reading it stays
    // in flight until the test deletes the file.
    portfolioHold: true,
    portfolio: { cashCents: 1_000_000, heldOrders: [], positions: [{ positionId: 3384520392, instrumentId: 1002, units: 2, openRate: 410, stopLossRate: 389.5, takeProfitRate: 451, currentPrice: 415 }] },
    eligibility: { AAPL: eligible("AAPL", 1001), MSFT: eligible("MSFT", 1002) },
    search: {
      AAPL: [{ instrumentId: 1001, symbol: "AAPL", displayName: "Apple Inc", exchangeId: 4, isCurrentlyTradable: true, currentRate: 205 }],
      MSFT: [{ instrumentId: 1002, symbol: "MSFT", displayName: "Microsoft Corp", exchangeId: 4, isCurrentlyTradable: true, currentRate: 415 }],
    },
    rates: {
      "1001": { instrumentId: 1001, ask: 205, bid: 204.9, lastExecution: 205, date: "2026-12-07T14:44:55.000Z" },
      "1002": { instrumentId: 1002, ask: 415, bid: 414.8, lastExecution: 415, date: "2026-12-07T14:44:55.000Z" },
    },
    candles: {
      "1001": { OneDay: daily(1001, 205), FiveMinutes: bars(1001, nowMs, 20, 205) },
      "1002": { OneDay: daily(1002, 415), FiveMinutes: bars(1002, nowMs, 20, 415) },
    },
    // The AAPL buy the plan permits is numbered as eToro's Demo numbered a filled AAPL buy, and its lookup
    // answers as that buy's did, priced, so reconciling it records a fill.
    firstOrderId: 13902598,
    openLookups: {
      "13902598": {
        orderId: 13902598, status: { id: 3, name: "Filled", errorCode: 0 }, action: "open", transaction: "buy", type: "limitIOC",
        asset: { symbol: "AAPL", instrumentId: 1001, currency: "usd", side: "long", settlementType: "REAL", leverage: 1 },
        positionExecutions: [{ positionId: 3384520391, state: "open", remainingUnits: 0.0487, openingData: { orderId: 13902598, units: 0.0487, avgPrice: 205.02, executionTime: now, avgConversionRate: 1, fees: 0, taxes: 0 } }],
      },
    },
    // Flatten's close of the MSFT position is numbered and answered as eToro's Demo answered a filled close.
    closeOrderIds: [13904638],
    closeLookups: {
      "13904638": { orderID: 13904638, statusID: 3, positions: [{ positionID: 3384520392, units: 2, rate: 414.8, occurred: now, conversionRate: 1 }] },
    },
    news: { AAPL: [], MSFT: [] },
    filings: { AAPL: [], MSFT: [] },
    jevNews: { ticker: "none", tickerAgreed: true, material: 0.1, direction: "neutral", contradicts: 0, promo: 0, escalate: 0, model: "jev-latest", inputTokens: 50, outputTokens: 5, costMicros: 2 },
    jevChart: { entryMatch: 0.9, invalidated: 0.05, model: "jev-latest", inputTokens: 80, outputTokens: 5, costMicros: 3 },
    plan: {
      version: "tradingagents-v0.7.1",
      date: "2026-12-07",
      generatedAt: now,
      mode: "jev-only",
      marketView: "Recorded desktop run: Apple breaking out, Microsoft held",
      noTradeReasons: [],
      stocks: {
        AAPL: { symbol: "AAPL", rating: "Buy", conviction: 0.8, thesis: "Breakout above Friday's high", entryCondition: "breakout_above_prior_high", invalidation: "Below 200", positionSharePct: 4 },
      },
      ratings: { AAPL: "Buy" },
      usage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0, calls: 0 },
    },
  };
  const config = path.join(root, "config");
  fs.mkdirSync(config, { recursive: true });
  for (const file of ["risk.json", "llm.json", "schedule.json"]) fs.copyFileSync(path.join(repo, "config", file), path.join(config, file));
  // The recorded clock stands still at 14:45, after the US plan's 09:00-09:30 New York window (14:00-14:30
  // London in December), so the scratch planner config widens that window to an hour for the first tick to
  // write the plan.
  const planner = JSON.parse(fs.readFileSync(path.join(repo, "config", "planner.json"), "utf8"));
  fs.writeFileSync(path.join(config, "planner.json"), JSON.stringify({ ...planner, schedule: { ...planner.schedule, windowMinutes: 60 } }, null, 2));
  const fixturesPath = path.join(root, "fixtures.json");
  fs.writeFileSync(fixturesPath, JSON.stringify(fixtures));
  return {
    data: path.join(root, "data"),
    config,
    fixturesPath,
    args: [
      "--data", path.join(root, "data"),
      "--risk-config", path.join(config, "risk.json"),
      "--planner-config", path.join(config, "planner.json"),
      "--llm-config", path.join(config, "llm.json"),
      "--schedule-config", path.join(config, "schedule.json"),
      "--max-order-cents", "1000",
      "--fixtures", fixturesPath,
    ],
  };
}

async function freePort(): Promise<number> {
  const server = net.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as net.AddressInfo;
  server.close();
  return port;
}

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

// The built app run from a copy in a scratch folder, so the repository it would otherwise take as its
// home, and the config files there it falls back to, stay out of reach; it loads its packages from
// the desktop folder's own through a junction.
function scratchApp(root: string): { app: string; home: string } {
  const home = path.join(root, "app");
  const app = path.join(home, "desktop");
  fs.mkdirSync(app, { recursive: true });
  fs.cpSync(path.join(desktop, "dist"), path.join(app, "dist"), { recursive: true });
  fs.copyFileSync(path.join(desktop, "package.json"), path.join(app, "package.json"));
  fs.symlinkSync(path.join(desktop, "node_modules"), path.join(app, "node_modules"), "junction");
  return { app, home };
}

async function launch(t: import("node:test").TestContext, root: string, args: string[], appFolder = desktop): Promise<App> {
  const [exe, app] = packaged ? [packaged, []] : [createRequire(import.meta.url)("electron") as string, [appFolder]];
  const port = await freePort();
  // Its own Electron profile keeps the app's single-instance lock away from an agent-trader already open,
  // and keeps an installed app's own config and data folder in the scratch folder.
  const child = spawn(exe, [...app, `--user-data-dir=${path.join(root, "user-data")}`, `--remote-debugging-port=${port}`, ...args], { stdio: "ignore" });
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
  await spawned;
  const endpoint = `http://127.0.0.1:${port}`;
  for (let tries = 0; ; tries++) {
    if (!running()) throw new Error(`Desktop app exited with ${child.exitCode} (signal: ${child.signalCode})`);
    if (await fetch(`${endpoint}/json/version`).then(() => true, () => false)) break;
    if (tries === 300) throw new Error("Desktop app did not open its debugging port");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  browser = await chromium.connectOverCDP(endpoint);
  const context = browser.contexts()[0];
  // The debugger can answer before the window has created or loaded its page.
  page = context.pages()[0] ?? (await context.waitForEvent("page"));
  await page.waitForURL(/panel\.html$/);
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

// While a request runs the panel disables Run tick; it is enabled again once the answer arrives.
async function idle(page: Page): Promise<void> {
  await page.waitForFunction(() => document.querySelector("#tick:not([disabled])") !== null);
}

async function screen(page: Page, name: string): Promise<void> {
  await page.getByRole("navigation", { name: "agent-trader screens" }).getByRole("button", { name, exact: true }).click();
  await page.locator(`#screen-${name.toLowerCase()}`).waitFor();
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
  await shot(page, "overview");

  // A second engine on the same data folder is refused and names the app's engine.
  const second = await npmStart(["--data", run.data, "--fixtures", run.fixturesPath]);
  assert.equal(second.code, 1);
  assert.match(second.output, new RegExp(`Another trading engine already runs on this data folder: .*engine\\.lock is held by process ${first.engine.pid}`));

  await screen(page, "Plans");
  assert.match(await page.locator("[data-testid=plan-us]").innerText(), /Recorded desktop run/);
  assert.match(await page.locator("[data-testid=plan-us]").innerText(), /AAPL/);
  await shot(page, "plans");

  await screen(page, "Orders");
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

  // Run tick from the top bar. The recorded clock stands still, so the tick shows by its answer, which
  // the notice reports only once the engine's tick has finished.
  await page.click("#tick");
  await idle(page);
  assert.equal(await page.locator("#notice").innerText(), "Tick finished.");

  // The palette opens on Ctrl+K and offers the same commands and the screens.
  await page.keyboard.press("Control+K");
  await page.locator("#palette-search").waitFor();
  const offered = await page.locator("[data-command]").evaluateAll((items) => items.map((item) => item.getAttribute("data-command")));
  for (const command of ["halt", "flatten", "tick", "restart", "view:overview", "view:models"]) assert.ok(offered.includes(command), `${command} is offered: ${offered}`);
  assert.equal(offered.includes("resume"), false, "Resume is not offered while trading runs");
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
  await shot(page, "flatten");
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
  // A restart with nothing in flight can be over before the window shows it, so a tick is held in flight,
  // as one the loop's own timer starts can be: the old engine closes only once that tick ends. The tick is
  // let go only after the closing engine has saved HALT, so a HALT the panel holds back until the restart
  // answers fails here rather than reaching only the new engine.
  const { hold, waiting } = portfolioHoldFiles(run.data);
  fs.writeFileSync(hold, "");
  try {
    // A held read alone does not show a held tick: the reconciler's rounds read the portfolio too, and a
    // tick asked for while the loop's own tick runs joins that tick, which may be past its read already.
    // So the test asks for a tick of its own whenever its last one has ended, and goes on once a read is
    // held while that tick still runs.
    await until("a tick of the test's own to run while the portfolio answer is held", Date.now() + 30_000, async () => {
      const readHeld = fs.existsSync(waiting);
      const tickRunning = await page.evaluate(() => {
        const panel = window as any;
        if (panel.heldTick?.running) return true;
        const tick = { running: true };
        panel.heldTick = tick;
        panel.traderRequest("trader.tick").catch(() => undefined).finally(() => { tick.running = false; });
        return false;
      });
      return readHeld && tickRunning;
    });
    await page.click("#engine-restart");
    await page.locator("#app[aria-busy=true]").waitFor();
    const during = await page.evaluate(() => {
      const disabled = (selector: string) => (document.querySelector(selector) as HTMLButtonElement).disabled;
      return { tick: disabled("#tick"), halt: disabled("#halt") };
    });
    assert.deepEqual(during, { tick: true, halt: false });
    await page.click("#halt");
    await until("HALT to reach the closing engine", Date.now() + 30_000, () => savedKillSwitch(run.data).on);
  } finally {
    fs.rmSync(hold, { force: true });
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
  await page.waitForFunction(() => /^20 five-minute bars · 1 fill · [1-9]\d* Jev screens?$/.test(document.querySelector("#chart-counts")?.textContent ?? ""), undefined, { timeout: 15_000 });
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

  // Closing the window stops the engine and lets data\engine.lock go.
  const engine = restarted.engine.pid as number;
  await app.quit();
  await until("the engine to stop", Date.now() + 10_000, () => !alive(engine));
  assert.equal(fs.existsSync(path.join(run.data, "engine.lock.pid")), false);
  const lock = acquireEngineLock(run.data);
  lock.release();
});

// Intent: the approved plan's isolation of the window: only its own panel files load, nothing outside
// loads or opens, and only the panel's own top frame reaches the engine.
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
  await assert.rejects(page.waitForURL(elsewhere, { timeout: 3000 }));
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
  }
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

// Intent: the approved plan's installer packs the app with Packdeck's fuses, which the README describes:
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
  const recorded = spawn(packaged!, [`--user-data-dir=${userData}`, "--fixtures", path.join(root, "fixtures.json")], { stdio: ["ignore", "ignore", "pipe"] });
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
