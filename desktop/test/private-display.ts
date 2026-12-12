// A display of the tests' own for the desktop app's windows on Linux.
//
// Xvfb runs under bubblewrap with a new, empty folder mounted as its /tmp, so the socket file it makes,
// replaces and removes stays in that folder and never lands in the shared /tmp/.X11-unix that holds the
// desktop's own X0 and X1. Clients reach it through its abstract socket, which Linux keeps per network
// namespace rather than in a folder, so it takes a number no X server on this computer names.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// xvfb-run -a counts up from 99 by lock files alone: on one of our numbers its server would fail to start,
// and it would then run its command on our display.
const FIRST = 1000;
// Room for the largest window the journeys set, 1280 by 900.
const SCREEN = "1280x900x24";

export type Readings = { tmp: string[]; sockets: string[]; unix: string };
export type PrivateDisplay = { env: NodeJS.ProcessEnv; stop: () => Promise<void> };

// Every display number an X server names where another server or client would look: a lock file in /tmp,
// a socket in /tmp/.X11-unix (all Hyprland's Xwayland has), or a socket listed in /proc/net/unix, abstract
// or bound in some other mount namespace.
export function namedDisplays({ tmp, sockets, unix }: Readings): Set<number> {
  const named = new Set<number>();
  for (const name of tmp) {
    const lock = /^\.X(\d+)-lock$/.exec(name);
    if (lock) named.add(Number(lock[1]));
  }
  for (const name of sockets) {
    const socket = /^X(\d+)/.exec(name);
    if (socket) named.add(Number(socket[1]));
  }
  for (const [, number] of unix.matchAll(/ @?\/tmp\/\.X11-unix\/X(\d+)/g)) named.add(Number(number));
  return named;
}

export function freeDisplay(readings: Readings): number {
  const named = namedDisplays(readings);
  let number = FIRST;
  while (named.has(number)) number++;
  return number;
}

// X servers keep their lock files and sockets in /tmp whatever TMPDIR says.
function readings(): Readings {
  const list = (folder: string) => {
    try {
      return fs.readdirSync(folder);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };
  return { tmp: list("/tmp"), sockets: list("/tmp/.X11-unix"), unix: fs.readFileSync("/proc/net/unix", "utf8") };
}

export async function privateDisplay(): Promise<PrivateDisplay> {
  for (let attempt = 1; ; attempt++) {
    const number = freeDisplay(readings());
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trader-x-"));
    // -displayfd writes the number once the server accepts clients; it also turns off the lock file.
    // --die-with-parent ends Xvfb when this process ends, however it ends, and when stop ends bwrap.
    const server = spawn("bwrap", [
      "--dev-bind", "/", "/", "--bind", folder, "/tmp", "--die-with-parent", "--",
      "Xvfb", `:${number}`, "-displayfd", "3", "-nolisten", "tcp", "-screen", "0", SCREEN,
    ], { stdio: ["ignore", "ignore", "pipe", "pipe"] });
    const closed = new Promise<void>((resolve) => server.once("close", () => resolve()));
    let errors = "";
    server.stderr!.on("data", (chunk) => { errors += chunk; });
    let timer: NodeJS.Timeout | undefined;
    const outcome = await new Promise<"ready" | "closed" | "slow">((resolve, reject) => {
      let written = "";
      server.stdio[3]!.on("data", (chunk) => {
        written += chunk;
        if (written.endsWith("\n")) resolve("ready");
      });
      server.once("error", (error) => reject(new Error("A private X display on Linux needs bwrap (bubblewrap) and Xvfb", { cause: error })));
      timer = setTimeout(() => resolve("slow"), 30_000);
      void closed.then(() => resolve("closed"));
    }).finally(() => clearTimeout(timer)).catch((error) => {
      fs.rmSync(folder, { recursive: true, force: true });
      throw error;
    });
    let stopping: Promise<void> | undefined;
    const stop = () => stopping ??= (async () => {
      server.kill();
      await closed;
      fs.rmSync(folder, { recursive: true, force: true });
    })();
    if (outcome === "ready") {
      const env: NodeJS.ProcessEnv = { ...process.env, DISPLAY: `:${number}`, XDG_SESSION_TYPE: "x11" };
      // Electron would otherwise open its windows on a Wayland desktop.
      for (const name of ["WAYLAND_DISPLAY", "ELECTRON_OZONE_PLATFORM_HINT", "OZONE_PLATFORM"]) delete env[name];
      return { env, stop };
    }
    await stop();
    if (outcome === "slow") throw new Error(`Xvfb did not answer on :${number} within 30 seconds: ${errors.trim()}`);
    // Another server took the number after it was read, such as another run starting at the same moment.
    if (attempt < 10 && /server already running/.test(errors)) continue;
    throw new Error(`Xvfb did not start on :${number} (exit ${server.exitCode ?? server.signalCode}): ${errors.trim()}`);
  }
}
