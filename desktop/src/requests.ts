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
// createRequests does. fork starts the engine; quit is asked for again once the last request a quit
// waits on has answered. The engine watchdog starts the engine again when its heartbeat goes missing.
export function createRequests(options: { fork: () => EngineProcess; quit: () => void; watchdog: WatchdogSetup }) {
  let quitting = false;
  // Opening the window is a person's start: the panel's first request starts the engine.
  let opened = false;
  let nextId = 1;
  const pending = new Map<number, (answer: Answer) => void>();
  let label = "Demo";

  function settle(id: number, answer: Answer): void {
    pending.get(id)?.(answer);
    pending.delete(id);
    if (quitting && !pending.size) options.quit();
  }

  type Engine = EngineHandle & { child: EngineProcess };
  const watchdog = createWatchdog<Engine>({
    ...options.watchdog,
    launch() {
      const child = options.fork();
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
          label = message.label;
          watchdog.ready(engine, message.at);
        } else if (message.type === "beat") watchdog.beat(engine, message.at);
        else watchdog.stopping(engine);
      });
      child.on("exit", (code) => {
        exited = true;
        watchdog.exit(engine, code);
        reaped();
        for (const id of [...pending.keys()]) settle(id, { ok: false, message: `The agent-trader engine stopped (exit code ${code}).` });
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
      let worker = watchdog.engine?.child ?? null;
      let asked = name;
      if (!worker && watchdog.phase === "restarting") return Promise.resolve({ ok: false, message: "The agent-trader engine is being restarted by its watchdog." });
      if (!worker && (!opened || STARTS_ENGINE.has(name))) {
        worker = watchdog.start().child;
        // A newly started engine is already the restart asked for.
        if (name === "trader.restart") asked = "trader.state";
      } else if (worker && name === "trader.restart") watchdog.restartedByPerson();
      opened = true;
      if (!worker) return Promise.resolve({ ok: false, message: "The agent-trader engine is stopped. Try again starts it." });
      const id = nextId++;
      const answer = new Promise<Answer>((resolve) => pending.set(id, resolve));
      worker.postMessage({ id, name: asked, input });
      return answer;
    },
    // Killing the engine mid-order could leave an intent half recorded, so a quit asks a running engine
    // to stop: its loop stops, every tick, reconcile and planner call already running finishes, the
    // stores close and data/engine.lock is let go. The quit waits for that answer and for every request
    // already sent; the watchdog starts nothing from then on. Answers whether the quit must wait.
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
