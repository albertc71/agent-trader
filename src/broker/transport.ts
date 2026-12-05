import https from 'node:https';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { ORIGIN, budgetFor } from './routes.ts';
import type { Budget, Method, Query } from './routes.ts';

export const DEADLINE_MS = 10_000;
export const MAX_BODY_BYTES = 1_048_576;
export const DEFAULT_LIMITS: Record<Budget, number> = { trading: 20, data: 60 };
const WINDOW_MS = 60_000;
// eToro documents Retry-After on every 429; without one, a full window is the safe wait.
const DEFAULT_RETRY_AFTER_MS = WINDOW_MS;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface Credentials {
  app: string;
  user: string;
}

export interface SendInput {
  method: Method;
  path: string;
  query?: Query;
  body?: unknown;
  credentials: Credentials;
  requestId?: string;
  // Runs after the request budget allows the request and immediately before it is written. A
  // NotSentError it throws stops the request with nothing sent.
  beforeWrite?: () => void;
}

export type Send = (input: SendInput) => Promise<unknown>;

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
};

// Refused before anything reached the network, so no order can exist from this request.
export class NotSentError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'NotSentError';
  }
}

// eToro answered with a status outside 2xx. Only some statuses prove the request was not carried
// out; see refusedBeforeExecution.
export class BrokerStatusError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | null;
  readonly detail: string;
  constructor(status: number, retryAfterMs: number | null, detail: string) {
    super(`eToro answered HTTP ${status}`);
    this.name = 'BrokerStatusError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.detail = detail;
  }
}

// A 4xx answer is a client error eToro raises before acting on the request, so no order exists.
// 408 (timeout) and 409 (conflict) can follow work already started, and a 3xx or 5xx says nothing
// about what eToro did, so those leave the outcome unknown.
export function refusedBeforeExecution(error: unknown): boolean {
  return error instanceof BrokerStatusError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 409;
}

// No usable answer arrived (timeout, network failure, oversized or unreadable body), so whether
// eToro carried out the request is unknown.
export class BrokerUnconfirmedError extends Error {
  constructor(reason: string) {
    super(`eToro request unconfirmed: ${reason}`);
    this.name = 'BrokerUnconfirmedError';
  }
}

// At most `limit` sends start in any rolling window (a minute unless given), and none before a 429's
// Retry-After has passed. Callers queue in arrival order.
export function createBudget(limit: number, clock: Clock = systemClock, windowMs = WINDOW_MS) {
  const started: number[] = [];
  let pausedUntil = 0;
  let queue: Promise<void> = Promise.resolve();
  function acquire(): Promise<void> {
    const turn = queue.then(async () => {
      for (;;) {
        const now = clock.now();
        while (started.length > 0 && started[0] <= now - windowMs) started.shift();
        const wait = Math.max(pausedUntil - now, started.length >= limit ? started[0] + windowMs - now : 0);
        if (wait <= 0) { started.push(now); return; }
        await clock.sleep(wait);
      }
    });
    queue = turn.catch(() => undefined);
    return turn;
  }
  function pauseFor(ms: number) { pausedUntil = Math.max(pausedUntil, clock.now() + ms); }
  return { acquire, pauseFor };
}

export function retryAfterMs(header: string | string[] | undefined, now: number): number {
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value === 'string') {
    if (/^\d{1,6}$/.test(value.trim())) return Number(value.trim()) * 1000;
    const date = Date.parse(value);
    if (Number.isFinite(date)) return Math.max(0, date - now);
  }
  return DEFAULT_RETRY_AFTER_MS;
}

type RequestFn = typeof https.request;

// One request about to go out, after its budget let it through: the path only, never the query,
// headers or body, so a record of starts holds no keys. attempt counts from 1; a retry is 2.
export interface RequestStart {
  method: Method;
  path: string;
  attempt: number;
  at: number;
}

