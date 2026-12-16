// The Saxo OpenAPI session: OAuth 2.0 Authorization Code Grant with PKCE, dynamic single-flight token
// refresh, and the pause that stops all trading the moment the session cannot be trusted.
//
// Trading is allowed only in the confirmed "active" state: a fresh browser sign-in, then
// /port/v1/clients/me and /port/v1/accounts/me matching the configured account, then order-journal
// reconciliation. Any loss of authority (refresh token expired, 401 or invalid_grant, session reset,
// 403 not enabled for trading, an Akamai 403, delayed quotes, a failed token write) pauses the session
// at once: no token request is made again, every buy and close is refused, resting stops stay at Saxo,
// and the person is told to sign in. Only a new sign-in and confirmation lift it.
import type { Clock } from '../../budget.ts';
import { systemClock } from '../../budget.ts';
import { NotSentError } from '../../errors.ts';
import { checkSaxoLiveSeparate, readSaxoAppKey, readSaxoSession, writeSaxoSession } from '../../../secrets.ts';
import type { EntryConstructor, SaxoStoredSession } from '../../../secrets.ts';
import { authorizeUrl, codeChallenge, newCodeVerifier, newState, SAXO_AUTH_ORIGIN, startLoopbackListener } from './pkce.ts';
import { SIGN_IN_TITLE } from './session-alert.ts';
import type { SaxoSessionNotifier } from './session-alert.ts';
import { saxoRoutes } from './routes.ts';
import { SaxoStatusError } from './transport.ts';
import type { SaxoCredentials, SaxoSend, SaxoSendInput } from './transport.ts';
import type { SaxoEnvironment } from './venue.ts';
import type { SaxoVault } from './broker.ts';

// Saxo access tokens last about 1,200 s and refresh tokens about 2,400 s, but the exact values come
// from every token response. The refresh runs at this share of expires_in (the spec's 75 to 80 percent).
export const REFRESH_FRACTION = 0.775;
const TOKEN_DEADLINE_MS = 10_000;

export type SaxoPauseReason =
  | 'refresh-expired' | 'invalid-grant' | 'refresh-failed' | 'invalid-response' | 'persist-failed'
  | 'unauthorized' | 'session-reset' | 'read-only' | 'akamai' | 'delayed-quotes' | 'account-mismatch';

// After these, Saxo or its edge has refused us or the token is gone, so even reads stop: more traffic
// can only deepen an Akamai block or repeat a rejected token.
const TRAFFIC_STOPPED: ReadonlySet<SaxoPauseReason> = new Set([
  'refresh-expired', 'invalid-grant', 'refresh-failed', 'invalid-response', 'persist-failed', 'unauthorized', 'session-reset', 'akamai',
]);

export type SaxoSessionStatus = 'signed-out' | 'unconfirmed' | 'active' | 'expired' | 'paused';

export interface SaxoSessionOptions {
  environment: SaxoEnvironment;
  Entry: EntryConstructor;
  // The configured account every confirmation must match.
  accountKey: string;
  accountSubType?: string;
  clientKey?: string;
  // Unguarded transport for the two confirmation reads.
  send: SaxoSend;
  // Order-journal reconciliation that must finish before trading resumes; confirm() fails without it.
  reconcile?: () => Promise<void>;
  notifier?: SaxoSessionNotifier;
  clock?: Clock;
  fetch?: typeof fetch;
  // Loopback origin of the OAuth stand-in; Saxo's own hosts are used otherwise.
  oauthOrigin?: string;
  schedule?: (fn: () => void, delayMs: number) => () => void;
  // Receives the authorize URL; the person opens it in their own browser.
  present?: (url: string) => void;
  signInTimeoutMs?: number;
}

interface TokenResult { accessToken: string; refreshToken: string; expiresIn: number; refreshExpiresIn: number }

class TokenError extends Error {
  readonly reason: SaxoPauseReason;
  constructor(reason: SaxoPauseReason, message: string) {
    super(message);
    this.name = 'TokenError';
    this.reason = reason;
  }
}

const defaultSchedule = (fn: () => void, delayMs: number) => {
  const timer = setTimeout(fn, Math.min(delayMs, 2 ** 31 - 1));
  timer.unref();
  return () => clearTimeout(timer);
};

