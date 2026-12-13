// Builds and updates the history index on its own thread and connections, so the engine thread,
// which takes HALT, never runs that work, and a fault in it only ends history search.
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import { parentPort, workerData } from "node:worker_threads";
import { historyIndex } from "../../src/history-index.ts";

export type IndexedStore = { file: string; tables: Parameters<typeof historyIndex>[1][] };

const stores = (workerData as IndexedStore[]).map(({ file, tables }) => {
  const db = new DatabaseSync(file);
  // A lost commit takes its own progress with it, so index work needs no flush of its own.
  db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL");
  return { db, index: historyIndex(db, ...tables) };
});

let asked = 0;
let running = false;
let stopped = false;

function end() {
  for (const { db } of stores) db.close();
  parentPort!.close();
}

async function run() {
  running = true;
  let seen;
  do {
    seen = asked;
    const queue = stores.slice();
    while (queue.length) {
      // A trading write waiting for a store's write lock only retries every few milliseconds, so the
      // pause lets it in between two steps. It also lets a stop request in.
      await setTimeout(5);
      if (stopped) return end();
      const next = queue.shift()!;
      if (next.index.step()) queue.push(next);
    }
  } while (seen !== asked);
  running = false;
  parentPort!.postMessage(seen);
}

parentPort!.on("message", (message: number | "stop") => {
  if (message === "stop") {
    stopped = true;
    if (!running) end();
    return;
  }
  asked = message;
  // A failed step ends this thread, which the engine thread hears as the worker's error.
  if (!running) void run();
});
