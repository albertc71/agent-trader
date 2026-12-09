// Clocks and request budgets shared by every HTTP client in the app: venue adapters and the news
// feeds alike.
import { AsyncLocalStorage } from 'node:async_hooks';

export type HttpMethod = 'GET' | 'POST' | 'DELETE' | 'PATCH';

const WINDOW_MS = 60_000;
// Without a Retry-After header, a full window is the safe wait.
const DEFAULT_RETRY_AFTER_MS = WINDOW_MS;

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
};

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

// One request about to go out, after its budget let it through: the path only, never the query,
// headers or body, so a record of starts holds no keys. attempt counts from 1; a retry is 2.
export interface RequestStart {
  method: HttpMethod;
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

// Called by a transport as each request starts, so withRequestStarts sees it.
export function noteRequestStart(at: number) {
  requestStarts.getStore()?.push(at);
}

// A check made immediately before each request the work run by withSendCheck sends, after any wait
// for the request budget or a 429, so a read formed earlier is not sent once it is no longer due. A
// NotSentError it throws stops that request with nothing sent.
const sendChecks = new AsyncLocalStorage<() => void>();
export function withSendCheck<T>(check: () => void, run: () => Promise<T>): Promise<T> {
  return sendChecks.run(check, run);
}

// Called by a transport immediately before each request is written, so withSendCheck's check runs.
export function checkBeforeSend() {
  sendChecks.getStore()?.();
}
