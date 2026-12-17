import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(root, "dist");
const shared = { bundle: true, platform: "node", target: "node22", external: ["electron"], logLevel: "warning" };

// Builds the panel page, as Packdeck's buildUi does: its TSX with esbuild into <name>.js, and
// src/ui/styles/globals.css with the Tailwind CLI into ui.css, beside the Geist files that stylesheet
// loads from ./fonts.
async function buildUi(entries, outdir) {
  await build({
    bundle: true,
    platform: "browser",
    format: "iife",
    target: "chrome140",
    jsx: "automatic",
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "warning",
    entryPoints: entries,
    outdir,
  });
  const tailwind = path.join(root, "node_modules", "@tailwindcss", "cli", "dist", "index.mjs");
  execFileSync(process.execPath, [tailwind, "--input", path.join(root, "src/ui/styles/globals.css"), "--output", path.join(outdir, "ui.css"), "--minify"], { cwd: root, stdio: ["ignore", "ignore", "inherit"] });
  const geist = path.join(root, "node_modules", "@fontsource-variable", "geist");
  const fonts = path.join(outdir, "fonts");
  fs.mkdirSync(fonts, { recursive: true });
  for (const file of ["geist-latin-wght-normal.woff2", "geist-latin-ext-wght-normal.woff2"]) fs.copyFileSync(path.join(geist, "files", file), path.join(fonts, file));
  // Geist's licence (SIL Open Font License) travels with the font files.
  fs.copyFileSync(path.join(geist, "LICENSE"), path.join(fonts, "OFL.txt"));
  // Lightweight Charts' Apache-2.0 licence and NOTICE travel with the panel that bundles it; the npm package
  // carries no NOTICE, so its text is kept beside the panel, and the panel also shows it under the chart.
  fs.copyFileSync(path.join(root, "node_modules", "lightweight-charts", "LICENSE"), path.join(outdir, "lightweight-charts-LICENSE.txt"));
  fs.copyFileSync(path.join(root, "src", "panel", "lightweight-charts-NOTICE.txt"), path.join(outdir, "lightweight-charts-NOTICE.txt"));
}

fs.rmSync(dist, { recursive: true, force: true });
let builtFrom = null;
try {
  builtFrom = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
} catch { /* a copy outside git stamps nothing, as provenance records none there */ }
await build({ ...shared, format: "esm", entryPoints: [path.join(root, "src/main.ts")], outfile: path.join(dist, "main.mjs") });
// The engine bundles the repository's own TypeScript. The Credential Manager binding is a native module,
// so it stays external: run from the repository it loads from desktop/node_modules, installed from the app
// archive, where electron-builder packs it as this folder's one runtime dependency.
// Bundled CommonJS packages call require for Node's built-in modules, which an ES module bundle has no
// way to answer on its own; the banner gives them one.
await build({
  ...shared,
  format: "esm",
  external: ["electron", "@napi-rs/keyring"],
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  // The installed engine runs outside any checkout, so the commit its orders record is stamped in here.
  define: builtFrom ? { AGENT_TRADER_BUILT_FROM: JSON.stringify(builtFrom) } : {},
  entryPoints: [path.join(root, "src/engine-worker.ts"), path.join(root, "src/ibkr-worker.ts"), path.join(root, "src/saxo-worker.ts")],
  outdir: dist,
  outExtension: { ".js": ".mjs" },
});
await build({ ...shared, format: "esm", entryPoints: [path.join(root, "src/search-worker.ts")], outfile: path.join(dist, "search-worker.mjs") });
// Electron loads a sandboxed preload only as CommonJS.
await build({ ...shared, format: "cjs", entryPoints: [path.join(root, "src/preload.ts")], outfile: path.join(dist, "preload.cjs") });
// The installed app has no repository to read config from; main.ts copies these into its own folder on
// first start.
fs.mkdirSync(path.join(dist, "config"), { recursive: true });
for (const file of ["risk.json", "risk-real.json", "risk-ibkr-real.json", "risk-saxo-live.json", "schedule-saxo-live.json", "planner.json", "llm.json", "schedule.json", "schedule-real.json"]) fs.copyFileSync(path.join(root, "..", "config", file), path.join(dist, "config", file));
await buildUi(["panel", "ibkr", "saxo"].map(name => path.join(root, `src/panel/${name}.tsx`)), path.join(dist, "panel"));
for (const name of ["panel", "ibkr", "saxo"]) fs.copyFileSync(path.join(root, `src/panel/${name}.html`), path.join(dist, `panel/${name}.html`));
