// Draws the README pictures and the intro video from the screens capture-screens.ts saved.
//   node intro/render.ts stills   pictures into docs/media
//   node intro/render.ts video    intro/out/agent-trader-intro.mp4 with its .srt and .vtt captions
//   node intro/render.ts          both
// Pictures are laid out as HTML and drawn by Microsoft Edge through playwright-core at twice their size,
// then scaled down with ImageMagick; the video is put together by ffmpeg (built with libass) from the
// narration clips in intro/narration, cut where narration.json starts each scene.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium, type Browser } from "playwright-core";

const intro = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(intro, "..");
const repo = path.resolve(desktop, "..");
const out = path.join(intro, "out");
const screens = path.join(out, "screens");
const frames = path.join(out, "frames");
const media = path.join(repo, "docs", "media");
const ADDRESS = "github.com/albertc71/agent-trader";
const FPS = 30;
// Each cut fades over this long, starting at the moment narration.json starts the next scene.
const FADE = 0.4;
// The closing picture stays this long after its line ends.
const TAIL = 0.3;

type Scene = { id: string; label: string; file: string; startSec: number; durationSec: number; text: string };
const narration = JSON.parse(fs.readFileSync(path.join(intro, "narration.json"), "utf8")) as { scenes: Scene[] };

const geist = pathToFileURL(path.join(desktop, "node_modules", "@fontsource-variable", "geist", "files", "geist-latin-wght-normal.woff2")).href;
const icon = fs.readFileSync(path.join(desktop, "assets", "icon.svg"), "utf8");
const screen = (name: string) => pathToFileURL(path.join(screens, `${name}.png`)).href;

// What each app screen is shown with in the video, by the screen's picture name.
const SCREENS: Record<string, { label: string; headline: string }> = {
  overview: { label: "Overview", headline: "The whole engine at a glance" },
  plans: { label: "Plans", headline: "A plan written before each market opens" },
  "signals-fill": { label: "Signals", headline: "Three yeses before any buy" },
  risk: { label: "Risk", headline: "Eight risk gates on every order" },
  halt: { label: "HALT", headline: "A kill switch you press in one click" },
  orders: { label: "Orders", headline: "Journaled, sent once, checked every minute" },
};

// The pictures shown under each narration scene, with the share of the scene each one starts at.
const STORYBOARD: Record<string, Array<{ frame: string; at: number }>> = {
  "01-title": [{ frame: "title", at: 0 }],
  "02-overview": [{ frame: "overview", at: 0 }],
  "03-plans": [{ frame: "plans", at: 0 }],
  "04-signals": [{ frame: "signals-fill", at: 0 }],
  // The kill switch is the line's last words, so HALT shows for its second half.
  "05-risk": [{ frame: "risk", at: 0 }, { frame: "halt", at: 0.55 }],
  "06-orders": [{ frame: "orders", at: 0 }],
  "07-closing": [{ frame: "closing", at: 0 }],
};

