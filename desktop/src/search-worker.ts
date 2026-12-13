// Builds and updates the history index on its own thread. It only reads the trading stores, so
// indexing never holds up HALT or a trading write, and a fault in it only ends history search.
import { setImmediate } from "node:timers/promises";
import { parentPort, workerData } from "node:worker_threads";
import { historyIndexer } from "../../src/history-index.ts";

export type IndexedStore = { file: string; tables: Parameters<typeof historyIndexer>[1] };

const indexers = (workerData as IndexedStore[]).map(({ file, tables }) => historyIndexer(file, tables));

let asked = 0;
let running = false;
let stopped = false;

function end() {
  for (const indexer of indexers) indexer.close();
  parentPort!.close();
}

async function run() {
  running = true;
  let seen;
  do {
    seen = asked;
    const queue = indexers.slice();
    while (queue.length) {
      // Between steps a stop request gets in.
      await setImmediate();
      if (stopped) return end();
      const next = queue.shift()!;
      if (next.step()) queue.push(next);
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
