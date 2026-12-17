import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';

export async function requireDenied(port) {
  assert(Number.isInteger(port) && port > 0 && port <= 65535);
  const probe = net.connect(port, '127.0.0.1');
  probe.setTimeout(3000, () => probe.destroy(new Error('probe timeout')));
  try { await assert.rejects(once(probe, 'connect'), { code: 'ECONNREFUSED' }); }
  finally { probe.destroy(); }
}

export function workers() {
  return fs.readdirSync('/proc').filter(id => {
    if (!/^\d+$/.test(id)) return false;
    try { return !/^State:\s+Z/m.test(fs.readFileSync(`/proc/${id}/status`, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
  });
}

async function privateLoopback() {
  const local = net.createServer().listen(0, '127.0.0.1');
  await once(local, 'listening');
  const socket = net.connect(local.address().port, '127.0.0.1');
  try { await once(socket, 'connect'); }
  finally { socket.destroy(); local.close(); }
}

// The Windows launcher checks the VM, the account and the network from outside before this runs. This is
// the user's own view of the same boundary: medium integrity, signed in at the console, no administrator
// group, no address but loopback and the host's listener out of reach.
export async function windowsBoundary() {
  assert.equal(process.platform, 'win32');
  const groups = execFileSync('whoami', ['/groups', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
  const sids = new Set([...groups.matchAll(/"(S-1-[\d-]+)"/g)].map(match => match[1]));
  // Medium mandatory level, INTERACTIVE and CONSOLE LOGON; BUILTIN\Administrators absent, not even deny-only.
  for (const sid of ['S-1-16-8192', 'S-1-5-4', 'S-1-2-1']) assert(sids.has(sid));
  assert(!sids.has('S-1-5-32-544') && !sids.has('S-1-16-12288') && !sids.has('S-1-16-16384'));
  assert(Object.values(os.networkInterfaces()).flat().every(address => address.internal));
  await requireDenied(Number(process.env.PLATFORM_PROBE));
  await privateLoopback();
}

export async function boundary() {
  assert.equal(process.platform, 'linux');
  assert(process.getuid() !== 0 && process.cwd() === '/work');
  assert(Object.values(os.networkInterfaces()).flat().every(address => address.internal));
  for (const name of ['net', 'pid', 'mnt', 'ipc']) {
    const outside = process.env[`PLATFORM_HOST_${name}`];
    assert(outside && outside !== fs.readlinkSync(`/proc/self/ns/${name}`));
  }
  assert(!fs.existsSync('/run/user') && !fs.existsSync('/home'));
  assert.equal(fs.readFileSync('/proc/self/status', 'utf8').match(/^CapEff:\s*(\w+)/m)[1], '0000000000000000');
  assert.deepEqual(fs.readdirSync(process.env.HOME), []);
  const display = process.env.DISPLAY?.match(/^:(\d+)$/);
  assert(display && fs.statSync(`/tmp/.X11-unix/X${display[1]}`, { throwIfNoEntry: false })?.isSocket());
  await requireDenied(Number(process.env.PLATFORM_PROBE));
  await privateLoopback();
}
