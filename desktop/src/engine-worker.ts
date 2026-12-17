// The engine process: runs the same trading service npm start runs, built through src/loop/runtime.ts,
// and answers the panel's requests. Electron starts it as a utility process, so the window stays
// responsive while a tick, reconcile or planner call runs.
import { existsSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { createRuntime, type Runtime } from "../../src/loop/runtime.ts";
import { answerPlannerTimeUpdate, plannerTimeUpdateOffered, readRouteSettings, saveRouteSettings, type PlannerTimeAnswer, type RouteEdit } from "../../src/loop/route-settings.ts";
import { planningTime } from "../../src/planner/scheduler.ts";
import { createDashboardServer } from "../../src/loop/dashboard.ts";
import { createSearch } from "./search.ts";
import { waitAtRestartGate } from "./restart-gate.ts";
import { ENVIRONMENT_DEFAULTS, parseEnvironment } from "../../src/environment.ts";
import { checkSchedule, parseScheduleConfig, PRESETS, readScheduleFile, saveScheduleConfig } from "../../src/schedule/config.ts";
import { beatEvery, type EngineMessage } from "../../src/watchdog/messages.ts";

type Message = { id: number; name: string; input: unknown };

// main.ts resolves every path before it starts this process.
const { values } = parseArgs({
  args: process.argv.slice(2),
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
    // A HALT pressed that no engine confirmed, such as one an ended engine never answered.
    "halt-on-start": { type: "boolean" },
    // The trading loop starts when the panel asks, not as soon as the engine is up.
    "await-panel": { type: "boolean" },
  },
});
const environment = parseEnvironment(values.env);
const dataDir = values.data!;
const paths = { plannerConfigPath: values["planner-config"]!, llmConfigPath: values["llm-config"]! };
const options = {
  environment,
  dataDir,
  riskConfigPath: values["risk-config"]!,
  ...paths,
  scheduleConfigPath: values["schedule-config"]!,
  // Any given value goes through, an empty one included, so createRuntime refuses what npm start refuses.
  maxOrderCents: values["max-order-cents"] !== undefined ? Number(values["max-order-cents"]) : null,
  fixturesPath: values.fixtures,
  armRealOrders: values["arm-real-orders"] === true,
  log: (line: string) => console.log(line),
};

let runtime: Runtime | null = null;
let search: ReturnType<typeof createSearch> | null = null;
const pendingSearchStarts = new Set<NodeJS.Immediate>();
// Why the engine is not running, such as another engine holding data/engine.lock or a refused config.
let refused: string | null = null;
let starting: Promise<void> | null = null;
let startedAt: string | null = null;
// A restart in progress: the old engine closing, then the new one starting.
let restarting: Promise<void> | null = null;
// The engine being closed; its stores stay open until the work it has in flight finishes.
let closingRuntime: Runtime | null = null;
// HALT pressed while no engine was up; the next engine turns its switch on before its loop starts.
let haltOnStart = values["halt-on-start"] === true;
let awaitPanel = values["await-panel"] === true;
// The Real engine's first orders are approved on its local dashboard, which checks each answer's
// Origin, CSRF token and single-use approval token; the panel only links to it.
let approvals: { url: string; close(): Promise<void> } | null = null;
// The engine's clock, the recording's on recorded answers, which the heartbeat carries to the watchdog in
// the main process; it stays the last engine's while a restart has none running.
let clock: () => number = Date.now;
const tell = (message: EngineMessage) => process.parentPort.postMessage(message);

async function serveApprovals(next: Runtime): Promise<void> {
  if (environment !== "real") return;
  const dashboard = createDashboardServer(next.service, { environment });
  const address = await dashboard.listen(ENVIRONMENT_DEFAULTS.real.port);
  approvals = { url: address.url, close: () => dashboard.close() };
}

function boot(): Promise<void> {
  starting ??= (async () => {
    try {
      const next = await createRuntime(options);
      // An engine that cannot serve its approvals or turn on a HALT it owes does not start, and lets its
      // stores, lock and approval port go, so Restart engine can start one.
      try {
        await serveApprovals(next);
        if (haltOnStart) next.service.setKillSwitch(true, "desktop");
      } catch (error) {
        const served = approvals;
        approvals = null;
        try {
          await served?.close();
        } finally {
          await next.close();
        }
        throw error;
      }
      haltOnStart = false;
      runtime = next;
      clock = next.now;
      refused = null;
      startedAt = new Date().toISOString();
      tell({ type: "ready", at: clock(), dataDir: path.resolve(dataDir), label: ENVIRONMENT_DEFAULTS[environment].label });
      // The loop runs on its own timers once its first reconcile and tick finish; requests answer meanwhile.
      search = createSearch(runtime.service.history);
      if (awaitPanel) awaitPanel = false;
      else runtime.service.start().catch((error: unknown) => { refused = error instanceof Error ? error.message : String(error) });
    } catch (error) {
      runtime = null;
      refused = error instanceof Error ? error.message : String(error);
    } finally {
      starting = null;
    }
  })();
  return starting;
}

