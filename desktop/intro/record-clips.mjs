// Records the desktop app's clips for the README, one short animated WebP per feature, into docs/media.
// It builds the desktop app, then runs it on recorded answers from desktop/test/recorded-run.ts in a scratch
// folder. Recorded runs read no key and send no order. The app's session bus is set to "disabled:" and its
// runtime folder points into the scratch folder, so the recording reaches no desktop keyring socket.
// It draws on a display already running, given in AGENT_TRADER_CLIP_DISPLAY (such as a private Xvfb), and
// never starts or stops one. Usage:
//   AGENT_TRADER_CLIP_DISPLAY=:95 node desktop/intro/record-clips.mjs [scene ...]    (no scene: every scene)
// It needs a Linux X11 display, xdotool and ffmpeg built with libwebp on the PATH.
import { spawn, execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { recordedRun, freePort, desktop } from "../test/recorded-run.ts";
import { restartGateFiles } from "../src/restart-gate.ts";

const DISPLAY = process.env.AGENT_TRADER_CLIP_DISPLAY;
if (!DISPLAY) throw new Error("Set AGENT_TRADER_CLIP_DISPLAY to a display already running, such as :95");
const clips = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "docs", "media");
const require = createRequire(path.join(desktop, "package.json"));
const { chromium } = require("playwright-core");
const electronPath = require("electron");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nav = (page, name) => page.getByRole("navigation", { name: "agent-trader screens" }).getByRole("button", { name, exact: true }).click();
const idle = (page) => page.waitForFunction(() => document.querySelector("#tick:not([disabled])") !== null);
const addMsft = (fixtures) => {
  fixtures.plan.stocks.MSFT = { symbol: "MSFT", rating: "Hold", conviction: 0.6, thesis: "Keep the current position", entryCondition: "none", invalidation: "Below 390", positionSharePct: 0 };
  fixtures.plan.ratings.MSFT = "Hold";
};

// Starts the app on recorded answers in a new scratch folder and waits for its first engine tick.
async function launch(root, mutate) {
  const run = recordedRun(root);
  if (mutate) {
    const fixtures = JSON.parse(fs.readFileSync(run.fixturesPath, "utf8"));
    mutate(fixtures);
    fs.writeFileSync(run.fixturesPath, JSON.stringify(fixtures));
  }
  const port = await freePort();
  const env = { ...process.env, WAYLAND_DISPLAY: "", DISPLAY };
  env.DBUS_SESSION_BUS_ADDRESS = "disabled:";
  env.XDG_RUNTIME_DIR = path.join(root, "runtime");
  fs.mkdirSync(env.XDG_RUNTIME_DIR, { recursive: true, mode: 0o700 });
  const child = spawn(electronPath, ["--ozone-platform=x11", "--no-sandbox", "--disable-gpu", desktop, `--user-data-dir=${path.join(root, "user-data")}`, `--remote-debugging-port=${port}`, ...run.args], { stdio: "ignore", env });
  const endpoint = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    if (await fetch(`${endpoint}/json/version`).then(() => true, () => false)) break;
    if (i > 300) throw new Error("no debugging port");
    await sleep(100);
  }
  const browser = await chromium.connectOverCDP(endpoint);
  const context = browser.contexts()[0];
  const page = context.pages()[0] ?? (await context.waitForEvent("page"));
  await page.waitForURL(/panel\.html$/);
  await page.waitForFunction(() => (document.querySelector("#last-tick")?.textContent ?? "--") !== "--", undefined, { timeout: 90000 });
  return {
    run, page,
    async close() {
      try { await page.close(); } catch {}
      try { await browser.close(); } catch {}
      child.kill();
      await once(child, "close").catch(() => {});
    },
  };
}

// The window's geometry on the display, found by its title.
function windowGeometry() {
  const env = { ...process.env, DISPLAY };
  const id = execFileSync("xdotool", ["search", "--name", "^agent-trader$"], { env, encoding: "utf8" }).trim().split("\n").pop();
  const out = execFileSync("xdotool", ["getwindowgeometry", "--shell", id], { env, encoding: "utf8" });
  const g = Object.fromEntries(out.trim().split("\n").map((line) => line.split("=")));
  return { id, x: Number(g.X), y: Number(g.Y), w: Number(g.WIDTH), h: Number(g.HEIGHT) };
}

// Moves the X pointer to the bottom-right corner of the display, outside every window the clips show, so no
// hover tooltip of the app draws over a clip. The app's own hover states still run; only the X pointer moves.
function parkPointer() {
  const [width, height] = execFileSync("xdotool", ["getdisplaygeometry"], { env: { ...process.env, DISPLAY }, encoding: "utf8" }).trim().split(/\s+/).map(Number);
  execFileSync("xdotool", ["mousemove", String(width - 1), String(height - 1)], { env: { ...process.env, DISPLAY } });
}

