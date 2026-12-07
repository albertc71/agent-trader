// Draws assets/icon.svg, the sidebar's TraderLogo, with Electron's own Chromium and writes the
// installer's icon.ico (16 to 256 px), as Packdeck's icon script does.
// Keep icon.svg in step with TraderLogo in src/ui/components/trader-brand.tsx.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const assets = path.join(desktop, "assets");
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];

// An ICO file holding each size as an embedded PNG; a 256 px entry is written as size 0, as the format asks.
function buildIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);
  const directory = Buffer.alloc(entries.length * 16);
  let offset = header.length + directory.length;
  entries.forEach(({ size, data }, i) => {
    const base = i * 16;
    directory.writeUInt8(size >= 256 ? 0 : size, base);
    directory.writeUInt8(size >= 256 ? 0 : size, base + 1);
    directory.writeUInt16LE(1, base + 4);
    directory.writeUInt16LE(32, base + 6);
    directory.writeUInt32LE(data.length, base + 8);
    directory.writeUInt32LE(offset, base + 12);
    offset += data.length;
  });
  return Buffer.concat([header, directory, ...entries.map((entry) => entry.data)]);
}

function rasterize(svgText) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-icons-"));
  const outPath = path.join(tmp, "renders.json");
  const scriptPath = path.join(tmp, "rasterize.mjs");
  const svgUrl = `data:image/svg+xml;base64,${Buffer.from(svgText, "utf8").toString("base64")}`;
  fs.writeFileSync(scriptPath, `
import fs from "node:fs";
import { app, BrowserWindow } from "electron";
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("force-device-scale-factor", "1");
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  try {
    await win.loadURL("data:text/html,<!doctype html><body></body>");
    const out = await win.webContents.executeJavaScript(\`(async () => {
      const img = new Image();
      img.src = ${JSON.stringify(svgUrl)};
      await img.decode();
      const out = {};
      for (const size of ${JSON.stringify(ICO_SIZES)}) {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = size;
        const ctx = canvas.getContext("2d");
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(img, 0, 0, size, size);
        out[size] = canvas.toDataURL("image/png").split(",")[1];
      }
      return out;
    })()\`);
    fs.writeFileSync(${JSON.stringify(outPath)}, JSON.stringify(out));
  } finally {
    app.quit();
  }
});
`);
  try {
    const electron = createRequire(import.meta.url)("electron");
    const run = spawnSync(electron, [scriptPath, `--user-data-dir=${path.join(tmp, "user-data")}`], { encoding: "utf8" });
    if (run.status !== 0 || !fs.existsSync(outPath)) throw new Error(`Icon drawing failed (exit ${run.status}): ${run.stderr || run.stdout}`);
    const raw = JSON.parse(fs.readFileSync(outPath, "utf8"));
    return new Map(ICO_SIZES.map((size) => [size, Buffer.from(raw[size], "base64")]));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}

const pngs = rasterize(fs.readFileSync(path.join(assets, "icon.svg"), "utf8"));
fs.writeFileSync(path.join(assets, "icon.ico"), buildIco(ICO_SIZES.map((size) => ({ size, data: pngs.get(size) }))));
console.log(`Wrote icon.ico in ${assets}`);