async function shutdown(restart = false): Promise<void> {
  await starting;
  // The indexer and search read the stores, so they stop before the stores close.
  const closingSearch = search;
  search = null;
  for (const pending of pendingSearchStarts) clearImmediate(pending);
  pendingSearchStarts.clear();
  await closingSearch?.close();
  closingRuntime = runtime;
  runtime = null;
  const closingApprovals = approvals;
  approvals = null;
  try {
    // A recorded restart, not a quit, may be held here by its test; the old engine closes even if the hold fails.
    if (restart && options.fixturesPath && closingRuntime) await waitAtRestartGate(dataDir);
  } finally {
    try {
      await closingApprovals?.close();
      await closingRuntime?.close();
    } finally {
      closingRuntime = null;
    }
  }
}

async function engine(): Promise<Runtime> {
  await restarting;
  await starting;
  if (!runtime) throw new Error(refused ?? "The engine is stopped.");
  return runtime;
}

async function state() {
  const { service, broker, lock } = await engine();
  const snapshot = service.getState();
  return {
    ...snapshot,
    engine: {
      pid: process.pid,
      environment,
      approvalsUrl: approvals?.url ?? null,
      dataDir,
      lockPath: lock.path,
      venue: broker.venue,
      recorded: Boolean(options.fixturesPath),
      // The service's own arming, so the panel shows what the engine does, recorded or live.
      realOrdersArmed: snapshot.real?.ordersArmed === true,
      startedAt,
      haltFile: existsSync(path.join(dataDir, "HALT")),
    },
  };
}

const ASOF_ALL = "9999-12-31T23:59:59.999Z";