const isLoopback = (origin: string) => {
  const url = new URL(origin);
  return url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
};

const dayOf = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const record = (value: unknown): Record<string, any> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : null;

export function createSaxoSession(options: SaxoSessionOptions) {
  const { environment, Entry, accountKey, accountSubType, clientKey, send: rawSend, reconcile } = options;
  const clock = options.clock ?? systemClock;
  const doFetch = options.fetch ?? fetch;
  const schedule = options.schedule ?? defaultSchedule;
  if (options.oauthOrigin !== undefined && !isLoopback(options.oauthOrigin)) throw new TypeError('The Saxo OAuth origin override must be a loopback address');
  const origin = options.oauthOrigin ?? SAXO_AUTH_ORIGIN[environment];

  // A LIVE session never starts beside a SIM key, token or code_verifier of the same value.
  if (environment === 'live') checkSaxoLiveSeparate(Entry);
  const appKey = () => readSaxoAppKey(Entry, environment);

  let rec: SaxoStoredSession | null = readSaxoSession(Entry, environment);
  let pause: { reason: SaxoPauseReason; at: number } | null = rec?.pause ? { reason: rec.pause.reason as SaxoPauseReason, at: rec.pause.at } : null;
  let inflight: Promise<void> | null = null;
  let cancelTimer: (() => void) | null = null;
  let noticeDay: string | null = rec?.lastWeeklyNoticeOn ?? null;

  const refreshDueAt = (r: SaxoStoredSession) => r.issuedAt + r.expiresInSeconds * 1000 * REFRESH_FRACTION;

  function status(): SaxoSessionStatus {
    if (pause) return 'paused';
    if (!rec) return 'signed-out';
    if (rec.confirmedAt === null) return 'unconfirmed';
    const now = clock.now();
    return now >= rec.accessExpiresAt && now >= rec.refreshExpiresAt ? 'expired' : 'active';
  }

  function persist(next: SaxoStoredSession) {
    writeSaxoSession(Entry, environment, next);
    rec = next;
  }

  function raisePause(reason: SaxoPauseReason) {
    if (pause) return;
    pause = { reason, at: clock.now() };
    cancelTimer?.();
    cancelTimer = null;
    if (rec) {
      const paused = { ...rec, confirmedAt: null, signInPending: false, pause };
      try { persist(paused); } catch { rec = paused; }
    }
    try { options.notifier?.alert({ environment, title: SIGN_IN_TITLE, reason, at: pause.at }); } catch { /* the pause stands without the alert */ }
  }

  function scheduleRefresh() {
    cancelTimer?.();
    cancelTimer = null;
    if (!rec || pause) return;
    const delay = Math.max(1000, refreshDueAt(rec) - clock.now());
    cancelTimer = schedule(() => { void maintain(); }, delay);
  }

  async function tokenRequest(params: Record<string, string>): Promise<TokenResult> {
    let response: Response;
    try {
      response = await doFetch(new URL('/token', origin), {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams(params).toString(),
        signal: AbortSignal.timeout(TOKEN_DEADLINE_MS),
        redirect: 'error',
      });
    } catch {
      throw new TokenError('refresh-failed', 'Saxo token request failed to reach the server');
    }
    const text = await response.text().catch(() => '');
    if (!response.ok) {
      const reason: SaxoPauseReason = response.status === 400 || response.status === 401 ? 'invalid-grant'
        : response.status === 403 ? 'akamai' : 'refresh-failed';
      throw new TokenError(reason, `Saxo token endpoint answered HTTP ${response.status}`);
    }
    let body: Record<string, any> | null = null;
    try { body = record(JSON.parse(text)); } catch { body = null; }
    const good = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
    if (!body || typeof body.access_token !== 'string' || !body.access_token || typeof body.refresh_token !== 'string' || !body.refresh_token ||
        !good(body.expires_in) || !good(body.refresh_token_expires_in)) {
      throw new TokenError('invalid-response', 'Saxo token answer lacks tokens or exact expiry times');
    }
    return { accessToken: body.access_token, refreshToken: body.refresh_token, expiresIn: body.expires_in, refreshExpiresIn: body.refresh_token_expires_in };
  }

  function recordFrom(tokens: TokenResult, base: Pick<SaxoStoredSession, 'codeVerifier' | 'accountKey' | 'confirmedAt' | 'pause' | 'signInPending' | 'lastWeeklyNoticeOn'>): SaxoStoredSession {
    const now = clock.now();
    return {
      version: 1,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      codeVerifier: base.codeVerifier,
      issuedAt: now,
      expiresInSeconds: tokens.expiresIn,
      refreshExpiresInSeconds: tokens.refreshExpiresIn,
      accessExpiresAt: now + tokens.expiresIn * 1000,
      refreshExpiresAt: now + tokens.refreshExpiresIn * 1000,
      accountKey: base.accountKey,
      confirmedAt: base.confirmedAt,
      pause: base.pause,
      signInPending: base.signInPending,
      lastWeeklyNoticeOn: base.lastWeeklyNoticeOn,
    };
  }

  // One refresh at a time: callers arriving while it runs wait for the same promise, and the rotated
  // tokens are written to the key store (and read back) before that promise resolves, so no waiter
  // can see a token whose refresh token was not kept. A failed refresh pauses and is never retried.
  function refresh(): Promise<void> {
    if (inflight) return inflight;
    inflight = (async () => {
      const current = rec;
      if (pause) throw new Error(`Saxo session paused: ${pause.reason}`);
      if (!current) throw new Error('Saxo session unavailable: sign in first');
      if (clock.now() >= current.refreshExpiresAt) {
        raisePause('refresh-expired');
        throw new Error('Saxo refresh token expired');
      }
      let tokens: TokenResult;
      try {
        tokens = await tokenRequest({
          grant_type: 'refresh_token',
          refresh_token: current.refreshToken,
          client_id: appKey(),
          code_verifier: current.codeVerifier,
        });
      } catch (error) {
        raisePause(error instanceof TokenError ? error.reason : 'refresh-failed');
        throw error;
      }
      try {
        persist(recordFrom(tokens, current));
      } catch (error) {
        raisePause('persist-failed');
        throw error;
      }
      scheduleRefresh();
    })().finally(() => { inflight = null; });
    return inflight;
  }

  async function accessToken(): Promise<string> {
    if (pause && TRAFFIC_STOPPED.has(pause.reason)) throw new Error(`Saxo session paused: ${pause.reason}`);
    if (!rec) throw new Error('Saxo session unavailable: sign in first');
    if (!pause && clock.now() >= refreshDueAt(rec)) await refresh();
    if (!rec || clock.now() >= rec.accessExpiresAt) throw new Error('Saxo access token expired');
    return rec.accessToken;
  }

  const vault: SaxoVault = Object.freeze({
    async read(): Promise<SaxoCredentials> { return { accessToken: await accessToken() }; },
    // The one door to every order write. Only a confirmed, unpaused session passes.
    async write(): Promise<SaxoCredentials> {
      const now = status();
      if (now !== 'active') throw new NotSentError(`Saxo trading is ${now === 'paused' ? `paused (${pause!.reason})` : now}; sign in and confirm the account`);
      return { accessToken: await accessToken() };
    },
  });

  function observe(error: unknown) {
    if (!(error instanceof SaxoStatusError) || !error.denial) return;
    raisePause(error.denial);
  }

  const ORDER_PATH = /^\/trade\/v2\/orders(?:\/(?!precheck$).*)?$/;

  // Wraps the transport used for trading: nothing is sent once the session has stopped traffic, an
  // order write is refused unless the session is active, and any denial pauses the session.
  function guardSend(send: SaxoSend): SaxoSend {
    return async (input: SaxoSendInput) => {
      if (pause && TRAFFIC_STOPPED.has(pause.reason)) throw new NotSentError(`Saxo traffic stopped (${pause.reason}); sign in again`);
      if (input.method !== 'GET' && ORDER_PATH.test(input.path) && status() !== 'active') {
        throw new NotSentError('Saxo order writes are refused until the session is signed in and confirmed');
      }
      try {
        return await send(input);
      } catch (error) {
        observe(error);
        throw error;
      }
    };
  }

  // The Real engine reports a delayed quote; LIVE buys on delayed prices stop until a new sign-in
  // shows the market-data entitlement is back.
  function reportDelayedQuote() { raisePause('delayed-quotes'); }

  async function signIn(): Promise<void> {
    const clientId = appKey();
    if (environment === 'live') checkSaxoLiveSeparate(Entry);
    const verifier = newCodeVerifier();
    const state = newState();
    const listener = await startLoopbackListener(state, options.signInTimeoutMs);
    let code: string;
    try {
      options.present?.(authorizeUrl({ environment, clientId, redirectUri: listener.redirectUri, challenge: codeChallenge(verifier), state, origin }).toString());
      code = await listener.code;
    } finally {
      await listener.close();
    }
    const tokens = await tokenRequest({
      grant_type: 'authorization_code',
      code,
      redirect_uri: listener.redirectUri,
      client_id: clientId,
      code_verifier: verifier,
    });
    // The pause stays in the record until confirm() passes.
    persist(recordFrom(tokens, { codeVerifier: verifier, accountKey, confirmedAt: null, pause, signInPending: true, lastWeeklyNoticeOn: noticeDay }));
    // A reused session has no refresh timer until confirmation, so the access token cannot lapse unseen.
    if (!pause) scheduleRefresh();
  }

  type Confirmation = { ok: true } | { ok: false; reason: string };

  // Compares the signed-in account with the configured AccountKey and AccountSubType through
  // /port/v1/clients/me and /port/v1/accounts/me. A mismatch pauses; it changes nothing else.
  async function verifyAccount(): Promise<Confirmation> {
    if (!rec || !rec.signInPending) return { ok: false, reason: 'a fresh browser sign-in is required first' };
    const credentials: SaxoCredentials = { accessToken: rec.accessToken };
    try {
      const client = record(await rawSend({ ...saxoRoutes.clientsMe(), credentials }));
      const accounts = record(await rawSend({ ...saxoRoutes.accountsMe(), credentials }));
      const list = Array.isArray(accounts?.Data) ? accounts.Data.map(record).filter((a): a is Record<string, any> => !!a) : [];
      const match = list.find(a => a.AccountKey === accountKey && a.Active !== false);
      const clientOk = typeof client?.ClientKey === 'string' && (clientKey === undefined || client.ClientKey === clientKey);
      if (!clientOk || !match || (accountSubType !== undefined && match.AccountSubType !== accountSubType)) {
        raisePause('account-mismatch');
        return { ok: false, reason: 'the signed-in Saxo account does not match the configured AccountKey and AccountSubType' };
      }
    } catch (error) {
      observe(error);
      return { ok: false, reason: 'account confirmation failed' };
    }
    return { ok: true };
  }

  async function confirm(): Promise<Confirmation> {
    const account = await verifyAccount();
    if (!account.ok) return account;
    try {
      if (!reconcile) throw new Error('no reconciliation');
      await reconcile();
    } catch {
      return { ok: false, reason: 'order journal reconciliation failed' };
    }
    // The pause is lifted only here, after sign-in, account match and reconciliation all passed.
    pause = null;
    persist({ ...rec!, accountKey, confirmedAt: clock.now(), pause: null, signInPending: false });
    try { options.notifier?.clear(environment); } catch { /* nothing to clear */ }
    scheduleRefresh();
    return { ok: true };
  }

  // Timer entry: refresh once the proactive point has passed, and give the Monday notice.
  async function maintain(): Promise<void> {
    weeklyNotice();
    if (!rec || pause || clock.now() < refreshDueAt(rec)) return;
    try { await refresh(); } catch { /* refresh paused the session and alerted */ }
  }

  function weeklyNotice() {
    const now = clock.now();
    if (new Date(now).getDay() !== 1) return;
    const day = dayOf(now);
    if (noticeDay === day) return;
    noticeDay = day;
    if (rec) try { persist({ ...rec, lastWeeklyNoticeOn: day }); } catch { /* the notice day is kept in memory */ }
    try { options.notifier?.notice(environment, 'Monday: sign in to Saxo UK to keep the week\'s session fresh'); } catch { /* notice only */ }
  }

  function start() {
    weeklyNotice();
    scheduleRefresh();
  }

  function stop() {
    cancelTimer?.();
    cancelTimer = null;
  }

  return Object.freeze({
    status,
    pauseReason: () => pause?.reason ?? null,
    vault,
    guardSend,
    reportDelayedQuote,
    signIn,
    verifyAccount,
    confirm,
    maintain,
    start,
    stop,
  });
}

export type SaxoSession = ReturnType<typeof createSaxoSession>;
