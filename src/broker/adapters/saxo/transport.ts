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
import { isDisclaimerResponse, SAXO_DISCLAIMER_PATH } from './disclaimer-review.ts';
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
  // Called as soon as the response headers show a denial, before its body arrives.
  onDenial?: (denial: SaxoDenial) => void;
}

export type SaxoSend = (input: SaxoSendInput) => Promise<unknown>;

// Why Saxo or the edge in front of it refused a request, beyond the bare status: each one means
// the session cannot go on trading until a person signs in again or fixes the app's rights.
export type SaxoDenial = 'unauthorized' | 'session-reset' | 'read-only' | 'akamai';

// A 403 from the Akamai edge is an HTML or plain-text page, not Saxo's JSON ErrorInfo. Akamai marks its
// answers with a header; a JSON answer is Saxo's own permission error even when it came through the
// edge, so only a non-JSON 403 counts. text is null when the body never arrived whole: the status and
// headers alone still carry a 401 and an Akamai page.
export function classifyDenial(status: number, text: string | null, headers: IncomingHttpHeaders): SaxoDenial | null {
  const type = headerFirst(headers['content-type']) ?? '';
  const jsonType = /json/i.test(type);
  const edgeHeader = headers['x-akamai-request-id'] !== undefined || headers['akamai-grn'] !== undefined || /akamai/i.test(headerFirst(headers.server) ?? '');
  if (text !== null) {
    if (status === 403 && /not\s*enabled\s*for\s*trading|NotEnabledForTrading/i.test(text)) return 'read-only';
    if ((status === 401 || status === 403) && /session[\s_-]*reset|SessionReset/i.test(text)) return 'session-reset';
  }
  if (status === 403) {
    const trimmed = text?.trimStart() ?? null;
    const json = jsonType || (trimmed !== null && (trimmed.startsWith('{') || trimmed.startsWith('[')));
    if (!json && (edgeHeader || (text !== null && /access denied|reference\s*#|akamai/i.test(text)))) return 'akamai';
  }
  if (status === 401) return 'unauthorized';
  return null;
}

export class SaxoStatusError extends BrokerStatusError {
  readonly disclaimerContext: string | null;
  readonly disclaimerTokens: readonly string[];
  readonly denial: SaxoDenial | null;
  constructor(
    status: number,
    retryAfter: number | null,
    code: unknown = null,
    disclaimerContext: string | null = null,
    disclaimerTokens: readonly string[] = [],
    denial: SaxoDenial | null = null,
  ) {
    super(status, retryAfter, 'Saxo', code);
    this.denial = denial;
    this.disclaimerContext = disclaimerContext;
    this.disclaimerTokens = Object.freeze([...disclaimerTokens]);
  }
}

const VENUE = 'Saxo';
const unconfirmed = (reason: string) => new BrokerUnconfirmedError(reason, VENUE);

export function extractPreTradeDisclaimers(raw: unknown): { hasDisclaimers: boolean; context: string | null; tokens: string[] } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { hasDisclaimers: false, context: null, tokens: [] };
  const record = raw as Record<string, unknown>;
  const info = record.ErrorInfo && typeof record.ErrorInfo === 'object' && !Array.isArray(record.ErrorInfo)
    ? record.ErrorInfo as Record<string, unknown>
    : null;
  const candidate = record.PreTradeDisclaimers ?? info?.PreTradeDisclaimers;
  const discObj = candidate && typeof candidate === 'object' && !Array.isArray(candidate) ? candidate as Record<string, unknown> : null;
  const rawContext = discObj?.DisclaimerContext ?? record.DisclaimerContext ?? info?.DisclaimerContext;
  const context = typeof rawContext === 'string' && rawContext.trim() ? rawContext.trim() : null;
  const rawTokens = Array.isArray(discObj?.DisclaimerTokens) ? discObj.DisclaimerTokens
    : Array.isArray(record.DisclaimerTokens) ? record.DisclaimerTokens
    : Array.isArray(info?.DisclaimerTokens) ? info.DisclaimerTokens
    : [];
  const tokens = rawTokens
    .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    .map(t => t.trim());
  const hasDisclaimers = discObj !== null || tokens.length > 0;
  return { hasDisclaimers, context, tokens };
}

function parseErrorPayload(text: string): { code: unknown; disclaimerContext: string | null; disclaimerTokens: string[] } {
  try {
    const body: unknown = JSON.parse(text);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { code: null, disclaimerContext: null, disclaimerTokens: [] };
    const record = body as Record<string, unknown>;
    const info = record.ErrorInfo && typeof record.ErrorInfo === 'object' && !Array.isArray(record.ErrorInfo)
      ? record.ErrorInfo as Record<string, unknown>
      : null;
    const code = info?.ErrorCode ?? record.ErrorCode ?? record.errorCode ?? null;
    const disc = extractPreTradeDisclaimers(record);
    return { code, disclaimerContext: disc.context, disclaimerTokens: disc.tokens };
  } catch {
    return { code: null, disclaimerContext: null, disclaimerTokens: [] };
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

  function pauseAll(ms: number) {
    if (ms <= 0) return;
    const until = clock.now() + ms;
    for (const win of groups.values()) win.pausedUntil = Math.max(win.pausedUntil, until);
    orderWindow.pausedUntil = Math.max(orderWindow.pausedUntil, until);
  }

  return { acquire, pauseGroup, pauseOrders, pauseAll };
}

type RequestFn = typeof https.request;

export interface SaxoTransportOptions {
  request?: RequestFn;
  clock?: Clock;
  deadlineMs?: number;
  onRequestStart?: (start: RequestStart) => void;
  environment?: SaxoEnvironment;
  // LIVE order writes stay refused unless liveOrdersArmed is true.
  liveOrdersArmed?: boolean;
  // Local stand-in loopback origin (http://127.0.0.1:<port>) for offline testing.
  standInOrigin?: string;
  operatorDisclaimerResponses?: boolean;
  marketDataPermitted?: () => boolean;
}

export function createSaxoTransport({
  request,
  clock = systemClock,
  deadlineMs = DEADLINE_MS,
  onRequestStart,
  environment = 'sim',
  liveOrdersArmed = false,
  standInOrigin,
  operatorDisclaimerResponses = false, marketDataPermitted,
}: SaxoTransportOptions = {}): SaxoSend {
  const limiter = createSaxoRateLimiter(clock, SAXO_GROUP_LIMIT_PER_MIN, SAXO_ORDER_LIMIT_PER_SEC);
  const defaultRequester: RequestFn = standInOrigin && standInOrigin.startsWith('http://')
    ? (http.request as unknown as RequestFn)
    : https.request;
  const requester = request ?? defaultRequester;
  // Real-network lock follows destination (absence of standInOrigin), never whether request is injected.
  const isRealNetworkDestination = standInOrigin === undefined;

  function applyRateLimitHeaders(headers: IncomingHttpHeaders, group: SaxoServiceGroup, orderWrite: boolean, statusCode: number) {
    const now = clock.now();
    const sessionRem = parseRemaining(headers['x-ratelimit-session-remaining'] ?? headers['x-ratelimit-remaining']);
    const sessionReset = rateLimitResetMs(headers['x-ratelimit-session-reset'] ?? headers['x-ratelimit-reset'], now);
    if (sessionRem === 0 && sessionReset !== null) limiter.pauseGroup(group, sessionReset);

    const sessionOrdersRem = parseRemaining(headers['x-ratelimit-sessionorders-remaining']);
    const sessionOrdersReset = rateLimitResetMs(headers['x-ratelimit-sessionorders-reset'], now);
    if (sessionOrdersRem === 0 && sessionOrdersReset !== null) limiter.pauseOrders(sessionOrdersReset);

    const appDayRem = parseRemaining(headers['x-ratelimit-appday-remaining']);
    const appDayReset = rateLimitResetMs(headers['x-ratelimit-appday-reset'], now);
    if (appDayRem === 0 && appDayReset !== null) limiter.pauseAll(appDayReset);

    if (statusCode === 429) {
      const hasRetryAfter = headers['retry-after'] !== undefined;
      const retryMs = hasRetryAfter ? retryAfterMs(headers['retry-after'], now) : null;
      const exhaustedAppDay = appDayRem === 0 ? appDayReset : null;
      const exhaustedSession = sessionRem === 0 ? sessionReset : null;
      const exhaustedOrder = orderWrite && sessionOrdersRem === 0 ? sessionOrdersReset : null;
      // Pause a dimension only when that dimension's Remaining quota is 0 (or retry-after was sent).
      const effectiveGroupWait = retryMs ?? exhaustedAppDay ?? exhaustedSession;
      if (effectiveGroupWait !== null && effectiveGroupWait > 0) {
        if (exhaustedAppDay !== null && exhaustedAppDay >= effectiveGroupWait) limiter.pauseAll(exhaustedAppDay);
        else limiter.pauseGroup(group, effectiveGroupWait);
      } else if (!orderWrite && retryMs === null && exhaustedOrder === null && exhaustedSession === null && exhaustedAppDay === null) {
        limiter.pauseGroup(group, MINUTE_MS);
      }
      if (orderWrite) {
        const orderWait = exhaustedOrder !== null && retryMs !== null
          ? Math.max(exhaustedOrder, retryMs)
          : exhaustedOrder ?? retryMs ?? (sessionOrdersRem === null ? sessionOrdersReset : null) ?? SECOND_MS;
        limiter.pauseOrders(orderWait);
      }
      return retryMs ?? exhaustedOrder ?? exhaustedSession ?? exhaustedAppDay ?? MINUTE_MS;
    }
    return null;
  }

  function once(url: URL, method: Method, headers: Record<string, string>, payload: string | undefined, group: SaxoServiceGroup, orderWrite: boolean, onDenial?: (denial: SaxoDenial) => void): Promise<unknown> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let headerDenial: SaxoDenial | null = null;
      let headerStatus = 0;
      let req: ReturnType<RequestFn> | undefined;
      // A response that ends badly after its headers is still a refusal when the headers say so.
      const incomplete = (reason: string) => headerDenial
        ? new SaxoStatusError(headerStatus, null, null, null, [], headerDenial)
        : unconfirmed(reason);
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
      const timer = setTimeout(() => finish(incomplete('no answer within the deadline')), deadlineMs);
      try {
        req = requester(url, { method, headers }, res => {
          const status = res.statusCode;
          if (Number.isInteger(status) && (status === 401 || status === 403)) {
            headerStatus = status!;
            headerDenial = classifyDenial(status!, null, res.headers);
            // Told at once, so other requests stop without waiting for this body.
            if (headerDenial) onDenial?.(headerDenial);
          }
          const rateWait = Number.isInteger(status) ? applyRateLimitHeaders(res.headers, group, orderWrite, status!) : null;
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
              res.destroy();
              finish(incomplete('answer larger than 1 MB'));
              return;
            }
            chunks.push(chunk);
          });
          res.on('error', () => finish(incomplete('answer interrupted')));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            if (!Number.isInteger(status)) {
              finish(unconfirmed('answer without a status'));
              return;
            }
            if (status! < 200 || status! >= 300) {
              const parsed = parseErrorPayload(text);
              finish(new SaxoStatusError(status!, status === 429 ? rateWait : null, parsed.code, parsed.disclaimerContext, parsed.disclaimerTokens, classifyDenial(status!, text, res.headers)));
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
        req.on('error', () => finish(incomplete('connection failed')));
        req.end(payload);
      } catch {
        finish(unconfirmed('request could not start'));
      }
    });
  }

  return async function send({ method, path, query, body, credentials, requestId = randomUUID(), beforeWrite, onDenial }: SaxoSendInput): Promise<unknown> {
    // Only the operator review transport can register legal responses, separate from order writes.
    const review = operatorDisclaimerResponses && method === 'POST' &&
      path === SAXO_DISCLAIMER_PATH && query === undefined && isDisclaimerResponse(body);
    const match = review ? { group: 'dm' as const, orderWrite: false } : matchRoute({ method, path, query }, environment);
    if (!match) throw new NotSentError(`Saxo route not allowed: ${method} ${path}`);
    if (match.orderWrite) {
      if (environment === 'live' && !liveOrdersArmed) throw new NotSentError('Saxo LIVE order writes are not armed');
      if (isRealNetworkDestination && !SAXO_REAL_WRITES_ENABLED) {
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
      // Session confirmation can reconcile old orders and look up FX independently of the poller.
      if (marketDataPermitted && (match.group === 'ref' || match.group === 'chart' || path.startsWith('/trade/v1/infoprices')) && !marketDataPermitted()) {
        throw new NotSentError('Saxo market data requires the configured account’s feed permission');
      }
      beforeWrite?.();
      const at = clock.now();
      noteRequestStart(at);
      onRequestStart?.({ method, path: url.pathname, attempt: attempt + 1, at });
      try {
        return await once(url, method, headers, payload, match.group, match.orderWrite, onDenial);
      } catch (error) {
        if (method === 'GET' && attempt === 0 && error instanceof BrokerStatusError && error.status === 429) {
          continue;
        }
        throw error;
      }
    }
  };
}