// The moments requests started inside the work run by withRequestStarts, in order. A read sent again
// after a 429 adds its second start, so the last start of a read that succeeded is the attempt that did.
const requestStarts = new AsyncLocalStorage<number[]>();
export async function withRequestStarts<T>(run: () => Promise<T>): Promise<{ value: T; lastStart: number | null }> {
  const starts: number[] = [];
  const value = await requestStarts.run(starts, run);
  return { value, lastStart: starts.length > 0 ? starts[starts.length - 1] : null };
}

interface TransportOptions {
  request?: RequestFn;
  clock?: Clock;
  deadlineMs?: number;
  limits?: Record<Budget, number>;
  onRequestStart?: (start: RequestStart) => void;
}

export function createTransport({ request = https.request, clock = systemClock, deadlineMs = DEADLINE_MS, limits = DEFAULT_LIMITS, onRequestStart }: TransportOptions = {}): Send {
  const budgets = { trading: createBudget(limits.trading, clock), data: createBudget(limits.data, clock) };

  function once(url: URL, method: Method, headers: Record<string, string>, payload: string | undefined, budget: Budget): Promise<unknown> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let req: ReturnType<RequestFn> | undefined;
      const finish = (error: Error | null, value?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) { if (req) req.destroy(); reject(error); } else resolve(value);
      };
      const timer = setTimeout(() => finish(new BrokerUnconfirmedError('no answer within the deadline')), deadlineMs);
      try {
        req = request(url, { method, headers }, res => {
          // The pause starts as soon as the 429's headers arrive, so a stalled, oversized or broken
          // body cannot let further requests through or lose the wait.
          if (res.statusCode === 429) budgets[budget].pauseFor(retryAfterMs(res.headers['retry-after'], clock.now()));
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) { res.destroy(); finish(new BrokerUnconfirmedError('answer larger than 1 MB')); return; }
            chunks.push(chunk);
          });
          res.on('error', () => finish(new BrokerUnconfirmedError('answer interrupted')));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            const status = res.statusCode;
            if (!Number.isInteger(status)) { finish(new BrokerUnconfirmedError('answer without a status')); return; }
            if (status! < 200 || status! >= 300) {
              const wait = status === 429 ? retryAfterMs(res.headers['retry-after'], clock.now()) : null;
              finish(new BrokerStatusError(status!, wait, text.slice(0, 500)));
              return;
            }
            if (text.trim() === '') { finish(null, null); return; }
            try { finish(null, JSON.parse(text)); } catch { finish(new BrokerUnconfirmedError('answer is not JSON')); }
          });
        });
        req.on('error', () => finish(new BrokerUnconfirmedError('connection failed')));
        req.end(payload);
      } catch {
        finish(new BrokerUnconfirmedError('request could not start'));
      }
    });
  }

  return async function send({ method, path, query, body, credentials, requestId = randomUUID(), beforeWrite }: SendInput): Promise<unknown> {
    const budget = budgetFor({ method, path, query });
    if (!budget) throw new NotSentError('eToro route not allowed');
    if (!credentials || typeof credentials.app !== 'string' || !credentials.app ||
        typeof credentials.user !== 'string' || !credentials.user) throw new NotSentError('eToro credentials unavailable');
    if (typeof requestId !== 'string' || !UUID.test(requestId)) throw new NotSentError('Invalid request id');
    const url = new URL(path, ORIGIN);
    if (query) for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers: Record<string, string> = { 'x-api-key': credentials.app, 'x-user-key': credentials.user, 'x-request-id': requestId };
    if (payload !== undefined) headers['content-type'] = 'application/json';
    // A read is safe to repeat once after a 429; a write is never repeated here, because the
    // caller's journal owns whether an order may be sent again.
    for (let attempt = 0; ; attempt++) {
      await budgets[budget].acquire();
      beforeWrite?.();
      const at = clock.now();
      requestStarts.getStore()?.push(at);
      onRequestStart?.({ method, path: url.pathname, attempt: attempt + 1, at });
      try {
        return await once(url, method, headers, payload, budget);
      } catch (error) {
        if (error instanceof BrokerStatusError && error.status === 429 && method === 'GET' && attempt === 0) continue;
        throw error;
      }
    }
  };
}
