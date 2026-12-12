import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { engineMessage } from "../../src/watchdog/messages.ts";
import { createWatchdog, type EngineHandle, type WatchdogHost } from "../../src/watchdog/supervisor.ts";

export type Answer = { ok: true; value: unknown } | { ok: false; message: string };

// The engine process as the main process uses it; Electron's utility process is one.
export interface EngineProcess {
  readonly pid?: number;
  postMessage(message: { id: number; name: string; input: unknown }): void;
  kill(): boolean | void;
  on(event: "message", listener: (message: unknown) => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
}

// What the main process gives the engine watchdog: everything of its host but the engine process itself.
export type WatchdogSetup = Omit<WatchdogHost<EngineHandle>, "launch" | "gone" | "alert"> & {
  alert(label: string, restart: number, halted: boolean): void;
  // Ends the engine process at once, frozen or not; Electron's own kill asks it to stop, which a frozen
  // process never does.
  forceKill(child: EngineProcess): void;
};

// A person's own clicks that start the engine when none runs: Try again or Restart engine, and HALT,
// which never waits on anything. The panel's polling for the engine's state starts nothing.
const STARTS_ENGINE = new Set(["trader.restart", "trader.halt"]);

// How long a killed engine may take to be reaped before the watchdog gives up on it.
const KILL_WAIT_MS = 10_000;

// Hands the panel's requests to the engine process and decides when a quit may go ahead, as Packdeck's
// createRequests does. fork starts the engine, with HALT on before its first tick when halt is true;
// quit is asked for again once the last request a quit waits on has answered. The engine watchdog
// starts the engine again when its heartbeat goes missing. haltOwedPath is a file beside the engine's
// stores that holds a HALT no engine has confirmed yet.
export function createRequests(options: { fork: (halt: boolean) => EngineProcess; quit: () => void; watchdog: WatchdogSetup; haltOwedPath: string }) {
  let quitting = false;
  // Opening the window is a person's start: the panel's first request starts the engine.
  let opened = false;
  let nextId = 1;
  const pending = new Map<number, (answer: Answer) => void>();
  let label = "Demo";
  // HALT pressed and not yet confirmed by an engine: the next engine starts with it on. An engine that
  // ends before answering it, a HALT pressed while the watchdog restarts the engine, and a HALT that
  // starts the engine all hold before the next engine's first tick, and so does one the app was closed
  // on: the next time it opens, its first engine starts with HALT on. Once an engine has it on, its
  // store keeps it until Resume.
  let haltOwed = existsSync(options.haltOwedPath);
  const halts = new Set<number>();

  function owe(owed: boolean): void {
    haltOwed = owed;
    try {
      // A HALT pressed before the first engine made its data folder is kept too.
      if (owed) mkdirSync(path.dirname(options.haltOwedPath), { recursive: true });
      if (owed) writeFileSync(options.haltOwedPath, `HALT pressed at ${new Date().toISOString()}; no engine has confirmed it yet.\n`);
      else rmSync(options.haltOwedPath, { force: true });
    } catch (error) {
      options.watchdog.log(`HALT could not be ${owed ? "kept for" : "cleared from"} the next time the app opens: ${error instanceof Error ? error.message : String(error)}.`);
    }
  }

  function settle(id: number, answer: Answer): void {
    if (halts.delete(id) && answer.ok) owe(false);
    pending.get(id)?.(answer);
    pending.delete(id);
    if (quitting && !pending.size) options.quit();
  }

  type Engine = EngineHandle & { child: EngineProcess };
  const watchdog = createWatchdog<Engine>({
    ...options.watchdog,
    launch() {
      let halt = haltOwed;
      const child = options.fork(halt);
      let exited = false;
      let reaped = () => {};
      const exit = new Promise<void>((resolve) => { reaped = resolve; });
      const engine: Engine = {
        child,
        async kill() {
          if (!exited) options.watchdog.forceKill(child);
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([exit, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`process ${child.pid} did not exit`)), KILL_WAIT_MS); })]);
          } finally {
            clearTimeout(timer);
          }
        },
      };
      child.on("message", (value) => {
        const message = engineMessage(value);
        if (!message) {
          const answer = value as Answer & { id: number };
          settle(answer.id, answer);
        } else if (message.type === "ready") {
          // An engine started with HALT turns it on before its first ready report, and its store keeps it;
          // a HALT pressed after that report is owed until it is answered.
          if (halt) {
            halt = false;
            owe(false);
          }
          label = message.label;
          watchdog.ready(engine, message.at);
        } else if (message.type === "beat") watchdog.beat(engine, message.at);
        else watchdog.stopping(engine);
      });
      child.on("exit", (code) => {
        exited = true;
        watchdog.exit(engine, code);
        reaped();
        for (const id of [...pending.keys()]) {
          const kept = halts.has(id) ? " HALT is kept: the next engine starts with it on." : "";
          settle(id, { ok: false, message: `The agent-trader engine stopped (exit code ${code}).${kept}` });
        }
      });
      return engine;
    },
    alert(restart, halted) {
      options.watchdog.alert(label, restart, halted);
    },
    gone() {},
  });

  return {
    // The engine watchdog's check, which the main process runs every 30 seconds.
    check(): Promise<void> {
      return watchdog.check();
    },
    request(name: unknown, input: unknown): Promise<Answer> {
      if (typeof name !== "string") return Promise.resolve({ ok: false, message: "Unknown agent-trader request" });
      if (quitting) return Promise.resolve({ ok: false, message: "agent-trader is closing." });
      if (name === "trader.halt") owe(true);
      let worker = watchdog.engine?.child ?? null;
      let asked = name;
      if (!worker && watchdog.phase === "restarting") {
        return Promise.resolve({ ok: false, message: name === "trader.halt"
          ? "The agent-trader engine is being restarted by its watchdog. HALT is kept: the engine it starts has it on."
          : "The agent-trader engine is being restarted by its watchdog." });
      }
      if (!worker && (!opened || STARTS_ENGINE.has(name))) {
        worker = watchdog.start().child;
        // A newly started engine is already the restart asked for.
        if (name === "trader.restart") asked = "trader.state";
      } else if (worker && name === "trader.restart") watchdog.restartedByPerson();
      opened = true;
      if (!worker) return Promise.resolve({ ok: false, message: "The agent-trader engine is stopped. Try again starts it." });
      const id = nextId++;
      const answer = new Promise<Answer>((resolve) => pending.set(id, resolve));
      if (name === "trader.halt") halts.add(id);
      worker.postMessage({ id, name: asked, input });
      return answer;
    },
    // Killing the engine mid-order could leave an intent half recorded, so a quit asks a running engine
    // to stop: its loop stops, every tick, reconcile and planner call already running finishes, the
    // stores close and data/engine.lock is let go. The quit waits for that answer and for every request
    // already sent; the watchdog starts nothing from then on, and force-stops an engine whose heartbeat
    // is missing for 2 minutes, so a frozen engine cannot hold the quit. Answers whether the quit must wait.
    beginQuit(): boolean {
      const worker = watchdog.stop()?.child;
      if (!quitting && worker) {
        const id = nextId++;
        pending.set(id, () => undefined);
        worker.postMessage({ id, name: "trader.stop", input: {} });
      }
      quitting = true;
      return pending.size > 0;
    },
    stop(): void {
      watchdog.stop()?.child.kill();
    },
  };
}
