import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { createGatewayStandIn } from "../../src/broker/adapters/ibkr/gateway-stand-in.ts";
import { createIbkrLiveLoop } from "../../src/broker/adapters/ibkr/live-loop.ts";
import { createIbkrPaperRuntime } from "../../src/broker/adapters/ibkr/paper-runtime.ts";
import { isLiveAccountId, isPaperAccountId } from "../../src/broker/adapters/ibkr/paper-session.ts";
import { createSessionSupervisor } from "../../src/broker/adapters/ibkr/session-supervisor.ts";
import { nameOrders } from "../../src/loop/order-symbols.ts";
import { loadLlmConfig } from "../../src/llm/config.ts";
import { loadPlannerConfig } from "../../src/planner/config.ts";
import { emptyUsage, parseSessionPlan } from "../../src/planner/schema.ts";
import { londonDate } from "../../src/risk/store.ts";
import { marketOfSymbol } from "../../src/watchlist.ts";
import { loadScheduleConfig } from "../../src/schedule/config.ts";
import type { DashboardState, TradingService } from "../../src/loop/service.ts";
import { stuckReason } from "../../src/orders/journal.ts";
import { watchdogFiles } from "../../src/watchdog/local.ts";
import { beatEvery, type EngineMessage } from "../../src/watchdog/messages.ts";
import { dispatchIbkr, ibkrHaltMarker, IBKR_MODES, type IbkrMode } from "./ibkr-requests.ts";

const { values } = parseArgs({ options: {
  data: { type: "string" }, config: { type: "string" }, recordings: { type: "string" },
} });
const data = values.data!;
const config = (file: string) => path.join(values.config!, file);

interface GatewayRecording {
  account: string;
  // null records a refused connection, not a Gateway password or sign-in action.
  managedAccounts: string | null;
  at?: string;
  sessionPlans?: { symbols: string[]; draft?: { market: "uk" | "us"; output: unknown } };
  gateway: NonNullable<Parameters<typeof createGatewayStandIn>[0]>;
}

function readRecording(directory: string, mode: IbkrMode): GatewayRecording {
  const value = JSON.parse(readFileSync(path.join(directory, `${mode}.json`), "utf8")) as GatewayRecording | null;
  const validAccount = mode === "paper" ? isPaperAccountId : isLiveAccountId;
  if (!value || !validAccount(value.account) || (value.managedAccounts !== null && typeof value.managedAccounts !== "string") ||
      !value.gateway || typeof value.gateway !== "object" || Array.isArray(value.gateway) ||
      (value.at !== undefined && (typeof value.at !== "string" || !Number.isFinite(Date.parse(value.at))))) {
    throw new Error(`IBKR ${mode} recording is invalid.`);
  }
  const plans = value.sessionPlans;
  if (plans !== undefined && (mode !== "live" || !plans || typeof plans !== "object" || !value.at ||
      !Array.isArray(plans.symbols) || plans.symbols.length === 0 || plans.symbols.length > 25 ||
      !plans.symbols.every(symbol => typeof symbol === "string" && /^[A-Z][A-Z0-9]{0,9}(?:\.L)?$/.test(symbol)) ||
      new Set(plans.symbols).size !== plans.symbols.length ||
      (plans.draft !== undefined && (!plans.draft || !["uk", "us"].includes(plans.draft.market) || plans.draft.output == null)))) {
    throw new Error("IBKR Live session-plan recording is invalid.");
  }
  return value;
}

