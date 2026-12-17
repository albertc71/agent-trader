// The desktop app's main process, built as Packdeck's: one sandboxed window that loads only its own
// panel files, one request channel answered only for that panel, and the engine in a utility process.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { performance } from "node:perf_hooks";
import { app, BrowserWindow, ipcMain, nativeTheme, Notification, session, utilityProcess } from "electron";
import { createRequests, type EngineProcess } from "./requests.ts";
import { ibkrHaltMarker, ibkrHaltTarget } from "./ibkr-requests.ts";
import { ENVIRONMENT_DEFAULTS, parseEnvironment } from "../../src/environment.ts";
import { inEngineSession, londonDay, notifyRestart, restartNotice, watchdogFiles } from "../../src/watchdog/local.ts";
import { CHECK_EVERY_MS } from "../../src/watchdog/supervisor.ts";

const panelDir = path.join(import.meta.dirname, "panel");

// npm run desktop -- --data <folder> points the engine elsewhere, as npm start's own options do, and
// --env real starts a Real engine instead of the Demo one, which places no order unless
// --arm-real-orders is also given. Relative paths are read from the folder npm was run in. Electron and Chromium switches are left alone.
const { values } = parseArgs({
  args: process.argv.slice(1),
  strict: false,
  allowPositionals: true,
  options: {
    env: { type: "string" },
    data: { type: "string" },
    "risk-config": { type: "string" },
    "planner-config": { type: "string" },
    "llm-config": { type: "string" },
    "schedule-config": { type: "string" },
    "max-order-cents": { type: "string" },
    fixtures: { type: "string" },
    "arm-real-orders": { type: "boolean" },
    ibkr: { type: "boolean" },
    "ibkr-recordings": { type: "string" },
  },
});
const ibkr = values.ibkr === true;
const hasPath = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
if ((values["ibkr-recordings"] !== undefined && (!ibkr || !hasPath(values["ibkr-recordings"]) || !hasPath(values.data))) ||
    (ibkr && ((values.data !== undefined && !hasPath(values.data)) || values.env !== undefined || values.fixtures !== undefined || values["arm-real-orders"]))) {
  console.error("Start IBKR with --ibkr --ibkr-recordings <folder> --data <scratch folder>, without eToro or Real arming flags.");
  process.exit(1);
}
const panelUrl = pathToFileURL(path.join(panelDir, ibkr ? "ibkr.html" : "panel.html")).href;
const environment = parseEnvironment(values.env);
const defaults = ENVIRONMENT_DEFAULTS[environment];
// The Real and IBKR windows can run beside Demo without sharing its single-instance lock or profile.
const demoProfile = app.getPath("userData");
if (ibkr || environment === "real") app.setPath("userData", `${demoProfile}-${ibkr ? "ibkr" : "real"}`);

// Run from the repository, dist sits in desktop inside it, and the app reads the repository's config and
// data as npm start does. Installed, it has no repository: it keeps its own in its user data folder
// (%APPDATA%\agent-trader), starting from the config files it was built with.
const home = app.isPackaged ? app.getPath("userData") : path.resolve(import.meta.dirname, "..", "..");
const CONFIG_FILES = ["risk.json", "risk-real.json", "planner.json", "llm.json", "schedule.json", "schedule-real.json",
  ...(ibkr ? ["risk-ibkr-real.json"] : [])];
