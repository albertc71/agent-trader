// The Saxo OpenAPI session: OAuth 2.0 Authorization Code Grant with PKCE, dynamic single-flight token
// refresh, and the pause that stops all trading the moment the session cannot be trusted.
//
// Trading is allowed only in the confirmed "active" state: a fresh browser sign-in, then
// /port/v1/clients/me and /port/v1/accounts/me matching the configured account, then order-journal
// reconciliation. Any loss of authority (refresh token expired, 401 or invalid_grant, session reset,
// 403 not enabled for trading, an Akamai 403, delayed quotes, a failed token write) pauses the session
// at once: no token request is made again, every buy and close is refused, resting stops stay at Saxo,
// and the person is told to sign in. Only a new sign-in and confirmation lift it.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { Clock } from '../../budget.ts';
import { systemClock } from '../../budget.ts';
import { NotSentError } from '../../errors.ts';
import { checkSaxoLiveSeparate, readSaxoAppKey, readSaxoSession, writeSaxoSession } from '../../../secrets.ts';
import type { EntryConstructor, SaxoStoredSession } from '../../../secrets.ts';
import { authorizeUrl, codeChallenge, newCodeVerifier, newState, SAXO_AUTH_ORIGIN, startLoopbackListener } from './pkce.ts';
import { SIGN_IN_TITLE } from './session-alert.ts';
import { createFileSessionGuard } from './session-guard.ts';
import type { SaxoSessionGuard } from './session-guard.ts';
import type { SaxoSessionNotifier } from './session-alert.ts';
import { isOrderWrite, saxoRoutes } from './routes.ts';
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
  // Order-journal reconciliation that must finish before trading resumes. It answers true only when every
  // lookup of the round succeeded (the journal's reconcile reports each failed one); confirm() fails
  // without that. Its reads go through the guarded transport, which lets them pass while it runs.
  // stillCurrent throws once this round no longer speaks for the sign-in: pass it as the journal's write guard.
  reconcile?: (stillCurrent: () => void) => Promise<boolean>;
  // Cross-process lock and pause marker; files under the operator's home by default.
  guard?: SaxoSessionGuard;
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