function page(width: number, height: number, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
@font-face { font-family: "Geist"; src: url("${geist}") format("woff2-variations"); font-weight: 100 900; }
* { box-sizing: border-box; }
html, body { margin: 0; width: ${width}px; height: ${height}px; overflow: hidden; }
body { font-family: "Geist", "Segoe UI", sans-serif; color: #ededef; -webkit-font-smoothing: antialiased;
  background: radial-gradient(${width * 0.7}px ${height * 0.7}px at 78% 18%, rgba(37, 99, 235, 0.30), transparent 62%),
    radial-gradient(${width * 0.5}px ${height * 0.6}px at 4% 100%, rgba(37, 99, 235, 0.14), transparent 60%), #0a0a0d; }
.brand { display: flex; align-items: center; gap: 0.45em; font-weight: 650; letter-spacing: -0.02em; }
.brand svg { width: 1.25em; height: 1.25em; flex: none; }
.muted { color: #a1a1ac; }
.chip { display: inline-flex; align-items: center; padding: 0.3em 0.8em; border-radius: 999px; font-weight: 550;
  background: rgba(37, 99, 235, 0.16); border: 1px solid rgba(59, 130, 246, 0.45); color: #bfd3fe; }
.chips { display: flex; flex-wrap: wrap; gap: 0.6em; }
.window { border-radius: 14px; overflow: hidden; border: 1px solid #30303a; background: #111113;
  box-shadow: 0 34px 90px rgba(0, 0, 0, 0.6), 0 0 0 1px rgba(255, 255, 255, 0.03); }
.window .bar { height: 34px; display: flex; align-items: center; gap: 9px; padding: 0 14px; background: #18181c;
  border-bottom: 1px solid #26262d; font-size: 14px; color: #a1a1ac; }
.window .bar svg { width: 16px; height: 16px; }
.window img { display: block; width: 100%; }
</style></head><body>${body}</body></html>`;
}

function windowFrame(name: string, width: number): string {
  return `<div class="window" style="width:${width}px"><div class="bar">${icon}<span>agent-trader</span></div><img src="${screen(name)}"></div>`;
}

// One app screen in the video: the brand and the screen's headline above it, the bottom kept clear for captions.
function screenFrame(name: string): string {
  const { label, headline } = SCREENS[name];
  return page(1920, 1080, `
<div style="position:absolute;left:72px;right:72px;top:40px;height:60px;display:flex;align-items:center;justify-content:space-between">
  <div class="brand" style="font-size:30px">${icon}<span>agent-trader</span></div>
  <div style="display:flex;align-items:center;gap:18px;font-size:30px;font-weight:550"><span class="chip" style="font-size:22px">${label}</span><span>${headline}</span></div>
</div>
<div style="position:absolute;left:0;right:0;top:122px;display:flex;justify-content:center">${windowFrame(name, 1186)}</div>`);
}

function titleFrame(poster: boolean): string {
  return page(1920, 1080, `
<img src="${screen("overview")}" style="position:absolute;left:50%;top:50%;width:2000px;transform:translate(-50%,-50%);opacity:0.10;filter:blur(3px)">
<div style="position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:34px;padding-bottom:${poster ? 0 : 120}px">
  <div class="brand" style="font-size:132px">${icon}<span>agent-trader</span></div>
  <div class="muted" style="font-size:42px">A multi-agent trader for eToro's Demo account</div>
  ${poster
    ? `<div style="display:flex;align-items:center;gap:26px;margin-top:26px;font-size:34px;font-weight:550">
        <svg width="108" height="108" viewBox="0 0 108 108"><circle cx="54" cy="54" r="52" fill="#2563eb"/><path d="M44 34 L76 54 L44 74 Z" fill="#fff"/></svg>
        <span>Watch the 68-second intro</span></div>`
    : `<div class="chips" style="font-size:26px;margin-top:12px"><span class="chip">Windows desktop app</span><span class="chip">Open source, MIT</span><span class="chip">Demo routes only</span></div>`}
</div>`);
}

function closingFrame(): string {
  return page(1920, 1080, `
<div style="position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:40px;padding-bottom:120px">
  <div class="brand" style="font-size:96px">${icon}<span>agent-trader</span></div>
  <div style="font-size:58px;font-weight:600;color:#93b4fd">${ADDRESS}</div>
  <div class="muted" style="font-size:32px">Demo routes only, so no real money moves. Not financial advice.</div>
  <div class="chips" style="font-size:26px"><span class="chip">Open source, MIT</span></div>
</div>`);
}

// The README's banner (1600 x 800) and GitHub's link preview (1280 x 640) share one layout.
function cardFrame(width: number, height: number): string {
  const scale = width / 1600;
  const px = (n: number) => `${Math.round(n * scale)}px`;
  return page(width, height, `
<div style="position:absolute;left:${px(84)};top:0;bottom:0;width:${px(560)};display:flex;flex-direction:column;justify-content:center;gap:${px(26)}">
  <div class="brand" style="font-size:${px(64)};white-space:nowrap">${icon}<span>agent-trader</span></div>
  <div style="font-size:${px(34)};line-height:1.3;font-weight:550">A multi-agent trader for eToro's Demo account</div>
  <div class="muted" style="font-size:${px(25)};line-height:1.55">Plans written before the open. Buys only on three signals. Eight risk gates and a one-click kill switch.</div>
  <div class="chips" style="font-size:${px(21)}"><span class="chip">Windows desktop app</span><span class="chip">Open source, MIT</span></div>
</div>
<div style="position:absolute;left:${px(690)};top:50%;transform:translateY(-50%)">${windowFrame("overview", Math.round(850 * scale))}</div>`);
}

async function draw(browser: Browser, name: string, html: string, width: number, height: number): Promise<string> {
  fs.mkdirSync(frames, { recursive: true });
  const htmlPath = path.join(frames, `${name}.html`);
  const pngPath = path.join(frames, `${name}.png`);
  fs.writeFileSync(htmlPath, html);
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2 });
  const tab = await context.newPage();
  await tab.goto(pathToFileURL(htmlPath).href);
  await tab.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all([...document.images].map((img) => img.decode()));
  });
  await tab.screenshot({ path: pngPath });
  await context.close();
  return pngPath;
}

function tool(command: string, args: string[], cwd = repo): void {
  const result = spawnSync(command, args, { cwd, stdio: ["ignore", "inherit", "inherit"] });
  if (result.status !== 0) throw new Error(`${command} exited with ${result.status ?? result.error}`);
}

// Scaled down from twice the size, so text stays as sharp as the app draws it.
function shrink(from: string, to: string, width: number, height?: number): void {
  tool("magick", [from, "-filter", "Lanczos", "-resize", height ? `${width}x${height}!` : `${width}x`, "-strip", to]);
}

async function stills(browser: Browser): Promise<void> {
  fs.mkdirSync(media, { recursive: true });
  shrink(await draw(browser, "banner", cardFrame(1600, 800), 1600, 800), path.join(media, "banner.png"), 1600, 800);
  shrink(await draw(browser, "social-preview", cardFrame(1280, 640), 1280, 640), path.join(media, "social-preview.png"), 1280, 640);
  shrink(await draw(browser, "poster", titleFrame(true), 1920, 1080), path.join(media, "poster.png"), 1920, 1080);
  const gallery = { overview: "overview", plans: "plans", signals: "signals-fill", risk: "risk" };
  for (const [name, shot] of Object.entries(gallery)) shrink(path.join(screens, `${shot}.png`), path.join(media, `screen-${name}.png`), 1600);
  console.log(`Wrote the pictures in ${media}`);
}

// A scene's line in pieces of at most 64 characters, cut after punctuation wherever it can be. A mid-phrase
// cut costs more than one extra piece, so the fewest pieces wins only among splits with equally few
// mid-phrase cuts, and evenness only after that; a greedy fill can otherwise leave a few words on screen alone.
function pieces(text: string): string[] {
  const words = text.split(" ");
  const best: { cost: number; from: number }[] = [{ cost: 0, from: 0 }];
  for (let end = 1; end <= words.length; end++) {
    best[end] = { cost: Infinity, from: end - 1 };
    for (let start = end - 1; start >= 0; start--) {
      const piece = words.slice(start, end).join(" ");
      if (piece.length > 64 && end - start > 1) break;
      const midPhrase = end < words.length && !/[.,:]$/.test(piece);
      const cost = best[start].cost + 10_000 + (64 - piece.length) ** 2 + (midPhrase ? 20_000 : 0);
      if (cost < best[end].cost) best[end] = { cost, from: start };
    }
  }
  const parts: string[] = [];
  for (let end = words.length; end > 0; end = best[end].from) parts.unshift(words.slice(best[end].from, end).join(" "));
  return parts;
}

type Cue = { start: number; end: number; text: string };

// Each piece is shown for the share of its scene's spoken time its length takes.
function cues(): Cue[] {
  return narration.scenes.flatMap((scene) => {
    const parts = pieces(scene.text);
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    let at = scene.startSec;
    return parts.map((text) => {
      const start = at;
      at += (scene.durationSec * text.length) / total;
      return { start, end: at, text };
    });
  });
}

function clock(seconds: number, comma: boolean): string {
  const ms = Math.round(seconds * 1000);
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  const time = `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}`;
  return `${time}${comma ? "," : "."}${pad(ms % 1000, 3)}`;
}

function assTime(seconds: number): string {
  const cs = Math.round(seconds * 100);
  return `${Math.floor(cs / 360_000)}:${String(Math.floor(cs / 6000) % 60).padStart(2, "0")}:${String(Math.floor(cs / 100) % 60).padStart(2, "0")}.${String(cs % 100).padStart(2, "0")}`;
}

function captions(list: Cue[]): void {
  fs.writeFileSync(path.join(out, "agent-trader-intro.srt"), list.map((cue, i) => `${i + 1}\n${clock(cue.start, true)} --> ${clock(cue.end, true)}\n${cue.text}\n`).join("\n"));
  fs.writeFileSync(path.join(out, "agent-trader-intro.vtt"), `WEBVTT\n\n${list.map((cue) => `${clock(cue.start, false)} --> ${clock(cue.end, false)}\n${cue.text}\n`).join("\n")}`);
  // The burned-in captions: white on a dark box, in the band each picture leaves clear at the bottom.
  fs.writeFileSync(path.join(frames, "captions.ass"), `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080
WrapStyle: 0

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Caption,Segoe UI,44,&H00FFFFFF,&H00FFFFFF,&H50000000,&H50000000,0,0,0,0,100,100,0,0,3,14,0,2,160,160,44,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${list.map((cue) => `Dialogue: 0,${assTime(cue.start)},${assTime(cue.end)},Caption,,0,0,0,,${cue.text}`).join("\n")}
`);
}

async function video(browser: Browser): Promise<void> {
  const pictures = new Map<string, string>();
  pictures.set("title", await draw(browser, "title", titleFrame(false), 1920, 1080));
  pictures.set("closing", await draw(browser, "closing", closingFrame(), 1920, 1080));
  for (const name of Object.keys(SCREENS)) pictures.set(name, await draw(browser, `scene-${name}`, screenFrame(name), 1920, 1080));

  const scenes = narration.scenes;
  const last = scenes[scenes.length - 1];
  const end = last.startSec + last.durationSec + TAIL;
  // Each picture runs from its cut to the next, plus the fade into the next one.
  const cuts = scenes.flatMap((scene, i) => {
    const span = (scenes[i + 1]?.startSec ?? end) - scene.startSec;
    return STORYBOARD[scene.id].map(({ frame, at }) => ({ frame, start: scene.startSec + span * at }));
  });
  const segments = cuts.map((cut, i) => ({ ...cut, length: (cuts[i + 1]?.start ?? end) - cut.start + (i < cuts.length - 1 ? FADE : 0) }));

  captions(cues());
  const args = ["-y", "-v", "error"];
  for (const segment of segments) args.push("-loop", "1", "-framerate", String(FPS), "-t", segment.length.toFixed(3), "-i", pictures.get(segment.frame)!);
  for (const scene of scenes) args.push("-i", path.join(intro, "narration", scene.file));
  const filters: string[] = [];
  segments.forEach((segment, i) => {
    const count = Math.round(segment.length * FPS);
    // A slow push-in of 3% over each picture, drawn from the picture at twice the size so it does not shake.
    filters.push(`[${i}:v]scale=3840:2160,zoompan=z='1+0.03*on/${count}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=1920x1080:fps=${FPS},setsar=1,format=yuv420p[v${i}]`);
  });
  let video = "v0";
  segments.slice(1).forEach((segment, i) => {
    filters.push(`[${video}][v${i + 1}]xfade=transition=fade:duration=${FADE}:offset=${segment.start.toFixed(3)}[x${i + 1}]`);
    video = `x${i + 1}`;
  });
  filters.push(`[${video}]subtitles=captions.ass[vout]`);
  scenes.forEach((scene, i) => filters.push(`[${segments.length + i}:a]adelay=delays=${Math.round(scene.startSec * 1000)}:all=1[a${i}]`));
  filters.push(`${scenes.map((_, i) => `[a${i}]`).join("")}amix=inputs=${scenes.length}:normalize=0:dropout_transition=0,apad,aresample=48000[aout]`);
  const mp4 = path.join(out, "agent-trader-intro.mp4");
  args.push("-filter_complex", filters.join(";"), "-map", "[vout]", "-map", "[aout]", "-t", end.toFixed(3),
    "-c:v", "libx264", "-preset", "slow", "-crf", "18", "-profile:v", "high", "-pix_fmt", "yuv420p", "-r", String(FPS),
    "-c:a", "aac", "-b:a", "160k", "-ac", "2", "-movflags", "+faststart", mp4);
  // ffmpeg runs in the frames folder so the subtitles filter takes a bare file name, with no drive colon to escape.
  tool("ffmpeg", args, frames);
  console.log(`Wrote ${mp4} (${end.toFixed(2)} s) and its captions`);
}

const stage = process.argv[2] ?? "all";
if (!["stills", "video", "all"].includes(stage)) throw new Error(`Unknown stage ${stage}: use stills, video or nothing for both`);
for (const name of Object.keys(SCREENS)) if (!fs.existsSync(path.join(screens, `${name}.png`))) throw new Error(`No ${name} screen in ${screens}: run intro/capture-screens.ts first`);
fs.rmSync(frames, { recursive: true, force: true });
const browser = await chromium.launch({ channel: "msedge" });
try {
  if (stage !== "video") await stills(browser);
  if (stage !== "stills") await video(browser);
} finally {
  await browser.close();
}
