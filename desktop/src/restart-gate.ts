// A test's hold on a recorded run: at engine boot, at a restart (the old engine set aside with its stores
// still open) or before the loop starts. While the named hold file exists in the run's data folder the
// engine waits there; on reaching it it creates `closing`, never over an existing file.
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";

export function restartGateFiles(dataDir: string, name = "restart-hold") {
  const hold = path.join(dataDir, name);
  return { hold, closing: `${hold}.closing` };
}

// A hold its test never lets go of, as when the test is stopped midway, ends here, so startup or restart
// still finishes. Longer than every wait the desktop journey makes while it holds the engine.
const RESTART_GATE_LIMIT_MS = 300_000;

export async function waitAtRestartGate(dataDir: string, name?: string): Promise<void> {
  const { hold, closing } = restartGateFiles(dataDir, name);
  if (!existsSync(hold)) return;
  try {
    writeFileSync(closing, "", { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
  }
  const giveUpAt = Date.now() + RESTART_GATE_LIMIT_MS;
  while (existsSync(hold) && Date.now() < giveUpAt) await new Promise((resolve) => setTimeout(resolve, 50));
}
