import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

// QEMU's monitor (QMP) and guest agent (QGA) both speak one JSON object per line over a Unix socket.
// Replies arrive in request order; QMP also sends events, which carry no reply and are skipped.
async function open(file, signal) {
  const socket = net.connect(file);
  try { await once(socket, 'connect', { signal }); }
  catch (error) { socket.destroy(); throw error; }
  socket.setNoDelay(true);
  let buffer = '';
  const lines = [];
  let wake;
  let failure;
  socket.setEncoding('latin1');
  const take = () => {
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (line) lines.push(line);
    }
  };
  socket.on('data', chunk => {
    // The agent writes 0xFF, which UTF-8 never contains, before its reply to a delimited sync: whatever
    // part of a line came before it is left over from an earlier client and is dropped.
    const [first, ...after] = chunk.split('\xff');
    buffer += first;
    take();
    for (const part of after) { buffer = part; take(); }
    // The longest reply is one 4 MiB file read in base64; anything longer is not a reply.
    if (buffer.length > 16 * 1024 * 1024) socket.destroy(new Error('reply too long'));
    wake?.();
  });
  const end = error => { failure ??= error ?? new Error('channel closed'); wake?.(); };
  socket.on('error', end);
  socket.on('close', () => end());
  const next = async ms => {
    const deadline = Date.now() + ms;
    while (!lines.length) {
      if (failure) throw failure;
      signal?.throwIfAborted();
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('channel timeout');
      await new Promise(resolve => {
        wake = resolve;
        setTimeout(resolve, Math.min(left, 1000)).unref();
      });
      wake = undefined;
    }
    // Agent text is untrusted Latin-1 here; JSON escapes carry anything outside ASCII.
    return JSON.parse(Buffer.from(lines.shift(), 'latin1').toString('utf8'));
  };
  const write = text => socket.write(Buffer.from(text, 'utf8'));
  return { socket, next, write, close: () => socket.destroy() };
}

// Both sockets take one client at a time: a client that fails its handshake must let go of the socket, or
// every later attempt waits behind it.
async function handshake(channel, steps) {
  try { await steps(); }
  catch (error) { channel.close(); throw error; }
}

export async function monitor(file, signal) {
  const channel = await open(file, signal);
  const reply = async ms => {
    for (;;) {
      const message = await channel.next(ms);
      if (!('event' in message)) return message;
    }
  };
  const execute = async (command, args, ms = 30_000) => {
    channel.write(JSON.stringify({ execute: command, ...(args && { arguments: args }) }) + '\n');
    const message = await reply(ms);
    if ('error' in message) throw new Error(`QMP ${command} refused`);
    return message.return;
  };
  await handshake(channel, async () => {
    assert('QMP' in await reply(30_000));
    await execute('qmp_capabilities');
  });
  return { execute, close: channel.close };
}

export async function agent(file, signal, ms = 30_000) {
  const channel = await open(file, signal);
  // A previous client may have left a reply unread; only the reply carrying our own number ends the sync.
  await handshake(channel, async () => {
    const id = randomInt(1, 2 ** 31);
    channel.socket.write(Buffer.of(0xff));
    channel.write(JSON.stringify({ execute: 'guest-sync-delimited', arguments: { id } }) + '\n');
    for (const deadline = Date.now() + ms; ;) {
      if (Date.now() >= deadline) throw new Error('channel timeout');
      const message = await channel.next(deadline - Date.now());
      if (message.return === id) break;
    }
  });
  const execute = async (command, args, ms = 60_000) => {
    channel.write(JSON.stringify({ execute: command, ...(args && { arguments: args }) }) + '\n');
    const message = await channel.next(ms);
    if ('error' in message) {
      const error = new Error(`guest agent ${command} refused`);
      error.agent = String(message.error?.class ?? 'unknown');
      throw error;
    }
    return message.return;
  };

  // Runs as the agent's own account (LocalSystem on Windows), never as the tested user.
  const run = async (path, args, { input, ms = 300_000 } = {}) => {
    const { pid } = await execute('guest-exec', {
      path, arg: args, 'capture-output': true,
      ...(input !== undefined && { 'input-data': Buffer.from(input).toString('base64') }),
    });
    const deadline = Date.now() + ms;
    for (;;) {
      const status = await execute('guest-exec-status', { pid });
      if (status.exited) {
        return {
          code: status.exitcode ?? null,
          out: Buffer.from(status['out-data'] ?? '', 'base64').toString('utf8'),
          err: Buffer.from(status['err-data'] ?? '', 'base64').toString('utf8'),
        };
      }
      if (Date.now() > deadline) throw new Error('guest command timeout');
      signal?.throwIfAborted();
      await delay(250);
    }
  };

  // PowerShell reads -EncodedCommand as UTF-16LE, which keeps quoting out of the command line.
  const powershell = async (script, ms) => {
    const encoded = Buffer.from(`$ProgressPreference='SilentlyContinue'\n$ErrorActionPreference='Stop'\n${script}`, 'utf16le').toString('base64');
    assert(encoded.length < 30_000, 'guest script too long');
    return run('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { ms });
  };

  const push = async (local, remote) => {
    const handle = await execute('guest-file-open', { path: remote, mode: 'wb' });
    try {
      const chunk = Buffer.alloc(4 * 1024 * 1024);
      const fd = fs.openSync(local, 'r');
      try {
        for (;;) {
          const size = fs.readSync(fd, chunk, 0, chunk.length, null);
          if (!size) break;
          const written = await execute('guest-file-write', { handle, 'buf-b64': chunk.subarray(0, size).toString('base64') }, 120_000);
          assert.equal(written.count, size);
          signal?.throwIfAborted();
        }
      } finally { fs.closeSync(fd); }
    } finally { await execute('guest-file-close', { handle }); }
  };

  // A missing file answers null, so a caller can wait for one to appear.
  const read = async (remote, limit) => {
    let handle;
    try { handle = await execute('guest-file-open', { path: remote, mode: 'rb' }); }
    catch (error) { if (error.agent) return null; throw error; }
    try {
      const parts = [];
      let size = 0;
      for (;;) {
        const part = await execute('guest-file-read', { handle, count: 4 * 1024 * 1024 }, 120_000);
        const data = Buffer.from(part['buf-b64'], 'base64');
        size += data.length;
        assert(size <= limit, 'guest file too large');
        parts.push(data);
        if (part.eof || !data.length) break;
      }
      return Buffer.concat(parts);
    } finally { await execute('guest-file-close', { handle }); }
  };

  return { execute, run, powershell, push, read, close: channel.close };
}