// Starts ffmpeg grabbing the window into a raw capture; the returned function stops it and gives the file.
// -draw_mouse 0 keeps the X pointer out of the capture; it is an input option, so it comes before -i.
function startCapture(raw, geo) {
  const p = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "x11grab", "-framerate", "12", "-draw_mouse", "0",
    "-video_size", `${geo.w}x${geo.h}`, "-i", `${DISPLAY}.0+${geo.x},${geo.y}`, "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", raw],
    { stdio: ["pipe", "ignore", "pipe"] });
  let err = "";
  p.stderr.on("data", (d) => { err += d; });
  return async () => {
    p.stdin.write("q");
    await once(p, "close");
    if (!fs.existsSync(raw)) throw new Error(`The capture wrote nothing: ${err}`);
    return raw;
  };
}

// Converts a raw capture to the README's animated WebP at its width.
function toWebp(raw, name, width, fps) {
  const out = path.join(clips, `desktop-${name}.webp`);
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", raw, "-vf", `fps=${fps},scale=${width}:-2:flags=lanczos`,
    "-c:v", "libwebp_anim", "-loop", "0", "-q:v", "55", "-compression_level", "6", out]);
  return out;
}

// Whether the engine has saved HALT on in the data folder's risk store.
function savedKillSwitchOn(data) {
  const db = new DatabaseSync(path.join(data, "risk.sqlite"), { readOnly: true });
  try {
    const row = db.prepare("SELECT value FROM risk_state WHERE key = 'killSwitch'").get();
    return row ? JSON.parse(row.value).on === true : false;
  } finally {
    db.close();
  }
}

// Restarts the engine the way the desktop journey does: the restart is held where the old engine is set
// aside, HALT is pressed there, and the restart is let go. The restarted engine's first reconcile then
// records the buy's fill, which the Signals and Orders screens show.
async function restartWithHalt(page, run) {
  const gate = restartGateFiles(run.data);
  fs.writeFileSync(gate.hold, "");
  try {
    // The restart button sits on the Models screen, where the journey restarts from.
    await nav(page, "Models");
    await page.locator("#screen-models").waitFor();
    await page.click("#engine-restart");
    for (let i = 0; !fs.existsSync(gate.closing); i++) {
      if (i > 300) throw new Error("the restart did not reach its hold");
      await sleep(100);
    }
    await page.click("#halt");
    // The banner shows once the hold is let go, so wait for the closing engine to save HALT, as the journey does.
    for (let i = 0; !savedKillSwitchOn(run.data); i++) {
      if (i > 300) throw new Error("HALT did not reach the closing engine");
      await sleep(100);
    }
  } finally {
    fs.rmSync(gate.hold, { force: true });
  }
  await idle(page);
  await page.locator("#halt-banner").waitFor();
  await page.click("#resume");
  await page.fill("#resume-word", "RESUME");
  await page.click("#resume-confirm");
  await page.locator("#resume-dialog").waitFor({ state: "detached" });
  await idle(page);
}

