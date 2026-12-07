export type Answer = { ok: true; value: unknown } | { ok: false; message: string };

// The engine process as the main process uses it; Electron's utility process is one.
export interface EngineProcess {
  postMessage(message: { id: number; name: string; input: unknown }): void;
  kill(): boolean | void;
  on(event: "message", listener: (answer: Answer & { id: number }) => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
}

// Hands the panel's requests to the engine process and decides when a quit may go ahead, as Packdeck's
// createRequests does. fork starts the engine; quit is asked for again once the last request a quit
// waits on has answered.
export function createRequests(options: { fork: () => EngineProcess; quit: () => void }) {
  let worker: EngineProcess | null = null;
  let quitting = false;
  let nextId = 1;
  const pending = new Map<number, (answer: Answer) => void>();

  function settle(id: number, answer: Answer): void {
    pending.get(id)?.(answer);
    pending.delete(id);
    if (quitting && !pending.size) options.quit();
  }

  function start(): EngineProcess {
    const child = options.fork();
    child.on("message", (answer) => settle(answer.id, answer));
    child.on("exit", (code) => {
      if (worker === child) worker = null;
      for (const id of [...pending.keys()]) settle(id, { ok: false, message: `The agent-trader engine stopped (exit code ${code}).` });
    });
    return child;
  }

  return {
    request(name: unknown, input: unknown): Promise<Answer> {
      if (typeof name !== "string") return Promise.resolve({ ok: false, message: "Unknown agent-trader request" });
      if (quitting) return Promise.resolve({ ok: false, message: "agent-trader is closing." });
      const id = nextId++;
      const answer = new Promise<Answer>((resolve) => pending.set(id, resolve));
      worker ??= start();
      worker.postMessage({ id, name, input });
      return answer;
    },
    // Killing the engine mid-order could leave an intent half recorded, so a quit asks a running engine
    // to stop: its loop stops, every tick, reconcile and planner call already running finishes, the
    // stores close and data/engine.lock is let go. The quit waits for that answer and for every request
    // already sent. Answers whether the quit must wait.
    beginQuit(): boolean {
      if (!quitting && worker) {
        const id = nextId++;
        pending.set(id, () => undefined);
        worker.postMessage({ id, name: "trader.stop", input: {} });
      }
      quitting = true;
      return pending.size > 0;
    },
    stop(): void {
      worker?.kill();
    },
  };
}
