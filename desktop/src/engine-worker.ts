// The engine process: runs the same trading service npm start runs, built through src/loop/runtime.ts,
// and answers the panel's requests. Electron starts it as a utility process, so the window stays
// responsive while a tick, reconcile or planner call runs.
import { existsSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { createRuntime, type Runtime } from "../../src/loop/runtime.ts";
import { readRouteSettings, saveRouteSettings, type RouteEdit } from "../../src/loop/route-settings.ts";

type Message = { id: number; name: string; input: unknown };

// main.ts resolves every path before it starts this process.
const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    data: { type: "string" },
    "risk-config": { type: "string" },
    "planner-config": { type: "string" },
    "llm-config": { type: "string" },
    "max-order-cents": { type: "string" },
    fixtures: { type: "string" },
  },
});
const dataDir = values.data!;
const paths = { plannerConfigPath: values["planner-config"]!, llmConfigPath: values["llm-config"]! };
const options = {
  dataDir,
  riskConfigPath: values["risk-config"]!,
  ...paths,
  maxOrderCents: values["max-order-cents"] ? Number(values["max-order-cents"]) : null,
  fixturesPath: values.fixtures,
  log: (line: string) => console.log(line),
};

let runtime: Runtime | null = null;
// Why the engine is not running, such as another engine holding data/engine.lock or a refused config.
let refused: string | null = null;
let starting: Promise<void> | null = null;
let startedAt: string | null = null;

function boot(): Promise<void> {
  starting ??= (async () => {
    try {
      runtime = await createRuntime(options);
      refused = null;
      startedAt = new Date().toISOString();
      // The loop runs on its own timers once its first reconcile and tick finish; requests answer meanwhile.
      runtime.service.start().catch((error: unknown) => { refused = error instanceof Error ? error.message : String(error) });
    } catch (error) {
      runtime = null;
      refused = error instanceof Error ? error.message : String(error);
    } finally {
      starting = null;
    }
  })();
  return starting;
}

async function shutdown(): Promise<void> {
  await starting;
  const closing = runtime;
  runtime = null;
  await closing?.close();
}

async function engine(): Promise<Runtime> {
  await starting;
  if (!runtime) throw new Error(refused ?? "The engine is stopped.");
  return runtime;
}

async function state() {
  const { service, broker, lock } = await engine();
  return {
    ...service.getState(),
    engine: {
      pid: process.pid,
      dataDir,
      lockPath: lock.path,
      venue: broker.venue,
      recorded: Boolean(options.fixturesPath),
      startedAt,
      haltFile: existsSync(path.join(dataDir, "HALT")),
    },
  };
}

const ASOF_ALL = "9999-12-31T23:59:59.999Z";

const handlers: Record<string, (input: unknown) => unknown> = {
  "trader.state": state,
  async "trader.halt"() {
    (await engine()).service.setKillSwitch(true, "desktop");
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
    if (service.getState().flatten.on) service.setFlatten(false, "desktop");
    return state();
  },
  // Flatten closes through the same orders it would block while HALT freezes every order, so it waits
  // for HALT to be off. It turns the service's flatten mode on and runs a tick so the closes go out now.
  async "trader.flatten"() {
    const { service } = await engine();
    if (service.getState().killSwitch.on) throw new Error("Flatten is off while HALT is on: HALT freezes every order, closes included.");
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
  // A saved route applies when the engine starts again: the loop stops, its work in flight finishes,
  // the stores close and the lock is let go before the new engine takes it.
  async "trader.restart"() {
    await shutdown();
    await boot();
    return state();
  },
  // Five-minute bars of one watched stock as stored, with its fills and Jev chart screens.
  // Fills are matched on their instrument, since a close of a position the app did not open carries no symbol.
  async "trader.chart"(input) {
    const { service, broker, marketStore } = await engine();
    const symbol = String((input as { symbol?: unknown } | null)?.symbol ?? "");
    const id = marketStore.instrumentId(symbol);
    const bars = id === null ? [] : marketStore.candles(id, "FiveMinutes", ASOF_ALL, 300);
    const instrument = id === null ? null : broker.key(id);
    const now = service.getState();
    return {
      symbol,
      bars: bars.map((bar) => ({ time: bar.fromDate, open: bar.open, high: bar.high, low: bar.low, close: bar.close })),
      fills: now.orders.fills.filter((fill) => instrument !== null && fill.instrument === instrument).map((fill) => ({ kind: fill.kind, price: fill.price, executedAt: fill.executedAt })),
      jev: now.jev.chartScreens.filter((screen) => screen.symbol === symbol).map((screen) => ({ screenedAt: screen.screenedAt, entryMatch: screen.entryMatch, invalidated: screen.invalidated })),
    };
  },
  async "trader.stop"() {
    await shutdown();
    return true;
  },
};

void boot();

// Requests are awaited so a slow tick does not hold the others, such as HALT.
process.parentPort.on("message", async ({ data }: { data: Message }) => {
  const { id, name, input } = data;
  try {
    if (!Object.hasOwn(handlers, name)) throw new Error(`Unknown agent-trader request: ${name}`);
    process.parentPort.postMessage({ id, ok: true, value: await handlers[name](input) });
  } catch (error) {
    process.parentPort.postMessage({ id, ok: false, message: error instanceof Error ? error.message : String(error) });
  }
});