const handlers: Record<string, (input: unknown) => unknown> = {
  "trader.prewarm": () => true,
  "trader.state": state,
  async "trader.start"() {
    const { service } = await engine();
    const started = service.start().catch((error: unknown) => {
      refused = error instanceof Error ? error.message : String(error);
      throw error;
    });
    // The first tick can finish without a valuation, or keep working after the positions are ready.
    await Promise.race([service.accountValued, started]);
    return state();
  },
  "trader.search"(input) {
    if (!search || restarting) throw new Error("History is unavailable.");
    return search.read(input);
  },
  "trader.plan.approve"(input) {
    const { market, id } = (input ?? {}) as { market?: unknown; id?: unknown };
    if (!runtime || restarting || (market !== "uk" && market !== "us") || typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) {
      throw new Error("The displayed plan is unavailable. Refresh Plans before approving.");
    }
    if (!runtime.service.approveSessionPlan(market, id)) throw new Error("The plan changed or its approval window has closed.");
    return state();
  },
  // HALT never waits for a restart. On the closing engine it also stops the orders its last tick
  // would still send, and its risk store keeps the switch for the next engine; the next engine sets
  // it again before its loop starts, in case the old stores had already closed.
  async "trader.halt"() {
    if (!runtime) {
      haltOnStart = true;
      try { closingRuntime?.service.setKillSwitch(true, "desktop"); } catch { /* stores closed: haltOnStart carries it */ }
    } else {
      runtime.service.setKillSwitch(true, "desktop");
    }
    return state();
  },
  // Stopping stays one click; resuming needs the word typed, and the HALT file always wins.
  async "trader.resume"(input) {
    const { service, haltFile } = await engine();
    if ((input as { confirm?: unknown } | null)?.confirm !== "RESUME") throw new Error("Type RESUME to turn trading back on.");
    if (existsSync(haltFile)) {
      service.noteDashboardRefusal("resume", `halt file ${haltFile} exists`);
      throw new Error(`Resume refused: the halt file ${haltFile} exists. Delete it first.`);
    }
    service.setKillSwitch(false, "desktop");
    if (service.riskEngine.flatten().on) service.setFlatten(false, "desktop");
    return state();
  },
  // Flatten closes through the same orders it would block while HALT freezes every order, so it waits
  // for HALT to be off. It turns the service's flatten mode on and runs a tick so the closes go out now.
  async "trader.flatten"() {
    const { service } = await engine();
    if (service.riskEngine.killSwitch().on) throw new Error("Flatten is off while HALT is on: HALT freezes every order, closes included.");
    service.setFlatten(true, "desktop");
    await service.tick();
    return state();
  },
  async "trader.tick"() {
    await (await engine()).service.tick();
    return state();
  },
  "trader.config": () => readRouteSettings(paths),
  async "trader.routes.save"(input) {
    const saved = saveRouteSettings(paths, input as RouteEdit);
    return { ...readRouteSettings(paths), changed: saved.changed.map((file) => path.basename(file)) };
  },
  // Whether planner.json still holds the old 14:00 London US planning time, unanswered.
  "trader.planner.time"() {
    return { offered: plannerTimeUpdateOffered(paths.plannerConfigPath) };
  },
  // usTime is the US planning time planner.json now holds, as trader.plans.times reads it once an engine
  // has started from it. The answer is what was saved and nothing read after it, so a saved update is
  // answered as saved and the panel asks for the restart that applies it.
  "trader.planner.time.answer"(input) {
    const saved = answerPlannerTimeUpdate(paths.plannerConfigPath, (input as { answer?: unknown } | null)?.answer as PlannerTimeAnswer);
    return {
      changed: saved.changed.map((file) => path.basename(file)),
      usTime: planningTime(saved.schedule, "US"),
      answerError: saved.answerError,
    };
  },
  // The schedule file as saved, which may differ from the running engine's until a restart, with its
  // check: reading, next runs, warnings, and errors for a file the engine would refuse.
  "trader.schedule"() {
    const saved = readScheduleFile(options.scheduleConfigPath);
    return { file: path.basename(options.scheduleConfigPath), presets: PRESETS, ...saved, review: saved.schedule ? checkSchedule(saved.schedule, new Date()) : null };
  },
  // Checks a schedule being edited without saving it.
  "trader.schedule.check"(input) {
    let schedule;
    try { schedule = parseScheduleConfig(input); } catch (error) {
      return { errors: [error instanceof Error ? error.message : String(error)], warnings: [], reading: "", nextRuns: [], mostPerDay: 0 };
    }
    return checkSchedule(schedule, new Date());
  },
  // Saves only a schedule the check accepts; it applies when the engine starts again.
  "trader.schedule.save"(input) {
    const saved = saveScheduleConfig(options.scheduleConfigPath, input);
    return { file: path.basename(options.scheduleConfigPath), presets: PRESETS, schedule: saved.schedule, error: null, review: saved.review };
  },
  // A saved route applies when the engine starts again: the loop stops, its work in flight finishes,
  // the stores close and the lock is let go before the new engine takes it.
  async "trader.restart"() {
    restarting ??= (async () => {
      try {
        await shutdown(true);
        await boot();
      } finally {
        restarting = null;
      }
    })();
    await restarting;
    return state();
  },
  // Five-minute bars of one watched stock as stored, with its fills and Jev chart screens.
  // Fills are matched on their instrument, since a close can outlive the position that named the stock.
  async "trader.chart"(input) {
    const { service, broker, marketStore } = await engine();
    const symbol = String((input as { symbol?: unknown } | null)?.symbol ?? "");
    const id = marketStore.instrumentId(symbol);
    const bars = id === null ? [] : marketStore.candles(id, "FiveMinutes", ASOF_ALL, 300);
    const instrument = id === null ? null : broker.key(id);
    const { fills, chartScreens } = service.chartData();
    return {
      symbol,
      bars: bars.map((bar) => ({ time: bar.fromDate, open: bar.open, high: bar.high, low: bar.low, close: bar.close })),
      fills: fills.filter((fill) => instrument !== null && fill.instrument === instrument).map((fill) => ({ kind: fill.kind, price: fill.price, executedAt: fill.executedAt })),
      jev: chartScreens.filter((screen) => screen.symbol === symbol).map((screen) => ({ screenedAt: screen.screenedAt, entryMatch: screen.entryMatch, invalidated: screen.invalidated })),
    };
  },
  // A quit during a restart waits for the restart, then stops the engine it started, so that engine's
  // work in flight finishes too rather than being cut off when the app exits.
  async "trader.stop"() {
    try {
      await restarting;
      await shutdown();
      return true;
    } finally {
      // The watchdog still needs beats while a restart or a slow final tick drains.
      stopHeartbeat();
    }
  },
};

const stopHeartbeat = beatEvery(tell, () => clock());
void boot();

// Requests are awaited so a slow tick does not hold the others, such as HALT.
process.parentPort.on("message", async ({ data }: { data: Message }) => {
  const { id, name, input } = data;
  try {
    if (!Object.hasOwn(handlers, name)) throw new Error(`Unknown agent-trader request: ${name}`);
    process.parentPort.postMessage({ id, ok: true, value: await handlers[name](input) });
    if (name === "trader.state" && search) {
      const { start } = search;
      const pending = setImmediate(() => {
        pendingSearchStarts.delete(pending);
        start();
      });
      pendingSearchStarts.add(pending);
    }
  } catch (error) {
    process.parentPort.postMessage({ id, ok: false, message: error instanceof Error ? error.message : String(error) });
  }
});