// An operation that was overtaken by a pause, a new sign-in or another writer of the stored session
// and so must not publish anything.
class SupersededError extends Error {
  constructor(message = 'Saxo session changed while this step ran') {
    super(message);
    this.name = 'SupersededError';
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

const HOUR_MS = 3_600_000;
const record = (value: unknown): Record<string, any> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : null;

export function createSaxoSession(options: SaxoSessionOptions) {
  const { environment, Entry, accountKey, accountSubType, clientKey, send: rawSend, reconcile } = options;
  const clock = options.clock ?? systemClock;
  const doFetch = options.fetch ?? fetch;
  const schedule = options.schedule ?? defaultSchedule;
  if (options.oauthOrigin !== undefined && !isLoopback(options.oauthOrigin)) throw new TypeError('The Saxo OAuth origin override must be a loopback address');
  const origin = options.oauthOrigin ?? SAXO_AUTH_ORIGIN[environment];
  const guard = options.guard ?? createFileSessionGuard(environment);
  const identity = JSON.stringify([accountKey, accountSubType ?? null, clientKey ?? null]);

  const appKey = () => readSaxoAppKey(Entry, environment);

  let rec: SaxoStoredSession | null = null;
  let pause: { reason: SaxoPauseReason; at: number } | null = null;
  // Bumped by every pause, sign-in, confirmation and adoption of another writer's record. A step that
  // began under an older generation must not publish its result.
  let generation = 0;
  let inflight: Promise<void> | null = null;
  let cancelRefreshTimer: (() => void) | null = null;
  let cancelNoticeTimer: (() => void) | null = null;
  let stopped = false;
  // Set for the calls made by one confirmation's journal reconciliation, and no others: their reads pass
  // although the old pause still stops traffic, and any failed one fails that confirmation.
  const recovery = new AsyncLocalStorage<{ failed: boolean; done: boolean; signIn: string }>();
  let confirming: Promise<Confirmation> | null = null;
  let signInAttempt = 0;
  let noticeDay: string | null = null;

  const refreshDueAt = (r: SaxoStoredSession) => r.issuedAt + r.expiresInSeconds * 1000 * REFRESH_FRACTION;

  const signInOf = (r: SaxoStoredSession | null) => r ? createHash('sha256').update(r.codeVerifier).digest('hex').slice(0, 16) : '';

  function load(stored: SaxoStoredSession | null) {
    rec = stored;
    noticeDay = stored?.lastWeeklyNoticeOn ?? noticeDay;
    // A record found mid-rotation may have spent its refresh token without storing the successor.
    pause = stored?.pause ? { reason: stored.pause.reason as SaxoPauseReason, at: stored.pause.at }
      : stored?.rotating ? { reason: 'persist-failed', at: stored.issuedAt } : null;
    generation++;
    applySharedStop();
  }

  // A stop the key store could not record lives in the shared marker, which another process may write
  // without changing the record: it is read on every authority check, not only when the record changes.
  function applySharedStop() {
    const stop = guard.stop();
    if (!stop) return;
    if (!pause) {
      pause = { reason: stop.reason as SaxoPauseReason, at: clock.now() };
      generation++;
    }
    // The sign-in the stop denied can never be confirmed; a later one can.
    if (rec?.signInPending && stop.signIn === signInOf(rec)) {
      rec = { ...rec, signInPending: false };
      generation++;
    }
  }

  // Adopts another writer's newer record (the sign-in command, another engine) instead of acting on a stale copy.
  function syncFromStore(): boolean {
    let stored: SaxoStoredSession | null;
    // An unreadable key store stops trading: the stored session can no longer be checked.
    try { stored = readSaxoSession(Entry, environment); } catch { raisePause('persist-failed'); return false; }
    if ((stored?.revision ?? 0) === (rec?.revision ?? 0)) {
      applySharedStop();
      return false;
    }
    load(stored);
    scheduleRefresh();
    return true;
  }

  // Compare and write as one step across processes, so two writers never both act on the same revision
  // (and so never both spend one refresh token). A confirmation also lifts the shared stop, under the
  // same lock and only after the confirmed record is stored: the marker is set first, so a write, a
  // read-back or a removal that fails leaves trading off.
  function persist(next: SaxoStoredSession, confirming = false) {
    guard.exclusive(() => {
      const stored = readSaxoSession(Entry, environment);
      if ((stored?.revision ?? 0) !== (rec?.revision ?? 0)) {
        load(stored);
        scheduleRefresh();
        throw new SupersededError('Saxo session was changed by another process');
      }
      const written = { ...next, revision: (rec?.revision ?? 0) + 1 };
      const own = { reason: 'persist-failed', signIn: signInOf(next) };
      if (confirming) {
        if (guard.stop()?.signIn === own.signIn) throw new SupersededError('Saxo trading was stopped during confirmation');
        guard.markPaused(own);
      }
      writeSaxoSession(Entry, environment, written);
      rec = written;
      if (confirming) guard.clearPaused(own);
    });
  }

  // Stores a pause; when the key store cannot, the marker keeps it across restarts and processes. When
  // another process wrote first, a stop about an older sign-in is dropped in favour of the newer one,
  // unless it is an Akamai block, which is against this computer. Answers whether the pause applies here.
  function persistPause(next: SaxoStoredSession): boolean {
    let wanted = next;
    for (let attempt = 0; attempt < 3; attempt++) {
      try { persist(wanted); return true; } catch (error) {
        if (!(error instanceof SupersededError)) break;
        if (!rec || (signInOf(rec) !== signInOf(next) && next.pause?.reason !== 'akamai')) return false;
        wanted = { ...rec, confirmedAt: null, confirmedIdentity: null, signInPending: false, pause: next.pause };
      }
    }
    rec = wanted;
    try { guard.markPaused({ reason: wanted.pause?.reason ?? 'persist-failed', signIn: signInOf(wanted) }); } catch { /* the pause holds in this process */ }
    return true;
  }

  // A store that cannot be read refuses the start, with the alert: an inaccessible entry is never taken
  // as absent. A LIVE session also never starts beside a SIM key, token or code_verifier of the same value.
  try {
    if (environment === 'live') checkSaxoLiveSeparate(Entry);
    load(readSaxoSession(Entry, environment));
  } catch (error) {
    try { options.notifier?.alert({ environment, title: SIGN_IN_TITLE, reason: 'persist-failed', at: clock.now() }); } catch { /* the refusal stands */ }
    throw error;
  }

  function status(): SaxoSessionStatus {
    applySharedStop();
    if (pause) return 'paused';
    if (!rec) return 'signed-out';
    if (rec.confirmedAt === null || rec.confirmedIdentity !== identity || rec.accountKey !== accountKey) return 'unconfirmed';
    // The refresh token's own deadline: past it the session cannot be renewed, whatever the access token has left.
    return clock.now() >= rec.refreshExpiresAt ? 'expired' : 'active';
  }

  const stopsTraffic = (reason: SaxoPauseReason) => TRAFFIC_STOPPED.has(reason);

  function raisePause(reason: SaxoPauseReason) {
    if (pause) {
      // A later, stricter denial replaces a milder pause, and any denial during a re-sign-in voids it:
      // an upgrade raises the alert again, a repeat does not, and the stop and the fresh sign-in requirement stay.
      const upgrade = stopsTraffic(reason) && !stopsTraffic(pause.reason);
      // The 401's headers arrive before the body that names a session reset. A reset met by a fresh
      // sign-in is a new denial and voids it below.
      if (pause.reason === 'unauthorized' && reason === 'session-reset' && !rec?.signInPending) {
        pause = { ...pause, reason };
        if (rec) persistPause({ ...rec, pause });
        return;
      }
      if (!upgrade && !rec?.signInPending) return;
      if (upgrade || reason === 'session-reset') pause = { reason, at: clock.now() };
      generation++;
      if (rec && !persistPause({ ...rec, signInPending: false, pause })) return;
      if (upgrade) { try { options.notifier?.alert({ environment, title: SIGN_IN_TITLE, reason, at: pause!.at }); } catch { /* the pause stands without the alert */ } }
      return;
    }
    const marked = { reason, at: clock.now() };
    pause = marked;
    generation++;
    cancelRefreshTimer?.();
    cancelRefreshTimer = null;
    if (rec) {
      const paused = { ...rec, confirmedAt: null, confirmedIdentity: null, signInPending: false, pause: marked };
      // A newer sign-in stored by another process replaces the one this stop is about.
      if (!persistPause(paused)) return;
      // Another writer's record may have been adopted while saving; this pause still holds here.
      pause = marked;
    }
    try { options.notifier?.alert({ environment, title: SIGN_IN_TITLE, reason, at: marked.at }); } catch { /* the pause stands without the alert */ }
  }

  function scheduleRefresh() {
    cancelRefreshTimer?.();
    cancelRefreshTimer = null;
    if (stopped || !rec || pause) return;
    // The refresh token's expiry gets its own wake-up, so a short refresh lifetime pauses on time.
    const at = Math.min(refreshDueAt(rec), rec.refreshExpiresAt);
    cancelRefreshTimer = schedule(() => { void maintain(); }, Math.max(1000, at - clock.now()));
  }

  async function tokenRequest(params: Record<string, string>): Promise<TokenResult> {
    let response: Response;
    const deadline = AbortSignal.timeout(TOKEN_DEADLINE_MS);
    try {
      response = await doFetch(new URL('/token', origin), {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams(params).toString(),
        signal: deadline,
        redirect: 'error',
      });
    } catch {
      throw new TokenError('refresh-failed', 'Saxo token request failed to reach the server');
    }
    if (!response.ok) {
      // The status alone decides, so the pause does not wait for a body.
      void response.body?.cancel().catch(() => undefined);
      const reason: SaxoPauseReason = response.status === 400 || response.status === 401 ? 'invalid-grant'
        : response.status === 403 ? 'akamai' : 'refresh-failed';
      throw new TokenError(reason, `Saxo token endpoint answered HTTP ${response.status}`);
    }
    // The same deadline bounds reading the answer, so a server that sends headers and stalls cannot hold a refresh open.
    const text = await response.text().catch(() => null);
    let body: Record<string, any> | null = null;
    try { body = text === null ? null : record(JSON.parse(text)); } catch { body = null; }
    const good = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
    if (!body || typeof body.access_token !== 'string' || !body.access_token || typeof body.refresh_token !== 'string' || !body.refresh_token ||
        !good(body.expires_in) || !good(body.refresh_token_expires_in)) {
      throw new TokenError('invalid-response', text === null ? 'Saxo token answer did not arrive whole' : 'Saxo token answer lacks tokens or exact expiry times');
    }
    return { accessToken: body.access_token, refreshToken: body.refresh_token, expiresIn: body.expires_in, refreshExpiresIn: body.refresh_token_expires_in };
  }

  function recordFrom(tokens: TokenResult, base: SaxoStoredSession | null, fields: Partial<SaxoStoredSession>): SaxoStoredSession {
    const now = clock.now();
    return {
      version: 1,
      revision: base?.revision ?? 0,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      codeVerifier: base?.codeVerifier ?? '',
      issuedAt: now,
      expiresInSeconds: tokens.expiresIn,
      refreshExpiresInSeconds: tokens.refreshExpiresIn,
      accessExpiresAt: now + tokens.expiresIn * 1000,
      refreshExpiresAt: now + tokens.refreshExpiresIn * 1000,
      accountKey: base?.accountKey ?? null,
      confirmedIdentity: base?.confirmedIdentity ?? null,
      confirmedAt: base?.confirmedAt ?? null,
      rotating: false,
      pause: base?.pause ?? null,
      signInPending: base?.signInPending ?? false,
      lastWeeklyNoticeOn: noticeDay,
      ...fields,
    };
  }

  // One refresh at a time: callers arriving while it runs wait for the same promise. The record is
  // marked as rotating, durably, before the refresh token is spent, so a crash or a refused write can
  // never lead a restart to send the same grant again. The rotated tokens are then written and read
  // back before that promise resolves, so no waiter sees a token whose refresh token was not kept. A
  // failed refresh pauses and is never retried; a result that arrives after a pause, a new sign-in or
  // another writer's record is dropped.
  function refresh(): Promise<void> {
    if (inflight) return inflight;
    inflight = (async () => {
      syncFromStore();
      const current = rec;
      if (pause) throw new Error(`Saxo session paused: ${pause.reason}`);
      if (!current) throw new Error('Saxo session unavailable: sign in first');
      if (current.rotating) throw new Error('Saxo refresh token may already be spent; sign in again');
      if (clock.now() >= current.refreshExpiresAt) {
        raisePause('refresh-expired');
        throw new Error('Saxo refresh token expired');
      }
      const started = generation;
      try {
        persist({ ...current, rotating: true });
      } catch (error) {
        if (!(error instanceof SupersededError)) raisePause('persist-failed');
        throw error;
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
        syncFromStore();
        if (generation !== started) throw new SupersededError();
        raisePause(error instanceof TokenError ? error.reason : 'refresh-failed');
        throw error;
      }
      if (generation !== started) throw new SupersededError();
      try {
        persist(recordFrom(tokens, rec, { rotating: false }));
      } catch (error) {
        if (!(error instanceof SupersededError)) raisePause('persist-failed');
        throw error;
      }
      scheduleRefresh();
    })().finally(() => { inflight = null; });
    return inflight;
  }

  // Whether this call belongs to a running confirmation and may use the fresh sign-in despite the old pause.
  const inRecovery = () => {
    const run = recovery.getStore();
    return !!run && !run.done && !!rec?.signInPending && signInOf(rec) === run.signIn;
  };

  async function accessToken(): Promise<string> {
    syncFromStore();
    if (pause && stopsTraffic(pause.reason) && !inRecovery()) throw new Error(`Saxo session paused: ${pause.reason}`);
    if (!rec) throw new Error('Saxo session unavailable: sign in first');
    if (clock.now() >= rec.refreshExpiresAt) {
      raisePause('refresh-expired');
      throw new Error('Saxo refresh token expired');
    }
    if (!pause && clock.now() >= refreshDueAt(rec)) await refresh();
    if (!rec || clock.now() >= rec.accessExpiresAt) throw new Error('Saxo access token expired');
    return rec.accessToken;
  }

  const vault: SaxoVault = Object.freeze({
    async read(): Promise<SaxoCredentials> { return { accessToken: await accessToken() }; },
    // The one door to every order write. Only a confirmed, unpaused session passes.
    async write(): Promise<SaxoCredentials> {
      syncFromStore();
      if (status() === 'expired') raisePause('refresh-expired');
      const now = status();
      if (now !== 'active') throw new NotSentError(`Saxo trading is ${now === 'paused' ? `paused (${pause!.reason})` : now}; sign in and confirm the account`);
      return { accessToken: await accessToken() };
    },
  });

  function observe(error: unknown) {
    if (!(error instanceof SaxoStatusError) || !error.denial) return;
    raisePause(error.denial);
  }

  // The account an order write names must be the confirmed one: the body of a POST or PATCH, each
  // nested order, or the AccountKey query of a DELETE.
  function namesConfirmedAccount(input: SaxoSendInput): boolean {
    const wanted = rec?.accountKey;
    if (!wanted) return false;
    if (input.method === 'DELETE') return input.query?.AccountKey === wanted;
    const body = record(input.body);
    if (!body || body.AccountKey !== wanted) return false;
    const nested = Array.isArray(body.Orders) ? body.Orders : [];
    return nested.every(order => record(order)?.AccountKey === undefined || record(order)?.AccountKey === wanted);
  }

  // Runs at every dispatch, after any wait for rate-limit capacity, and again on each GET retry, so an
  // order queued before a pause or a token replacement cannot leave afterwards.
  function assertDispatchable(input: SaxoSendInput) {
    syncFromStore();
    if (!rec) throw new NotSentError('Saxo session unavailable: sign in first');
    const readOnly = input.method === 'GET';
    if (pause && stopsTraffic(pause.reason) && !(readOnly && inRecovery())) {
      throw new NotSentError(`Saxo traffic stopped (${pause.reason}); sign in again`);
    }
    if (clock.now() >= rec.refreshExpiresAt) {
      raisePause('refresh-expired');
      throw new NotSentError('Saxo refresh token expired');
    }
    if (clock.now() >= rec.accessExpiresAt) throw new NotSentError('Saxo access token expired');
    if (input.credentials.accessToken !== rec.accessToken) throw new NotSentError('Saxo credentials were replaced while the request waited');
    if (recovery.getStore() && (!inRecovery() || (input.query?.AccountKey !== undefined && input.query.AccountKey !== accountKey))) {
      throw new NotSentError('Saxo recovery read does not belong to the sign-in and account being confirmed');
    }
    if (readOnly) return;
    if (status() !== 'active') throw new NotSentError('Saxo order writes are refused until the session is signed in and confirmed');
    if (isOrderWrite(input) || input.path === '/trade/v2/orders/precheck') {
      if (!namesConfirmedAccount(input)) throw new NotSentError('Saxo order does not name the confirmed account');
    }
  }

  // Wraps the transport used for trading: every dispatch is re-checked against the session as it is
  // then, and any denial pauses the session.
  function guardSend(send: SaxoSend): SaxoSend {
    return async (input: SaxoSendInput) => {
      assertDispatchable(input);
      // The caller's own beforeWrite runs once, at dispatch, after any rate-limit wait.
      const gate = () => { assertDispatchable(input); input.beforeWrite?.(); };
      // The code_verifier names the sign-in this request belongs to; a rejection of an older sign-in's
      // token says nothing about the current one. An Akamai block is against this computer, not a token.
      const signedIn = rec?.codeVerifier;
      const refused = (reason: SaxoPauseReason) => {
        syncFromStore();
        if (reason === 'akamai' || rec?.codeVerifier === signedIn) raisePause(reason);
      };
      try {
        return await send({ ...input, beforeWrite: gate, onDenial: refused });
      } catch (error) {
        const run = recovery.getStore();
        if (run && input.method === 'GET') run.failed = true;
        if (error instanceof SaxoStatusError && error.denial) refused(error.denial);
        throw error;
      }
    };
  }

  // The Real engine reports a delayed quote; LIVE buys on delayed prices stop until a new sign-in
  // shows the market-data entitlement is back.
  function reportDelayedQuote() { raisePause('delayed-quotes'); }

  async function signIn(): Promise<void> {
    const attempt = ++signInAttempt;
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
    // A pause raised during the browser step is what this sign-in answers; one raised during the exchange,
    // a later attempt or another process's sign-in overtakes it.
    syncFromStore();
    const started = { generation, verifier: rec?.codeVerifier };
    const overtaken = () => {
      syncFromStore();
      return attempt !== signInAttempt || generation !== started.generation && (rec?.codeVerifier !== started.verifier || !!pause);
    };
    let tokens: TokenResult;
    try {
      tokens = await tokenRequest({
        grant_type: 'authorization_code',
        code,
        redirect_uri: listener.redirectUri,
        client_id: clientId,
        code_verifier: verifier,
      });
    } catch (error) {
      if (overtaken()) throw new SupersededError();
      raisePause(error instanceof TokenError ? error.reason : 'refresh-failed');
      throw error;
    }
    if (overtaken()) throw new SupersededError();
    try {
      // The pause stays in the record until confirm() passes.
      persist(recordFrom(tokens, rec, {
        codeVerifier: verifier, accountKey, confirmedIdentity: null, confirmedAt: null, rotating: false, pause, signInPending: true,
      }));
    } catch (error) {
      if (!(error instanceof SupersededError)) raisePause('persist-failed');
      throw error;
    }
    generation++;
    scheduleRefresh();
  }

  type Confirmation = { ok: true } | { ok: false; reason: string };

  // Compares the signed-in account with the configured AccountKey, AccountSubType and ClientKey through
  // /port/v1/clients/me and /port/v1/accounts/me. A mismatch pauses; it changes nothing else.
  async function verifyAccount(): Promise<Confirmation> {
    syncFromStore();
    if (!rec || !rec.signInPending) return { ok: false, reason: 'a fresh browser sign-in is required first' };
    if (clock.now() >= rec.refreshExpiresAt) raisePause('refresh-expired');
    if (clock.now() >= Math.min(rec.accessExpiresAt, rec.refreshExpiresAt)) return { ok: false, reason: 'the signed-in access token has expired; sign in again' };
    const signedIn = rec.codeVerifier;
    const replaced = () => { syncFromStore(); return rec?.codeVerifier !== signedIn; };
    const overtaken: Confirmation = { ok: false, reason: 'the session changed during confirmation; sign in again' };
    const credentials: SaxoCredentials = { accessToken: rec.accessToken };
    // These reads pass the old pause, but not a new stop, an expiry or a replaced sign-in, checked at
    // each dispatch and retry.
    const startedAt = generation;
    const check = () => {
      syncFromStore();
      if (generation !== startedAt || !rec || rec.accessToken !== credentials.accessToken || clock.now() >= Math.min(rec.accessExpiresAt, rec.refreshExpiresAt)) {
        throw new NotSentError('Saxo session changed or expired during confirmation');
      }
    };
    const read = (input: SaxoSendInput) => rawSend({ ...input, beforeWrite: check, onDenial: reason => { if (!replaced()) raisePause(reason); } });
    try {
      const client = record(await read({ ...saxoRoutes.clientsMe(), credentials }));
      const accounts = record(await read({ ...saxoRoutes.accountsMe(), credentials }));
      const list = Array.isArray(accounts?.Data) ? accounts.Data.map(record).filter((a): a is Record<string, any> => !!a) : [];
      const signedInClient = typeof client?.ClientKey === 'string' ? client.ClientKey : null;
      const match = list.find(a => a.AccountKey === accountKey && a.Active !== false);
      const clientOk = signedInClient !== null && (clientKey === undefined || signedInClient === clientKey) &&
        (match?.ClientKey === undefined || match.ClientKey === signedInClient);
      if (!clientOk || !match || (accountSubType !== undefined && match.AccountSubType !== accountSubType)) {
        if (replaced()) return overtaken;
        raisePause('account-mismatch');
        return { ok: false, reason: 'the signed-in Saxo account does not match the configured AccountKey, AccountSubType and ClientKey' };
      }
    } catch (error) {
      if (replaced()) return overtaken;
      observe(error);
      return { ok: false, reason: 'account confirmation failed' };
    }
    syncFromStore();
    if (replaced() || generation !== startedAt) return overtaken;
    return { ok: true };
  }

  // One confirmation at a time; a caller arriving while it runs gets its answer.
  function confirm(): Promise<Confirmation> {
    return confirming ??= confirmOnce().finally(() => { confirming = null; });
  }

  async function confirmOnce(): Promise<Confirmation> {
    syncFromStore();
    // A grant that was being spent is never confirmed; only a new sign-in replaces it.
    if (rec?.rotating) return { ok: false, reason: 'a refresh was interrupted; sign in again' };
    const started = generation;
    const account = await verifyAccount();
    if (!account.ok) return account;
    if (generation !== started) return { ok: false, reason: 'the session changed during confirmation; sign in again' };
    if (!reconcile) return { ok: false, reason: 'order journal reconciliation failed' };
    const run = { failed: false, done: false, signIn: signInOf(rec) };
    const stillCurrent = () => {
      syncFromStore();
      if (run.done || generation !== started || signInOf(rec) !== run.signIn) throw new SupersededError();
    };
    let reconciled = false;
    try { reconciled = await recovery.run(run, () => reconcile(stillCurrent)) === true; } catch { /* reported below */ } finally { run.done = true; }
    if (!reconciled || run.failed) return { ok: false, reason: 'order journal reconciliation failed' };
    syncFromStore();
    if (generation !== started || !rec?.signInPending) return { ok: false, reason: 'the session changed during confirmation; sign in again' };
    // Reconciliation takes time: both deadlines are checked again before anything is published.
    if (clock.now() >= rec.refreshExpiresAt) raisePause('refresh-expired');
    if (clock.now() >= Math.min(rec.accessExpiresAt, rec.refreshExpiresAt)) return { ok: false, reason: 'the signed-in access token has expired; sign in again' };
    // A grant being spent right now would be confirmed with a token that is about to be replaced.
    if (rec.rotating) return { ok: false, reason: 'a refresh was under way; confirm again' };
    // Confirmation is published only once it is durably stored and the shared stop lifted.
    try {
      persist({ ...rec, accountKey, confirmedIdentity: identity, confirmedAt: clock.now(), pause: null, signInPending: false }, true);
    } catch (error) {
      if (error instanceof SupersededError) return { ok: false, reason: 'the session changed during confirmation; sign in again' };
      pause ??= { reason: 'persist-failed', at: clock.now() };
      generation++;
      return { ok: false, reason: 'the confirmed session could not be stored' };
    }
    pause = null;
    generation++;
    applySharedStop();
    if (pause) return { ok: false, reason: 'trading was stopped during confirmation; sign in again' };
    try { options.notifier?.clear(environment); } catch { /* nothing to clear */ }
    scheduleRefresh();
    return { ok: true };
  }

  // Timer entry: pause when the refresh token has run out, refresh once the proactive point has passed.
  async function maintain(): Promise<void> {
    syncFromStore();
    weeklyNotice();
    if (!rec || pause) return;
    if (clock.now() >= rec.refreshExpiresAt) { raisePause('refresh-expired'); return; }
    if (clock.now() < refreshDueAt(rec)) return;
    try { await refresh(); } catch { /* refresh paused the session and alerted, or was superseded */ }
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

  // The Monday reminder runs on its own hourly wake-up, whatever state the tokens are in.
  function armNotice() {
    cancelNoticeTimer?.();
    cancelNoticeTimer = null;
    if (stopped) return;
    cancelNoticeTimer = schedule(() => { weeklyNotice(); armNotice(); }, HOUR_MS);
  }

  function start() {
    stopped = false;
    syncFromStore();
    if (rec && !pause && clock.now() >= rec.refreshExpiresAt) raisePause('refresh-expired');
    else if (pause) { try { options.notifier?.alert({ environment, title: SIGN_IN_TITLE, reason: pause.reason, at: pause.at }); } catch { /* the pause stands */ } }
    weeklyNotice();
    scheduleRefresh();
    armNotice();
  }

  function stop() {
    stopped = true;
    cancelRefreshTimer?.();
    cancelRefreshTimer = null;
    cancelNoticeTimer?.();
    cancelNoticeTimer = null;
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
