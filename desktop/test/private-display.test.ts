// Intent: the request that desktop test displays stop disturbing the desktop's own X0 and X1. On Linux the
// desktop tests open their windows on an X display of their own, which makes no socket in the shared
// /tmp/.X11-unix and takes a number no X server already names, so names that exist never make it fail.
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import test from "node:test";
import { freeDisplay, namedDisplays, privateDisplay } from "./private-display.ts";

const notLinux = process.platform !== "linux" && "Xvfb test displays are for Linux";

// Sends an X11 connection setup with no authorization to the display's abstract socket, where X clients
// look first, and returns the first byte of the reply: 1 is Success.
async function setup(display: string): Promise<number> {
  const socket = net.connect(`\0/tmp/.X11-unix/X${display.slice(1)}`);
  try {
    await once(socket, "connect");
    // Little-endian byte order, protocol 11.0, no authorization name or data.
    socket.write(Buffer.from([0x6c, 0, 11, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
    const [reply] = (await once(socket, "data")) as [Buffer];
    return reply[0];
  } finally {
    socket.destroy();
  }
}

test("a test display takes the first number from 1000 that no lock file, shared socket or listening socket names", () => {
  // Read on a Linux desktop while another test display held :1000. Hyprland's Xwayland serves :1 on path
  // sockets alone, the app's Xvfb on :0 had lost its X0 file, and test displays had left lock files.
  const readings = {
    tmp: [".ICE-unix", ".X0-lock", ".X1-lock", ".X100-lock", ".X101-lock", ".X102-lock", ".X103-lock", ".X11-unix",
      ".X2-lock", ".X3-lock", ".X4-lock", ".X5-lock", ".X99-lock", ".XIM-unix", ".font-unix"],
    sockets: ["X1", "X102", "X1_"],
    unix: [
      "Num       RefCount Protocol Flags    Type St Inode Path",
      "000000003f099d98: 00000003 00000000 00000000 0001 03 32640692 /tmp/.X11-unix/X1_",
      "000000000fdc3b08: 00000002 00000000 00010000 0001 01 36299718 /tmp/.X11-unix/X102",
      "000000005f419f0f: 00000002 00000000 00010000 0001 01 26877 /tmp/.X11-unix/X1_",
      "00000000ccfaa86f: 00000002 00000000 00010000 0001 01 26878 /tmp/.X11-unix/X1",
      "000000006a23e927: 00000002 00000000 00010000 0001 01 36358466 /tmp/.X11-unix/X1000",
      "00000000a8a27096: 00000003 00000000 00000000 0001 03 16989185 @/tmp/.X11-unix/X0",
      "0000000015a69de2: 00000002 00000000 00010000 0001 01 16967503 /tmp/.X11-unix/X0",
      "00000000644e9b6c: 00000002 00000000 00010000 0001 01 16967502 @/tmp/.X11-unix/X0",
      "00000000ef4d0a8f: 00000002 00000000 00010000 0001 01 36299717 @/tmp/.X11-unix/X102",
      "00000000a0869ef9: 00000002 00000000 00010000 0001 01 36358465 @/tmp/.X11-unix/X1000",
      "00000000dace9cfa: 00000003 00000000 00000000 0001 03   866 /run/user/1000/bus",
    ].join("\n"),
  };
  assert.deepEqual([...namedDisplays(readings)].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 99, 100, 101, 102, 103, 1000]);
  assert.equal(freeDisplay(readings), 1001);
});

test("a test display answers X clients, makes no socket in the shared /tmp/.X11-unix and is gone once stopped", { skip: notLinux }, async () => {
  const display = await privateDisplay();
  const name = display.env.DISPLAY!;
  try {
    assert.equal(await setup(name), 1);
    assert.equal(fs.existsSync(`/tmp/.X11-unix/X${name.slice(1)}`), false);
  } finally {
    await display.stop();
  }
  await assert.rejects(setup(name), { code: "ECONNREFUSED" });
});

test("two test displays started at the same moment both answer, on different numbers", { skip: notLinux }, async () => {
  const started = await Promise.allSettled([privateDisplay(), privateDisplay()]);
  try {
    const names = started.map((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value.env.DISPLAY!;
    });
    assert.notEqual(names[0], names[1]);
    assert.deepEqual(await Promise.all(names.map(setup)), [1, 1]);
  } finally {
    await Promise.all(started.map((result) => result.status === "fulfilled" && result.value.stop()));
  }
});
