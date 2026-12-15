// Saxo OpenAPI HTTP transport: enforces the strict route allowlist, SIM/LIVE URL pinning,
// armed LIVE write gate, real-network write disablement until SIM confirms IOC brackets,
// 1 order/second rolling window on order writes, 120 requests/minute per service group,
// X-RateLimit-* and 429 Retry-After waits, and GET-only single retry on 429.
import http from 'node:http';
import https from 'node:https';
import { randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { checkBeforeSend, noteRequestStart, retryAfterMs, systemClock } from '../../budget.ts';
import type { Clock, RequestStart } from '../../budget.ts';
import { BrokerStatusError, BrokerUnconfirmedError, NotSentError } from '../../errors.ts';
import { buildSaxoUrl, matchRoute } from './routes.ts';
import type { Method, Query } from './routes.ts';
import { SAXO_GROUP_LIMIT_PER_MIN, SAXO_ORDER_LIMIT_PER_SEC, SAXO_SERVICE_GROUPS } from './venue.ts';
import type { SaxoEnvironment, SaxoServiceGroup } from './venue.ts';

export const DEADLINE_MS = 10_000;
export const MAX_BODY_BYTES = 1_048_576;

// Real network writes to gateway.saxobank.com stay disabled until SIM confirms IOC brackets.
export const SAXO_REAL_WRITES_ENABLED = false;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MINUTE_MS = 60_000;
const SECOND_MS = 1_000;

export interface SaxoCredentials {
  accessToken: string;
}

export interface SaxoSendInput {
  method: Method;
  path: string;
  query?: Query;
  body?: unknown;
  credentials: SaxoCredentials;
  requestId?: string;
  beforeWrite?: () => void;
}

export type SaxoSend = (input: SaxoSendInput) => Promise<unknown>;

export class SaxoStatusError extends BrokerStatusError {
  readonly disclaimerIds: readonly number[];
  constructor(status: number, retryAfter: number | null, code: unknown = null, disclaimerIds: readonly number[] = []) {
    super(status, retryAfter, 'Saxo', code);
    this.disclaimerIds = Object.freeze([...disclaimerIds]);
  }
}

const VENUE = 'Saxo';
const unconfirmed = (reason: string) => new BrokerUnconfirmedError(reason, VENUE);

function parseErrorPayload(text: string): { code: unknown; disclaimerIds: number[] } {
  try {
    const body: unknown = JSON.parse(text);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { code: null, disclaimerIds: [] };
    const record = body as Record<string, unknown>;
    const info = record.ErrorInfo && typeof record.ErrorInfo === 'object' && !Array.isArray(record.ErrorInfo)
      ? record.ErrorInfo as Record<string, unknown>
      : null;
    const code = info?.ErrorCode ?? record.ErrorCode ?? record.errorCode ?? null;
    const rawDisclaimers = Array.isArray(record.PreTradeDisclaimers) ? record.PreTradeDisclaimers
      : Array.isArray(info?.PreTradeDisclaimers) ? info.PreTradeDisclaimers
      : [];
    const disclaimerIds = rawDisclaimers
      .map(item => item && typeof item === 'object' ? (item as Record<string, unknown>).DisclaimerId : null)
      .filter((id): id is number => Number.isSafeInteger(id) && (id as number) > 0);
    return { code, disclaimerIds };
  } catch {
    return { code: null, disclaimerIds: [] };
  }
}

function headerFirst(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function rateLimitResetMs(header: string | string[] | undefined, now: number): number | null {
  const raw = headerFirst(header)?.trim();
  if (!raw) return null;
  if (/^\d{1,12}(?:\.\d+)?$/.test(raw)) {
    const num = Number(raw);
    if (!Number.isFinite(num) || num < 0) return null;
    // Values >= 1e9 are Unix epoch seconds; smaller values are seconds remaining until window reset.
    return num >= 1_000_000_000 ? Math.max(0, Math.ceil(num * 1000 - now)) : Math.ceil(num * 1000);
  }
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

function parseRemaining(header: string | string[] | undefined): number | null {
  const raw = headerFirst(header)?.trim();
  if (!raw || !/^\d{1,9}$/.test(raw)) return null;
  return Number(raw);
}

interface RollingWindow {
  limit: number;
  windowMs: number;
  started: number[];
  pausedUntil: number;
  queue: Promise<void>;
}

function createSaxoRateLimiter(clock: Clock, groupLimit: number, orderLimit: number) {
  const groups = new Map<SaxoServiceGroup, RollingWindow>();
  for (const group of SAXO_SERVICE_GROUPS) {
    groups.set(group, { limit: groupLimit, windowMs: MINUTE_MS, started: [], pausedUntil: 0, queue: Promise.resolve() });
  }
  const orderWindow: RollingWindow = { limit: orderLimit, windowMs: SECOND_MS, started: [], pausedUntil: 0, queue: Promise.resolve() };

  function prune(win: RollingWindow, now: number) {
    while (win.started.length > 0 && win.started[0] <= now - win.windowMs) win.started.shift();
  }

  function waitFor(win: RollingWindow, now: number): number {
    prune(win, now);
    const rateWait = win.started.length >= win.limit ? win.started[0] + win.windowMs - now : 0;
    return Math.max(0, win.pausedUntil - now, rateWait);
  }

  function acquire(group: SaxoServiceGroup, orderWrite: boolean): Promise<void> {
    const win = groups.get(group)!;
    const turn = win.queue.then(async () => {
      for (;;) {
        const now = clock.now();
        const wait = Math.max(waitFor(win, now), orderWrite ? waitFor(orderWindow, now) : 0);
        if (wait <= 0) {
          win.started.push(now);
          if (orderWrite) orderWindow.started.push(now);
          return;
        }
        await clock.sleep(wait);
      }
    });
    win.queue = turn.catch(() => undefined);
    return turn;
  }

  function pauseGroup(group: SaxoServiceGroup, ms: number) {
    const win = groups.get(group)!;
    if (ms > 0) win.pausedUntil = Math.max(win.pausedUntil, clock.now() + ms);
  }

  function pauseOrders(ms: number) {
    if (ms > 0) orderWindow.pausedUntil = Math.max(orderWindow.pausedUntil, clock.now() + ms);
  }

  return { acquire, pauseGroup, pauseOrders };
}

type RequestFn = typeof https.request;

export interface SaxoTransportOptions {
  request?: RequestFn;
  clock?: Clock;
  deadlineMs?: number;
  groupLimitPerMin?: number;
  orderLimitPerSec?: number;
  onRequestStart?: (start: RequestStart) => void;
  environment?: SaxoEnvironment;
  // LIVE order writes stay refused unless liveOrdersArmed is true.
  liveOrdersArmed?: boolean;
  // Local stand-in loopback origin (http://127.0.0.1:<port>) for offline testing.
  standInOrigin?: string;
  retryGetOnRateLimit?: boolean;
}

export function createSaxoTransport({
  request,
  clock = systemClock,
  deadlineMs = DEADLINE_MS,
  groupLimitPerMin = SAXO_GROUP_LIMIT_PER_MIN,
  orderLimitPerSec = SAXO_ORDER_LIMIT_PER_SEC,
  onRequestStart,
  environment = 'sim',
  liveOrdersArmed = false,
  standInOrigin,
  retryGetOnRateLimit = true,
}: SaxoTransportOptions = {}): SaxoSend {
  const limiter = createSaxoRateLimiter(clock, groupLimitPerMin, orderLimitPerSec);
  const defaultRequester: RequestFn = standInOrigin && standInOrigin.startsWith('http://')
    ? (http.request as unknown as RequestFn)
    : https.request;
  const requester = request ?? defaultRequester;
  const isRealNetworkTransport = standInOrigin === undefined && request === undefined;

  function applyRateLimitHeaders(headers: IncomingHttpHeaders, group: SaxoServiceGroup, orderWrite: boolean, statusCode: number) {
    const now = clock.now();
    const groupRem = parseRemaining(headers[`x-ratelimit-${group}minute-remaining`] ?? headers['x-ratelimit-remaining']);
    const groupReset = rateLimitResetMs(headers[`x-ratelimit-${group}minute-reset`] ?? headers['x-ratelimit-reset'], now);
    if (groupRem === 0 && groupReset !== null) limiter.pauseGroup(group, groupReset);

    const sessionRem = parseRemaining(headers['x-ratelimit-session-remaining']);
    const sessionReset = rateLimitResetMs(headers['x-ratelimit-session-reset'], now);
    if (sessionRem === 0 && sessionReset !== null) limiter.pauseGroup(group, sessionReset);

    const orderRem = parseRemaining(headers['x-ratelimit-orderplacement-remaining'] ?? headers['x-ratelimit-orders-remaining']);
    const orderReset = rateLimitResetMs(headers['x-ratelimit-orderplacement-reset'] ?? headers['x-ratelimit-orders-reset'], now);
    if (orderRem === 0 && orderReset !== null) limiter.pauseOrders(orderReset);

    if (statusCode === 429) {
      const hasRetryAfter = headers['retry-after'] !== undefined;
      const retryMs = hasRetryAfter ? retryAfterMs(headers['retry-after'], now) : null;
      const effectiveGroupWait = retryMs ?? groupReset ?? MINUTE_MS;
      if (orderWrite && orderReset !== null && !hasRetryAfter) {
        limiter.pauseOrders(orderReset);
        if (groupRem === 0 || groupReset !== null) limiter.pauseGroup(group, groupReset ?? MINUTE_MS);
      } else {
        limiter.pauseGroup(group, effectiveGroupWait);
        if (orderWrite) limiter.pauseOrders(orderReset ?? Math.min(effectiveGroupWait, retryMs ?? SECOND_MS));
      }
      return retryMs ?? orderReset ?? groupReset ?? MINUTE_MS;
    }
    return null;
  }

  function once(url: URL, method: Method, headers: Record<string, string>, payload: string | undefined, group: SaxoServiceGroup, orderWrite: boolean): Promise<unknown> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let req: ReturnType<RequestFn> | undefined;
      const finish = (error: Error | null, value?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) {
          if (req) req.destroy();
          reject(error);
        } else {
          resolve(value);
        }
      };
      const timer = setTimeout(() => finish(unconfirmed('no answer within the deadline')), deadlineMs);
      try {
        req = requester(url, { method, headers }, res => {
          const status = res.statusCode;
          const rateWait = Number.isInteger(status) ? applyRateLimitHeaders(res.headers, group, orderWrite, status!) : null;
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
              res.destroy();
              finish(unconfirmed('answer larger than 1 MB'));
              return;
            }
            chunks.push(chunk);
          });
          res.on('error', () => finish(unconfirmed('answer interrupted')));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            if (!Number.isInteger(status)) {
              finish(unconfirmed('answer without a status'));
              return;
            }
            if (status! < 200 || status! >= 300) {
              const parsed = parseErrorPayload(text);
              finish(new SaxoStatusError(status!, status === 429 ? rateWait : null, parsed.code, parsed.disclaimerIds));
              return;
            }
            if (text.trim() === '') {
              finish(null, null);
              return;
            }
            try {
              finish(null, JSON.parse(text));
            } catch {
              finish(unconfirmed('answer is not JSON'));
            }
          });
        });
        req.on('error', () => finish(unconfirmed('connection failed')));
        req.end(payload);
      } catch {
        finish(unconfirmed('request could not start'));
      }
    });
  }

  return async function send({ method, path, query, body, credentials, requestId = randomUUID(), beforeWrite }: SaxoSendInput): Promise<unknown> {
    const match = matchRoute({ method, path, query }, environment);
    if (!match) throw new NotSentError(`Saxo route not allowed: ${method} ${path}`);
    if (match.orderWrite) {
      if (environment === 'live' && !liveOrdersArmed) throw new NotSentError('Saxo LIVE order writes are not armed');
      if (isRealNetworkTransport && !SAXO_REAL_WRITES_ENABLED) {
        throw new NotSentError('Saxo real writes are disabled until SIM confirms IOC brackets');
      }
    }
    if (!credentials || typeof credentials.accessToken !== 'string' || !credentials.accessToken.trim()) {
      throw new NotSentError('Saxo access token unavailable');
    }
    if (typeof requestId !== 'string' || !UUID.test(requestId) || requestId.length > 50) {
      throw new NotSentError('Invalid Saxo request id');
    }
    const url = buildSaxoUrl(environment, path, query, standInOrigin);
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers: Record<string, string> = {
      authorization: `Bearer ${credentials.accessToken}`,
      'x-request-id': requestId,
    };
    if (payload !== undefined) headers['content-type'] = 'application/json';

    // GET reads may retry at most once after a 429 wait; writes (POST/PATCH/DELETE) never retry.
    for (let attempt = 0; ; attempt++) {
      await limiter.acquire(match.group, match.orderWrite);
      checkBeforeSend();
      beforeWrite?.();
      const at = clock.now();
      noteRequestStart(at);
      onRequestStart?.({ method, path: url.pathname, attempt: attempt + 1, at });
      try {
        return await once(url, method, headers, payload, match.group, match.orderWrite);
      } catch (error) {
        if (retryGetOnRateLimit && method === 'GET' && attempt === 0 && error instanceof BrokerStatusError && error.status === 429) {
          continue;
        }
        throw error;
      }
    }
  };
}
