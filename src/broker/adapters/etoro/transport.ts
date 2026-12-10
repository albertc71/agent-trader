// eToro's HTTP transport: it sends only routes on the allowlist in routes.ts, with an eToro key pair.
import https from 'node:https';
import { randomUUID } from 'node:crypto';
import { ORIGIN, budgetFor, isRealOrderWrite } from './routes.ts';
import type { Budget, Method, Query } from './routes.ts';
import type { Environment } from '../../../environment.ts';
import { checkBeforeSend, createBudget, noteRequestStart, retryAfterMs, systemClock } from '../../budget.ts';
import type { Clock, RequestStart } from '../../budget.ts';
import { BrokerStatusError, BrokerUnconfirmedError, NotSentError } from '../../errors.ts';

export const DEADLINE_MS = 10_000;
export const MAX_BODY_BYTES = 1_048_576;
export const DEFAULT_LIMITS: Record<Budget, number> = { trading: 20, data: 60, costs: 20 };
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

const VENUE = 'eToro';
const unconfirmed = (reason: string) => new BrokerUnconfirmedError(reason, VENUE);

// eToro names an error answer's cause in its errorCode field; BrokerStatusError decides whether the
// code is safe to keep.
function errorCodeOf(text: string): unknown {
  try {
    const body: unknown = JSON.parse(text);
    return body !== null && typeof body === 'object' ? (body as { errorCode?: unknown }).errorCode : null;
  } catch { return null; }
}

type RequestFn = typeof https.request;

interface TransportOptions {
  request?: RequestFn;
  clock?: Clock;
  deadlineMs?: number;
  // costs may be left out: it takes eToro's 20 a minute.
  limits?: { trading: number; data: number; costs?: number };
  onRequestStart?: (start: RequestStart) => void;
  onProbeRequestStart?: () => Promise<void>;
  // The account this transport may reach: a request on any other account's route is refused here,
  // before the network.
  environment?: Environment;
  // A Real transport places, cancels, closes and edits no order unless it was started armed for
  // the pilot; until then only reads and the costs check reach the Real account.
  realOrdersArmed?: boolean;
  retryGetOnRateLimit?: boolean;
}

export function createTransport({ request = https.request, clock = systemClock, deadlineMs = DEADLINE_MS, limits = DEFAULT_LIMITS, onRequestStart, onProbeRequestStart, environment = 'demo', realOrdersArmed = false, retryGetOnRateLimit = true }: TransportOptions = {}): Send {
  const budgets = { trading: createBudget(limits.trading, clock), data: createBudget(limits.data, clock), costs: createBudget(limits.costs ?? DEFAULT_LIMITS.costs, clock) };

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
      const timer = setTimeout(() => finish(unconfirmed('no answer within the deadline')), deadlineMs);
      try {
        req = request(url, { method, headers }, res => {
          // The pause starts as soon as the 429's headers arrive, so a stalled, oversized or broken
          // body cannot let further requests through or lose the wait.
          if (res.statusCode === 429) budgets[budget].pauseFor(retryAfterMs(res.headers['retry-after'], clock.now()));
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) { res.destroy(); finish(unconfirmed('answer larger than 1 MB')); return; }
            chunks.push(chunk);
          });
          res.on('error', () => finish(unconfirmed('answer interrupted')));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            const status = res.statusCode;
            if (!Number.isInteger(status)) { finish(unconfirmed('answer without a status')); return; }
            if (status! < 200 || status! >= 300) {
              const wait = status === 429 ? retryAfterMs(res.headers['retry-after'], clock.now()) : null;
              finish(new BrokerStatusError(status!, wait, VENUE, errorCodeOf(text)));
              return;
            }
            if (text.trim() === '') { finish(null, null); return; }
            try { finish(null, JSON.parse(text)); } catch { finish(unconfirmed('answer is not JSON')); }
          });
        });
        req.on('error', () => finish(unconfirmed('connection failed')));
        req.end(payload);
      } catch {
        finish(unconfirmed('request could not start'));
      }
    });
  }

  return async function send({ method, path, query, body, credentials, requestId = randomUUID(), beforeWrite }: SendInput): Promise<unknown> {
    const budget = budgetFor({ method, path, query }, environment);
    if (!budget) throw new NotSentError('eToro route not allowed');
    if (environment === 'real' && !realOrdersArmed && isRealOrderWrite({ method, path })) throw new NotSentError('Real order writes are not armed');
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
      checkBeforeSend();
      beforeWrite?.();
      const at = clock.now();
      noteRequestStart(at);
      onRequestStart?.({ method, path: url.pathname, attempt: attempt + 1, at });
      if (onProbeRequestStart) await onProbeRequestStart();
      try {
        return await once(url, method, headers, payload, budget);
      } catch (error) {
        if (retryGetOnRateLimit && error instanceof BrokerStatusError && error.status === 429 && method === 'GET' && attempt === 0) continue;
        throw error;
      }
    }
  };
}