if (app.isPackaged) {
  fs.mkdirSync(path.join(home, "config"), { recursive: true });
  // A file already there is the person's own, edited by hand or by the Models or Schedule screen, and is kept.
  for (const file of CONFIG_FILES) {
    try {
      fs.copyFileSync(path.join(import.meta.dirname, "config", file), path.join(home, "config", file), fs.constants.COPYFILE_EXCL);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

const from = process.env.INIT_CWD ?? process.cwd();
const given = (name: keyof typeof values, fallback: string) => path.resolve(from, typeof values[name] === "string" ? values[name] : fallback);
const liveData = path.join(home, defaults.dataDir);
const engineArgs = [
  "--env", environment,
  "--data", given("data", liveData),
  "--risk-config", given("risk-config", path.join(home, defaults.riskConfig)),
  "--planner-config", given("planner-config", path.join(home, "config", "planner.json")),
  "--llm-config", given("llm-config", path.join(home, "config", "llm.json")),
  "--schedule-config", given("schedule-config", path.join(home, defaults.scheduleConfig)),
  // A bare --max-order-cents parses as true here; it goes through too, so the engine refuses it as npm start does.
  ...(values["max-order-cents"] !== undefined ? ["--max-order-cents", String(values["max-order-cents"])] : []),
  ...(typeof values.fixtures === "string" ? ["--fixtures", given("fixtures", "")] : []),
  ...(values["arm-real-orders"] === true ? ["--arm-real-orders"] : []),
];
// Recorded runs write their stores into the folder they are given, so they never use the live one.
if (typeof values.fixtures === "string" && engineArgs[3] === liveData) {
  console.error(`--fixtures requires an explicit --data folder other than ${liveData}`);
  process.exit(1);
}

// Resolve an existing ancestor so a symlink into an engine’s default folder is not a scratch folder.
function canonical(folder: string): string {
  try { return fs.realpathSync.native(folder); }
  catch (error) {
    const parent = path.dirname(folder);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === folder) throw error;
    return path.join(canonical(parent), path.basename(folder));
  }
}
const ibkrData = given("data", path.join(home, "data-ibkr-desktop-recorded"));
if (ibkr) {
  try {
    const target = canonical(ibkrData);
    for (const root of new Set([home, from, demoProfile, `${demoProfile}-real`])) {
      for (const store of ["data", "data-real", "data-ibkr", "data-ibkr-real"]) {
        const relative = path.relative(canonical(path.join(root, store)), target);
        if (!relative || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))) {
          throw new Error("Choose a scratch folder outside the default engine data folders.");
        }
      }
    }
  } catch (error) {
    console.error(`IBKR replay data folder refused: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
const ibkrArgs = ["--data", ibkrData, "--config", path.join(home, "config"),
  ...(values["ibkr-recordings"] !== undefined ? ["--recordings", given("ibkr-recordings", "")] : [])];
let window: BrowserWindow | null = null;

const watchdogStore = watchdogFiles(ibkr ? ibkrData : engineArgs[3]);
const watchdogLog = (line: string) => {
  try {
    watchdogStore.log(line);
  } catch (error) {
    console.error(`${watchdogStore.logPath} cannot be written: ${error instanceof Error ? error.message : String(error)}`);
  }
};
const requests = createRequests({
  fork: (halt, awaitPanel) => utilityProcess.fork(path.join(import.meta.dirname, ibkr ? "ibkr-worker.mjs" : "engine-worker.mjs"),
    ibkr ? ibkrArgs : [...engineArgs, ...(halt ? ["--halt-on-start"] : []), ...(awaitPanel ? ["--await-panel"] : [])],
    { serviceName: ibkr ? "agent-trader IBKR engines" : "agent-trader engine", cwd: home, stdio: "inherit" }) as EngineProcess,
  quit: () => app.quit(),
  haltOwedPath: watchdogStore.haltOwedPath,
  acknowledgeHaltOnReady: !ibkr,
  watchdog: {
    monotonic: () => performance.now(),
    londonDay,
    inSession: inEngineSession,
    log: watchdogLog,
    halt: (reason) => watchdogStore.halt(reason),
    keptRestarts: () => watchdogStore.keptRestarts(),
    keepRestarts: (ago) => watchdogStore.keepRestarts(ago),
    alert(label, restart, halted) {
      // Windows shows a notification only for an app id a Start menu shortcut registers. The installer
      // registers the packaged app's; run from the repository, the app has none, so its notification is
      // npm start's, shown under Windows PowerShell's registered id.
      if (process.platform === "win32" && !app.isPackaged) {
        notifyRestart(restartNotice(label, restart, halted), watchdogLog);
        return;
      }
      if (!Notification.isSupported()) {
        watchdogLog("This computer shows no notifications; the restart goes ahead without one.");
        return;
      }
      const notification = new Notification({ ...restartNotice(label, restart, halted), urgency: "critical" });
      notification.on("failed", (_event, error) => watchdogLog(`The restart notification failed: ${error}`));
      notification.show();
    },
    forceKill(child) {
      if (child.pid === undefined) return;
      try {
        process.kill(child.pid, "SIGKILL");
      } catch (error) {
        // Already gone between the check and the kill.
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    },
  },
});
setInterval(() => {
  requests.check().catch((error: unknown) => watchdogLog(`The watchdog check failed: ${error instanceof Error ? error.message : String(error)}`));
}, CHECK_EVERY_MS).unref();

function isFromPanel(event: Electron.IpcMainInvokeEvent): boolean {
  const frame = event.senderFrame;
  return event.sender === window?.webContents && frame !== null && frame.parent === null && frame.url === panelUrl;
}

function isPanelFile(url: string): boolean {
  if (!url.startsWith("file:")) return false;
  const relative = path.relative(panelDir, fileURLToPath(url));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function createWindow(): void {
  window = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 760,
    minHeight: 560,
    // The panel's own window colour, so the window shows no other colour before the page paints.
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#111113" : "#ffffff",
    title: ibkr ? "agent-trader · IBKR engines" : environment === "real" ? "agent-trader Real" : "agent-trader",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(import.meta.dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  // The chart's TradingView attribution is a link; it stays visible, and like every other link it opens nothing.
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  // The page's own <title> would replace the window's; the window keeps the app's name.
  window.on("page-title-updated", (event) => event.preventDefault());
  window.on("closed", () => { window = null; });
  void window.loadURL(panelUrl);
}

// The installer's Start menu shortcut carries this app id, which Windows needs to show the app's notifications.
if (process.platform === "win32" && app.isPackaged) app.setAppUserModelId("dev.agent-trader.desktop");

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.whenReady().then(() => {
    // Chromium fetches a dictionary even for a blank window. Only the disposable Linux test profile opts out.
    if (process.platform === "linux" && process.env.PLATFORM_PROBE && app.commandLine.hasSwitch("user-data-dir")) {
      session.defaultSession.setSpellCheckerLanguages([]);
    }
    // The engine can load alongside the window, but trading must wait until the panel can send HALT.
    void requests.request("trader.prewarm", {});
    // The panel needs only its own files; nothing else loads, so the page stays offline.
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !isPanelFile(details.url) }));
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    ipcMain.handle("trader:request", (event, name: unknown, input: unknown) => {
      if (!isFromPanel(event)) return { ok: false, message: "Unknown sender" };
      if (ibkr && name !== "ibkr.state" && name !== "ibkr.action") return { ok: false, message: "Unknown IBKR request" };
      const target = ibkr && name === "ibkr.action" ? ibkrHaltTarget(input) : null;
      if (target) {
        const marker = path.join(ibkrData, ibkrHaltMarker(target));
        try {
          fs.mkdirSync(ibkrData, { recursive: true });
          try { fs.writeFileSync(marker, "HALT is owed until this engine keeps it.\n", { flag: "wx" }); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            fs.statSync(marker);
          }
        } catch (error) {
          void requests.request(name, input);
          return { ok: false, message: `HALT was sent but could not be kept before the engine answers: ${error instanceof Error ? error.message : String(error)}` };
        }
      }
      return requests.request(name, input);
    });
    createWindow();
  });
  // Closing the window ends the app, and with it the engine: nothing keeps trading in the background.
  app.on("window-all-closed", () => app.quit());
  app.on("before-quit", (event) => {
    if (requests.beginQuit()) event.preventDefault();
  });
  app.on("will-quit", () => requests.stop());
}
