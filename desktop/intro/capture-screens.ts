// Saves the desktop app's screens for the README pictures and the intro video. It builds the app and runs
// the desktop journey in test/desktop.e2e.test.ts, which drives the real app and its engine on recorded
// eToro answers in a scratch folder: it reads no key, sends nothing and never opens the data folder.
// The screens are taken at twice the window's pixels in the dark theme, into intro/out/screens.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const intro = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(intro, "..");
const screens = path.join(intro, "out", "screens");
// The screens render.ts draws from; the journey saves more, which stay unused.
const NEEDED = ["overview", "plans", "orders", "signals-fill", "risk", "halt"];

function run(args: string[], env: NodeJS.ProcessEnv = process.env): void {
  const result = spawnSync(process.execPath, args, { cwd: desktop, env, stdio: "inherit" });
  if (result.status !== 0) throw new Error(`node ${args.join(" ")} exited with ${result.status}`);
}

// The Overview screen prints the engine's data folder, so the journey's scratch folder sits under a short
// folder at the drive's root instead of the user's own temporary folder, whose path names the account.
const scratch = fs.mkdtempSync(path.join(path.parse(os.tmpdir()).root, "agent-trader-intro-"));

fs.rmSync(screens, { recursive: true, force: true });
fs.mkdirSync(screens, { recursive: true });
try {
  run(["build.mjs"]);
  run(["--test", "--test-name-pattern=drives every screen", "test/desktop.e2e.test.ts"], {
    ...process.env,
    TEMP: scratch,
    TMP: scratch,
    AGENT_TRADER_DESKTOP_SHOTS: screens,
    AGENT_TRADER_DESKTOP_SHOT_SCALE: "2",
    AGENT_TRADER_DESKTOP_SHOT_THEME: "dark",
  });
} finally {
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10 });
}
const missing = NEEDED.filter((name) => !fs.existsSync(path.join(screens, `${name}.png`)));
if (missing.length > 0) throw new Error(`The journey saved no ${missing.join(", ")} screen`);
console.log(`Saved ${NEEDED.length} screens in ${screens}`);