type Running = {
  haltFile: string;
  risk: Pick<TradingService["riskEngine"], "killSwitch" | "flatten">;
  setKillSwitch: TradingService["setKillSwitch"];
  setFlatten: TradingService["setFlatten"];
  tick(): Promise<void>;
  close(): Promise<void>;
  read(): NonNullable<IbkrCard["engine"]>;
  decideApproval?: TradingService["decideApproval"];
  approveSessionPlan?: TradingService["approveSessionPlan"];
};
export type IbkrCard = {
  available: boolean;
  engine: null | {
    session: ReturnType<ReturnType<typeof createSessionSupervisor>["status"]>;
    status: Pick<DashboardState["status"], "lastError">;
    killSwitch: DashboardState["killSwitch"];
    flatten: DashboardState["flatten"];
    orders: Pick<DashboardState["orders"], "recentIntents" | "fills"> & {
      unresolved: (DashboardState["orders"]["unresolved"][number] & { holdReason: string | null })[];
    };
    older: Pick<DashboardState["older"], "orders" | "fills">;
    plans?: DashboardState["plans"];
    aiPausedFor?: DashboardState["aiPausedFor"];
    lastLoopError?: DashboardState["lastLoopError"];
    real: null | Pick<NonNullable<DashboardState["real"]>, "ordersArmed" | "approvalsLeft" | "approvals" | "recentApprovals">;
  };
};

const problem = (error: unknown) => error instanceof Error ? error.message : String(error);
let stopping = false;

