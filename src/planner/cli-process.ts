// Shared plumbing for the subscription routes, which run an installed CLI once per agent call:
// a throwaway working folder, one child process whose whole tree is killed on timeout or
// cancellation, and caps on what is read back.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface CliProgram {
  command: string[];
  env: NodeJS.ProcessEnv;
}

export interface CliResult {
  model: string;
  text: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheCreationInputTokens: number;
    cacheReadInputTokens: number;
  };
}

export interface CliState {
  // installed: the program was found, but its sign-in is known only once a call runs.
  state: 'ready' | 'installed' | 'off';
  note: string;
}

export interface CliSendSpec {
  system: string;
  request: string;
  model: string;
  effort: 'low' | 'medium' | 'high' | 'xhigh';
  outputSchema: Record<string, unknown>;
  maxOutputBytes: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface Finished {
  code: number | null;
  stdout: string;
  stderr: string;
  tooLong: boolean;
}

export class StartFailure extends Error {
  code: string;
  notFound: boolean;
  constructor(code: string, notFound: boolean) {
    super(`the program did not start (${code})`);
    this.code = code;
    this.notFound = notFound;
  }
}

export async function inScratch<T>(prefix: string, work: (dir: string) => Promise<T>): Promise<T> {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await work(scratch);
  } finally {
    try {
      fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Best-effort cleanup if Windows AV briefly holds the folder.
    }
  }
}

function collect(stream: NodeJS.ReadableStream, limit: number, onLimit: () => void) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  const state = { tooLong: false, text: () => Buffer.concat(chunks).toString('utf8') };
  stream.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > limit) {
      if (!state.tooLong) onLimit();
      state.tooLong = true;
      return;
    }
    chunks.push(chunk);
  });
  return state;
}

export function killTree(pid: number) {
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      // Ignore if already exited.
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Ignore if already exited.
  }
}

export interface RunOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin: string;
  signal: AbortSignal;
  stdoutLimit: number;
  // stderr is kept only when this is set; past it, the rest is dropped and the program runs on.
  stderrLimit?: number;
  cancelled: () => Error;
}

export function runProgram(program: CliProgram, args: string[], options: RunOptions): Promise<Finished> {
  const reason = () => (options.signal.reason instanceof Error ? options.signal.reason : options.cancelled());
  if (options.signal.aborted) return Promise.reject(reason());
  return new Promise<Finished>((resolve, reject) => {
    const child = spawn(program.command[0], [...program.command.slice(1), ...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    let settled = false;
    const stop = () => {
      if (child.pid) killTree(child.pid);
    };
    const output = collect(child.stdout, options.stdoutLimit, stop);
    const errors = options.stderrLimit ? collect(child.stderr, options.stderrLimit, () => undefined) : null;
    // An unread pipe that fills would stall the program, so unwanted stderr is drained.
    if (!errors) child.stderr.resume();
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      options.signal.removeEventListener('abort', stop);
      fn();
    };
    options.signal.addEventListener('abort', stop, { once: true });
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (!child.pid) {
        settle(() => reject(options.signal.aborted ? reason() : new StartFailure(error.code ?? 'error', error.code === 'ENOENT')));
      }
    });
    child.on('close', (code) => settle(() => {
      if (options.signal.aborted) return reject(reason());
      resolve({ code, stdout: output.text(), stderr: errors?.text() ?? '', tooLong: output.tooLong });
    }));
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.stdin, 'utf8');
  });
}

// Runs work under a deadline joined to the caller's signal; onTimeout names the error a timeout throws.
export async function withDeadline<T>(timeoutMs: number, signal: AbortSignal | undefined, onTimeout: () => Error, work: (limits: AbortSignal) => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(onTimeout()), timeoutMs);
  try {
    return await work(signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal);
  } finally {
    clearTimeout(timer);
  }
}

// The flags a help text does not list, each matched as an option name at the start of a help line.
export function missingFlags(help: string, flags: readonly string[]): string[] {
  return flags.filter(flag => !new RegExp(`^ +(?:-[A-Za-z], |--[A-Za-z-]+, )*${flag}(?=[ ,=<\\[]|$)`, 'm').test(help));
}

// Keeps names a status message may show: short words, never free text from a program.
export function word(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : undefined;
}

export function count(source: Record<string, unknown> | null | undefined, key: string): number {
  const value = source?.[key];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

// The model that generated the most output among a result's per-model usage entries; side calls
// such as session titling use a smaller model with less output.
export function answeringModel(modelUsage: unknown, outputKey = 'outputTokens'): string | null {
  const entries = asRecord(modelUsage);
  if (!entries) return null;
  let best: string | null = null;
  let most = -1;
  for (const [name, usage] of Object.entries(entries)) {
    const output = count(asRecord(usage), outputKey);
    if (output > most) {
      best = name;
      most = output;
    }
  }
  return best;
}

// A copy of env without the named variables (matched without regard to case, as Windows does).
export function envWithout(base: NodeJS.ProcessEnv, names: ReadonlySet<string>, prefixes: readonly string[] = []): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    const upper = name.toUpperCase();
    if (names.has(upper) || prefixes.some(prefix => upper.startsWith(prefix))) continue;
    env[name] = value;
  }
  return env;
}

// Finds a program file on PATH, reading PATH however the environment spells it.
export function findOnPath(env: NodeJS.ProcessEnv, file: string): string | null {
  const key = Object.keys(env).find(name => name.toUpperCase() === 'PATH');
  for (const dir of (key ? env[key] ?? '' : '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, file);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}