const scenes = {
  overview: { width: 880, async steps(page) {
    await sleep(2500);
    await page.click("#tick"); await idle(page);
    await sleep(2500);
  } },
  plans: { width: 880, mutate: addMsft, async steps(page) {
    await nav(page, "Plans"); await sleep(1500);
    const us = page.getByTestId("plan-us");
    await us.getByLabel("US session stocks rating").selectOption("Hold"); await sleep(1800);
    await us.getByRole("button", { name: "Clear filters" }).click(); await sleep(800);
    await us.getByLabel("US session stocks stock").selectOption("AAPL"); await sleep(1800);
    await us.getByRole("button", { name: "Clear filters" }).click(); await sleep(1200);
  } },
  orders: { width: 880, async pre(page, run) { await page.click("#tick"); await idle(page); await restartWithHalt(page, run); },
    async steps(page) {
      await nav(page, "Orders"); await sleep(1500);
      await page.getByRole("tab", { name: "Fills" }).click(); await sleep(1500);
      await page.getByRole("tab", { name: /Not settled/ }).click(); await sleep(1500);
      await page.getByRole("tab", { name: /All orders/ }).click(); await sleep(1500);
    } },
  signals: { width: 880, async pre(page, run) { await page.click("#tick"); await idle(page); await restartWithHalt(page, run); await nav(page, "Signals"); await page.waitForFunction(() => /1 fill/.test(document.querySelector("#chart-counts")?.textContent ?? ""), undefined, { timeout: 30000 }); },
    async steps(page) { await sleep(3000); } },
  risk: { width: 880, async steps(page) {
    await nav(page, "Risk"); await sleep(4000);
  } },
  activity: { width: 880, async steps(page) {
    await nav(page, "Activity"); await sleep(1200);
    await page.getByTestId("loop-events").getByLabel("Loop events kind").selectOption("planner"); await sleep(2000);
    await page.getByTestId("loop-events").getByRole("button", { name: "Clear filters" }).click(); await sleep(1200);
  } },
  "halt-resume": { width: 880, async steps(page, run) {
    await sleep(1200);
    await page.click("#halt"); await page.locator("#halt-banner").waitFor(); await sleep(2200);
    fs.writeFileSync(path.join(run.data, "HALT"), "");
    await page.click("#resume"); await page.locator("#resume-dialog").waitFor(); await sleep(900);
    await page.fill("#resume-word", "RESUME"); await sleep(700);
    await page.click("#resume-confirm"); await page.locator("#resume-error").waitFor(); await sleep(2500);
    fs.rmSync(path.join(run.data, "HALT"));
    await page.click("#resume-confirm"); await page.locator("#resume-dialog").waitFor({ state: "detached" });
    await idle(page); await sleep(2000);
  } },
  flatten: { width: 880, async steps(page) {
    await sleep(1500);
    await page.click("#flatten"); await page.locator("#flatten-dialog").waitFor(); await sleep(2200);
    await page.click("#flatten-confirm"); await page.locator("#flatten-dialog").waitFor({ state: "detached" });
    await idle(page); await page.locator("#flatten-banner").waitFor(); await sleep(2000);
    await nav(page, "Orders"); await sleep(2500);
  } },
  models: { width: 880, async steps(page) {
    await nav(page, "Models"); await page.locator("[data-role=manager]").waitFor(); await sleep(1200);
    await page.selectOption("#planner-mode", "jev-only"); await sleep(900);
    await page.selectOption("[aria-label='manager effort']", "high"); await sleep(900);
    await page.click("#routes-save"); await idle(page); await sleep(2500);
  } },
  schedule: { width: 880, async steps(page) {
    await nav(page, "Schedule"); await page.getByTestId("schedule-reading").waitFor(); await sleep(1200);
    await page.selectOption("#schedule-preset", "twice-daily"); await sleep(1600);
    await page.fill("#schedule-cron", "*/15 9-16 * * 1-5"); await page.getByTestId("schedule-error").first().waitFor(); await sleep(2200);
    await page.fill("#schedule-cron", "30 14 * * 1-5"); await sleep(1200);
    await page.click("#schedule-save"); await idle(page); await sleep(2500);
  } },
  palette: { width: 880, async steps(page) {
    await sleep(1200);
    await page.keyboard.press("Control+K"); await page.locator("#palette-search").waitFor(); await sleep(900);
    await page.locator("#palette-search").pressSequentially("Run tick", { delay: 120 }); await sleep(1500);
    await page.locator("#palette-search").fill("kill switch"); await sleep(1500);
    await page.locator("#palette-search").fill("Overview"); await sleep(900);
    await page.keyboard.press("Enter"); await page.locator("#screen-overview").waitFor(); await sleep(1500);
  } },
  narrow: { width: 760, narrow: true, async steps() { await sleep(2500); } },
};

const names = process.argv.slice(2);
const built = spawnSync(process.execPath, ["build.mjs"], { cwd: desktop, stdio: "inherit" });
if (built.status !== 0) throw new Error(`build.mjs exited with ${built.status}`);
const selected = names.length > 0 ? names : Object.keys(scenes);
// The Overview clip prints the engine's data folder, so the scratch folder sits under a short folder at the
// drive's root on Windows, instead of a temporary folder whose path names the account. On Linux that root is
// not writable, so the folder sits under /tmp, which holds no account name.
const scratchBase = process.platform === "win32" ? path.parse(os.tmpdir()).root : "/tmp";
const scratchRoot = fs.mkdtempSync(path.join(scratchBase, "agent-trader-clip-"));
try {
  for (const name of selected) {
    const scene = scenes[name];
    if (!scene) throw new Error(`Unknown scene ${name}: use one of ${Object.keys(scenes).join(", ")}`);
    const root = fs.mkdtempSync(path.join(scratchRoot, "run-"));
    const app = await launch(root, scene.mutate);
    const raw = path.join(scratchRoot, `${name}.raw.mp4`);
    try {
      await sleep(1000);
      let geo = windowGeometry();
      if (scene.narrow) {
        execFileSync("xdotool", ["windowsize", geo.id, "760", "560"], { env: { ...process.env, DISPLAY } });
        await sleep(1500);
        geo = { ...windowGeometry(), w: 760, h: 560 };
      }
      if (scene.pre) await scene.pre(app.page, app.run);
      parkPointer();
      const stop = startCapture(raw, geo);
      await scene.steps(app.page, app.run);
      await sleep(600);
      await stop();
      console.log(name, toWebp(raw, name, scene.width, 8));
    } finally {
      await app.close();
    }
  }
} finally {
  fs.rmSync(scratchRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
