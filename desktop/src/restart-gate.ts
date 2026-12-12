// A test's hold on the desktop restart of a recorded run, at the phase where the old engine is set aside
// with its stores still open and the new one has not started. While `hold` exists in the run's data folder
// the restart waits there; on reaching it the engine creates `closing`, never over an existing file.
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";

export function restartGateFiles(dataDir: string) {
  return { hold: path.join(dataDir, "restart-hold"), closing: path.join(dataDir, "restart-hold.closing") };
}

// A hold its test never lets go of, as when the test is stopped midway, ends here, so the restart or quit
// still finishes. Longer than every wait the desktop journey makes while it holds the restart.
const RESTART_GATE_LIMIT_MS = 300_000;

export async function waitAtRestartGate(dataDir: string): Promise<void> {
  const { hold, closing } = restartGateFiles(dataDir);
  if (!existsSync(hold)) return;
  try {
    writeFileSync(closing, "", { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
  }
  const giveUpAt = Date.now() + RESTART_GATE_LIMIT_MS;
  while (existsSync(hold) && Date.now() < giveUpAt) await new Promise((resolve) => setTimeout(resolve, 50));
}
