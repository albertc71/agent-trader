// One Agent Client Protocol connection to a program the planner starts (agy acp): JSON-RPC 2.0,
// one message per line over the program's stdin and stdout. It speaks the framing only: requests
// out and their answers back, the program's notifications and its own requests (a permission
// question) handed to the owner. A line that is not a JSON-RPC message is ignored. stderr is
// drained unread: an unread pipe that fills would stall the program, and its words are never
// read for meaning.
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { asRecord, killTree, StartFailure } from './cli-process.ts';
import type { CliProgram } from './cli-process.ts';

// A JSON-RPC error the program answered with: its code and its own words.
export class AcpError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

// The protocol's code for a session that needs a sign-in first (ACP auth_required).
export const ACP_AUTH_REQUIRED = -32000;

// The program stopped before it answered: its exit code, or the start failure when it never ran.
export class AcpStopped extends Error {
  readonly code: number | null;
  readonly start: StartFailure | null;
  constructor(code: number | null, start: StartFailure | null) {
    super(start ? start.message : `the program stopped (exit code ${code})`);
    this.code = code;
    this.start = start;
  }
}

export type AcpRequestHandler = (method: string, params: unknown) => unknown;

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

export class AcpConnection {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, Pending>();
  private readonly notified: ((method: string, params: unknown) => void)[] = [];
  private nextId = 1;
  private buffer = '';
  private stopped: AcpStopped | null = null;
  readonly exited: Promise<void>;
  private readonly onRequest: AcpRequestHandler;

  constructor(program: CliProgram, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }, onRequest: AcpRequestHandler) {
    this.onRequest = onRequest;
    this.child = spawn(program.command[0], [...program.command.slice(1), ...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    this.exited = new Promise<void>((resolve) => {
      const done = (stop: AcpStopped) => {
        if (this.stopped) return;
        this.stopped = stop;
        for (const waiting of this.pending.values()) waiting.reject(stop);
        this.pending.clear();
        resolve();
      };
      // close, not exit: every line the program wrote is read before its pending requests fail.
      this.child.on('close', (code) => done(new AcpStopped(code, null)));
      this.child.on('error', (error: NodeJS.ErrnoException) => {
        if (!this.child.pid) done(new AcpStopped(null, new StartFailure(error.code ?? 'error', error.code === 'ENOENT')));
      });
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => this.read(chunk));
    this.child.stderr.resume();
    // A write to a program that already stopped surfaces through close.
    this.child.stdin.on('error', () => undefined);
  }

  onNotification(listener: (method: string, params: unknown) => void): void {
    this.notified.push(listener);
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.stopped) return Promise.reject(this.stopped);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.stopped) this.send({ jsonrpc: '2.0', method, params });
  }

  // Ends the program: its input first, then its whole process tree if it lingers past graceMs,
  // since agy starts helper processes of its own. The tree is killed only while the program
  // runs: once it has exited, its process id may already belong to another program.
  async close(graceMs: number): Promise<void> {
    if (this.stopped) return;
    this.child.stdin.end();
    const timer = setTimeout(() => { if (!this.stopped && this.child.pid) killTree(this.child.pid); }, graceMs);
    // A tree kill that fails leaves the caller waiting no longer than this.
    let cap: NodeJS.Timeout | undefined;
    await Promise.race([this.exited, new Promise<void>((resolve) => { cap = setTimeout(resolve, graceMs * 3); })]);
    clearTimeout(timer);
    clearTimeout(cap);
  }

  private send(message: Record<string, unknown>): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private read(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf('\n');
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) this.dispatch(line);
      newline = this.buffer.indexOf('\n');
    }
  }

  private dispatch(line: string): void {
    let message: Record<string, unknown> | null;
    try {
      message = asRecord(JSON.parse(line));
    } catch {
      return;
    }
    if (!message || message.jsonrpc !== '2.0') return;
    const { id, method } = message;
    if (typeof method === 'string') {
      if (id === undefined || id === null) {
        for (const listener of this.notified) listener(method, message.params);
        return;
      }
      this.answer(id, method, message.params);
      return;
    }
    if (typeof id !== 'number') return;
    const waiting = this.pending.get(id);
    if (!waiting) return;
    this.pending.delete(id);
    const error = asRecord(message.error);
    if (error) {
      waiting.reject(new AcpError(typeof error.code === 'number' ? error.code : 0, typeof error.message === 'string' ? error.message : 'the program refused the request'));
      return;
    }
    waiting.resolve(message.result);
  }

  private answer(id: unknown, method: string, params: unknown): void {
    try {
      this.send({ jsonrpc: '2.0', id, result: this.onRequest(method, params) ?? null });
    } catch (caught) {
      const code = caught instanceof AcpError ? caught.code : -32601;
      this.send({ jsonrpc: '2.0', id, error: { code, message: caught instanceof Error ? caught.message : String(caught) } });
    }
  }
}