function engineCard(mode: IbkrMode) {
  const accountRecording = values.recordings;
  const marker = path.join(data, ibkrHaltMarker(mode));
  const { haltPath, haltOwedPath } = watchdogFiles(data);
  const additionalHaltFiles = [haltPath, haltOwedPath, marker];
  const haltPathExists = (file: string) => {
    try { statSync(file); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  };
  function keepHalt(runtime: Running) {
    // A crash before this write leaves the main process’s marker for the next engine of this mode.
    runtime.setKillSwitch(true, "desktop");
    rmSync(marker, { force: true });
  }
  const available = Boolean(accountRecording && existsSync(path.join(accountRecording, `${mode}.json`)));
  let runtime: Running | null = null;
  let booting: Promise<void> | null = null;
  const active = () => {
    if (!runtime || stopping) throw new Error(`IBKR ${mode} is stopped.`);
    return runtime;
  };

  async function boot(armed: boolean) {
    if (!accountRecording || !available) throw new Error(`No IBKR ${mode} recording is configured.`);
    const recording = readRecording(accountRecording, mode);
    const folder = path.join(data, `ibkr-${mode}-${recording.account}`);
    const recordedTime = recording.at === undefined ? null : Date.parse(recording.at);
    const start = performance.now();
    let pacedTime = 0;
    // Replayed approvals age while the operator reads them; scripted waits need no wall-clock delay.
    const clock = recordedTime === null ? undefined : {
      now: () => recordedTime + Math.floor(performance.now() - start) + pacedTime,
      async sleep(ms: number) { pacedTime += ms; },
    };
    const standIn = createGatewayStandIn(recording.gateway);
    const supervisor = createSessionSupervisor({
      expectedAccount: recording.account,
      transport: {
        connect() {
          const accounts = recording.managedAccounts;
          if (accounts === null) throw new Error("The recording has no signed-in Gateway session.");
          // The same managed-accounts reply feeds the engine and supervisor as in the SDK connection.
          standIn.managedAccounts(accounts);
          supervisor.onManagedAccounts(accounts);
        },
        disconnect: standIn.disconnect,
      },
    });
    const common = { dataDir: folder, account: recording.account, gateway: standIn.gateway, supervisor, clock, additionalHaltFiles };
    const haltFile = path.join(folder, "HALT");
    const holds = (orders: DashboardState["orders"]["unresolved"]) => orders.map(row => ({
      ...row, holdReason: stuckReason(row, mode === "paper" ? "ibkr-recorded" : "ibkr-real-recorded"),
    }));
    let handle: Running & { start(): void };
    if (mode === "paper") {
      const paper = createIbkrPaperRuntime({ ...common, clientId: 3, baseCurrency: "USD", riskConfigPath: config("risk.json"),
        now: clock ? () => new Date(clock.now()) : undefined });
      // Paper's offline reconciler has no order entry point in the desktop. These are its recorded stores.
      const { journal, risk } = paper.engine.standIn!;
      let tickError: string | null = null;
      handle = { haltFile, risk, setKillSwitch: (on, reason = "desktop") => risk.setKillSwitch(on, reason),
        setFlatten: (on, reason = "desktop") => risk.setFlatten(on, reason), tick: paper.tick, close: paper.stop,
        start() { paper.start(); void paper.tick().catch((error: unknown) => { tickError = problem(error); }); },
        read() {
          const recent = journal.recent(41), fills = journal.fills(41);
          const orders = nameOrders(recent.slice(0, 40), journal.unresolved(), fills.slice(0, 40), [], new Map(), journal);
          return { status: { lastError: tickError ?? paper.status().error }, session: supervisor.status(), killSwitch: risk.killSwitch(), flatten: risk.flatten(),
            orders: { ...orders, unresolved: holds(orders.unresolved) }, older: { orders: recent.length > 40, fills: fills.length > 40 }, real: null };
        } };
    } else {
      const sessionPlans = recording.sessionPlans;
      const recordedDraft = sessionPlans?.draft;
      const stocks = sessionPlans?.symbols.map(symbol => ({ symbol, market: marketOfSymbol(symbol) }));
      const runLivePlanner: NonNullable<Parameters<typeof createIbkrLiveLoop>[0]["runLivePlanner"]> | undefined = !sessionPlans ? undefined
        : recordedDraft ? async ({ market, trigger, now, perStockPct }) => {
          if (market !== recordedDraft.market) throw new Error("The recording has no draft for this market.");
          const at = now();
          return { ...parseSessionPlan(recordedDraft.output, { date: londonDate(at), market, trigger, generatedAt: at.toISOString(),
            mode: "providers", symbols: sessionPlans.symbols.filter(symbol => marketOfSymbol(symbol).toLowerCase() === market), usage: emptyUsage() },
            { perStockPct }), liveCodexDraft: randomUUID() };
        } : async input => (await import("../../src/planner/live-codex.ts")).draftLiveCodexPlan(input);
      const live = await createIbkrLiveLoop({ ...common, clientId: 4, armRealOrders: armed, riskConfigPath: config("risk-ibkr-real.json"),
        plannerConfigPath: config("planner.json"), stocks,
        liveBuySource: sessionPlans ? "approved-plan" : "signed-strategy", runLivePlanner,
        plannerConfig: recordedDraft ? { ...loadPlannerConfig(config("planner.json")), mode: "providers" } : undefined,
        llmConfig: sessionPlans && !recordedDraft ? loadLlmConfig(config("llm.json")) : undefined, schedule: loadScheduleConfig(config("schedule-real.json")) });
      const { service } = live;
      let startError: string | null = null;
      handle = { haltFile, risk: service.riskEngine, setKillSwitch: service.setKillSwitch, setFlatten: service.setFlatten,
        async tick() {
          // A tick already past its Flatten gate is not the requested Flatten check.
          await service.flush();
          if (!stopping && supervisor.status().state === "ready") await service.tick();
        }, close: live.close, decideApproval: live.ordersArmed ? service.decideApproval : undefined,
        approveSessionPlan: sessionPlans ? service.approveSessionPlan : undefined,
        start() { void service.start().catch((error: unknown) => { startError = problem(error); }); },
        read() {
          const { status, orders, older, killSwitch, flatten, real, plans, aiPausedFor, lastLoopError } = service.getState();
          return { status: { lastError: startError ?? status.lastError }, session: supervisor.status(), killSwitch, flatten,
            orders: { recentIntents: orders.recentIntents, fills: orders.fills, unresolved: holds(orders.unresolved) },
            older: { orders: older.orders, fills: older.fills },
            ...(sessionPlans ? { plans, aiPausedFor, lastLoopError } : {}),
            real: real && { ordersArmed: real.ordersArmed, approvalsLeft: real.approvalsLeft, approvals: real.approvals, recentApprovals: real.recentApprovals } };
        } };
    }
    try {
      if (stopping) throw new Error("IBKR engines are closing.");
      if (haltPathExists(marker)) keepHalt(handle);
      runtime = handle;
      if (mode === "live") {
        let started = false;
        // Reconfirmation owns its journal round; starting a normal loop before it finishes races that round.
        supervisor.onChange(() => {
          if (started || stopping || supervisor.status().state !== "ready") return;
          started = true;
          handle.start();
        });
      }
      supervisor.start();
      if (mode === "paper") handle.start();
    } catch (error) {
      runtime = null;
      await handle.close();
      throw error;
    }
  }

  return {
    read(): IbkrCard {
      return { available, engine: runtime?.read() ?? null };
    },
    async start(input: Record<string, unknown>) {
      if (stopping) throw new Error("IBKR engines are closing.");
      if (runtime) throw new Error(`IBKR ${mode} is already open.`);
      if (booting) throw new Error(`IBKR ${mode} is already starting.`);
      booting = boot(mode === "live" && input.confirm === "ARM RECORDED LIVE");
      try { await booting; } finally { booting = null; }
    },
    halt() { keepHalt(active()); },
    resume(input: Record<string, unknown>) {
      const service = active();
      if (input.confirm !== "RESUME") throw new Error("Type RESUME to turn trading back on.");
      const blocked = [service.haltFile, ...additionalHaltFiles].find(haltPathExists);
      if (blocked) throw new Error(`Resume refused: a HALT file is still in force (${blocked}).`);
      service.setKillSwitch(false, "desktop");
      if (service.risk.flatten().on) service.setFlatten(false, "desktop");
    },
    async flatten() {
      const service = active();
      if (service.risk.killSwitch().on) throw new Error("Flatten is off while HALT is on: HALT freezes every order, closes included.");
      service.setFlatten(true, "desktop");
      await service.tick();
    },
    approval(input: Record<string, unknown>) {
      const { id, token, approve } = input;
      if (typeof id !== "number" || !Number.isSafeInteger(id) || typeof token !== "string" || typeof approve !== "boolean") {
        throw new Error("The answer must identify one approval request.");
      }
      const service = active();
      if (!service.decideApproval) throw new Error("This engine started with orders held.");
      const result = service.decideApproval(id, token, approve, "desktop");
      if (!result.ok) throw new Error(result.reason);
    },
    "plan-approval"(input: Record<string, unknown>) {
      const { id, market } = input;
      if ((market !== "uk" && market !== "us") || typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) {
        throw new Error("The answer must identify one live session plan.");
      }
      const approve = active().approveSessionPlan;
      if (!approve?.(market, id)) throw new Error("The plan changed or its approval window has closed.");
    },
    async close() {
      await booting?.catch(() => undefined);
      const next = runtime;
      runtime = null;
      await next?.close();
    },
  };
}

const cards = { paper: engineCard("paper"), live: engineCard("live") };
const state = () => ({ paper: cards.paper.read(), live: cards.live.read() });
const send = (message: EngineMessage) => process.parentPort.postMessage(message);
let closing: Promise<void> | null = null;
function stop() {
  stopping = true;
  return closing ??= Promise.allSettled(IBKR_MODES.map(mode => cards[mode].close())).then(results => {
    for (const result of results) if (result.status === "rejected") throw result.reason;
  });
}
beatEvery(send, Date.now);
send({ type: "ready", at: Date.now(), dataDir: data, label: "IBKR recorded engines" });
process.parentPort.on("message", async ({ data: request }: { data: { id: number; name: string; input: unknown } }) => {
  const { id, name, input } = request;
  try {
    let value: unknown;
    switch (name) {
      case "trader.prewarm": value = true; break;
      case "trader.stop": await stop(); value = true; break;
      case "ibkr.state": value = state(); break;
      case "ibkr.action": await dispatchIbkr(cards, input); value = state(); break;
      default: throw new Error("Unknown IBKR desktop request.");
    }
    process.parentPort.postMessage({ id, ok: true, value });
  } catch (error) {
    process.parentPort.postMessage({ id, ok: false, message: problem(error) });
  }
});
