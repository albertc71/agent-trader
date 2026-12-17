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
import { usable } from '../../../keystore.ts';
import { NotSentError } from '../../errors.ts';
import { checkSaxoLiveSeparate, readSaxoAppKey, readSaxoSession, writeSaxoSession } from '../../../secrets.ts';
import type { EntryConstructor, SaxoStoredSession } from '../../../secrets.ts';
import { authorizeUrl, codeChallenge, newCodeVerifier, newState, SAXO_AUTH_ORIGIN, startLoopbackListener } from './pkce.ts';
import { SIGN_IN_TITLE } from './session-alert.ts';
import { createFileSessionGuard } from './session-guard.ts';
import type { SaxoSessionGuard, SaxoStop } from './session-guard.ts';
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
  accountCurrency?: string;
  clientKey?: string;
  requireConfirmedReads?: boolean;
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
  const { environment, Entry, accountKey, accountSubType, accountCurrency, clientKey, send: rawSend, reconcile } = options;
  const clock = options.clock ?? systemClock;
  const doFetch = options.fetch ?? fetch;
  const schedule = options.schedule ?? defaultSchedule;
  if (options.oauthOrigin !== undefined && !isLoopback(options.oauthOrigin)) throw new TypeError('The Saxo OAuth origin override must be a loopback address');
  const origin = options.oauthOrigin ?? SAXO_AUTH_ORIGIN[environment];
  const guard = options.guard ?? createFileSessionGuard(environment);
  const identity = JSON.stringify([accountKey, accountSubType ?? null, accountCurrency ?? null, clientKey ?? null]);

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
  const recovery = new AsyncLocalStorage<{ failed: boolean; done: boolean; signIn: string; generation: number }>();
  let confirming: Promise<Confirmation> | null = null;
  let signInAttempt = 0;
  let noticeDay: string | null = null;
  // The shared markers as last read. Only the reading is kept: what it refuses is derived each time, so a
  // finished publication lifts its own.
  let marks: readonly SaxoStop[] = [];
  const firstSeen = new Map<string, number>();

  const refreshDueAt = (r: SaxoStoredSession) => r.issuedAt + r.expiresInSeconds * 1000 * REFRESH_FRACTION;

  const signInOf = (r: SaxoStoredSession | null) => r ? createHash('sha256').update(r.codeVerifier).digest('hex').slice(0, 16) : '';

  const stopsTraffic = (reason: SaxoPauseReason) => TRAFFIC_STOPPED.has(reason);

  // Markers that bind whichever sign-in is current: only a browser sign-in begun after one lifts it.
  const answeredBySignIn = (stop: SaxoStop) => stop.signIn === '' || (stop.reason === 'akamai' && !stop.publishing);

  function load(stored: SaxoStoredSession | null) {
    rec = stored;
    noticeDay = stored?.lastWeeklyNoticeOn ?? noticeDay;
    // A record found mid-rotation may have spent its refresh token without storing the successor.
    pause = stored?.pause ? { reason: stored.pause.reason as SaxoPauseReason, at: stored.pause.at }
      : stored?.rotating ? { reason: 'persist-failed', at: stored.issuedAt } : null;
    generation++;
    readMarks();
  }

  // A stop the key store could not record lives in the shared markers, which another process may add
  // without changing the record.
  function readMarks() {
    marks = guard.stops();
    for (const stop of marks) {
      if (stop.publishing || firstSeen.has(stop.id)) continue;
      firstSeen.set(stop.id, clock.now());
      generation++;
    }
  }

  // The stop in force: this record's or process's pause, or a marker's when that is the stronger.
  function effective(): { reason: SaxoPauseReason; at: number } | null {
    const mark = marks.find(stop => stopsTraffic(stop.reason as SaxoPauseReason)) ?? marks[0];
    if (!mark || (pause && (stopsTraffic(pause.reason) || !stopsTraffic(mark.reason as SaxoPauseReason)))) return pause;
    return { reason: mark.reason as SaxoPauseReason, at: firstSeen.get(mark.id) ?? clock.now() };
  }

  // The sign-in a marker names can never be confirmed, nor can any pending one while a marker is unreadable,
  // or while an Akamai block, which is against this computer, has had no later browser sign-in.
  const pending = () => !!rec?.signInPending && !marks.some(stop => answeredBySignIn(stop) || stop.signIn === signInOf(rec));

  // A revision restarts when a deleted entry is written again, so the sign-in is compared too.
  const sameRecord = (stored: SaxoStoredSession | null) => (stored?.revision ?? 0) === (rec?.revision ?? 0) && signInOf(stored) === signInOf(rec);

  interface Snapshot { rec: SaxoStoredSession | null; stop: ReturnType<typeof effective>; status: SaxoSessionStatus }

  // The one reading every authority check is made from: the stored record, adopted when another process
  // (the sign-in command, another engine) wrote it, together with the shared markers.
  function read(): Snapshot {
    let stored: SaxoStoredSession | null;
    // An unreadable key store stops trading: the stored session can no longer be checked.
    try { stored = readSaxoSession(Entry, environment); } catch { raisePause('persist-failed'); return snapshot(); }
    if (sameRecord(stored)) readMarks();
    else { load(stored); scheduleRefresh(); }
    return snapshot();
  }

  function snapshot(): Snapshot {
    const stop = effective();
    return { rec, stop, status: stop ? 'paused' : !rec ? 'signed-out'
      : rec.confirmedAt === null || rec.confirmedIdentity !== identity || rec.accountKey !== accountKey ? 'unconfirmed'
        // The refresh token's own deadline: past it the session cannot be renewed, whatever the access token has left.
        : clock.now() >= rec.refreshExpiresAt ? 'expired' : 'active' };
  }

  // Compare and write as one step across processes, so two writers never both act on the same record
  // (and so never both spend one refresh token). A confirmation names the shared stops it lifts. Its own
  // marker is set first, so a write, a read-back or a removal that fails leaves trading off; a stop added
  // meanwhile, even without the lock, is a marker of its own and survives.
  function persist(next: SaxoStoredSession, lifts?: readonly string[]) {
    guard.exclusive(() => {
      const stored = readSaxoSession(Entry, environment);
      if (!sameRecord(stored)) {
        load(stored);
        scheduleRefresh();
        throw new SupersededError('Saxo session was changed by another process');
      }
      const written = { ...next, revision: (rec?.revision ?? 0) + 1 };
      const signIn = signInOf(next);
      // Publications hold this lock, so a publishing marker found here was left by a failed one.
      let left: string[] = [];
      if (lifts) {
        readMarks();
        if (marks.some(stop => stop.signIn === signIn || answeredBySignIn(stop))) throw new SupersededError('Saxo trading was stopped during confirmation');
        left = marks.filter(stop => stop.publishing).map(stop => stop.id);
        left.push(guard.markPaused({ reason: 'persist-failed', signIn, publishing: true }));
      }
      writeSaxoSession(Entry, environment, written);
      rec = written;
      if (!lifts) return;
      // The lock, write and read-back take time; the markers stay if a deadline passed meanwhile.
      if (clock.now() >= Math.min(written.accessExpiresAt, written.refreshExpiresAt)) throw new Error('Saxo tokens expired during confirmation');
      guard.clearPaused([...lifts, ...left]);
    });
  }

  // Stores a pause; when the key store cannot, the marker keeps it across restarts and processes. When
  // another process wrote first, a stop about an older sign-in is dropped in favour of the newer one,
  // unless it is an Akamai block, which is against this computer. Answers whether the pause applies here.
  function persistPause(next: SaxoStoredSession): boolean {
    let wanted = next;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        persist(wanted);
        pause = wanted.pause as typeof pause;
        return true;
      } catch (error) {
        if (!(error instanceof SupersededError)) break;
        if (!rec || (signInOf(rec) !== signInOf(next) && next.pause?.reason !== 'akamai')) return false;
        const theirs = rec.pause;
        const stronger = theirs && next.pause && theirs.reason !== next.pause.reason &&
          (theirs.reason === 'akamai' || (stopsTraffic(theirs.reason as SaxoPauseReason) && !stopsTraffic(next.pause.reason as SaxoPauseReason)));
        wanted = { ...rec, confirmedAt: null, confirmedIdentity: null, signInPending: false, pause: stronger ? theirs : next.pause };
      }
    }
    rec = wanted;
    try {
      // Already counted by the pause being raised, so it is not met later as a new stop.
      firstSeen.set(guard.markPaused({ reason: wanted.pause?.reason ?? 'persist-failed', signIn: signInOf(wanted) }), clock.now());
    } catch { /* the pause holds in this process */ }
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

  function raisePause(reason: SaxoPauseReason) {
    // With no record yet, only a marker can hold an Akamai block against another browser already signing in.
    if (!rec && reason === 'akamai') {
      try { firstSeen.set(guard.markPaused({ reason, signIn: '' }), clock.now()); } catch { /* the pause holds in this process */ }
    }
    // The pause read from a rotating record only guards an interrupted grant; no denial is stored yet,
    // and the refresh may still succeed, so a real one is stored and alerted like a first one.
    if (pause && !(rec?.rotating && !rec.pause)) {
      // A later, stricter denial replaces a milder pause, and any denial during a re-sign-in voids it:
      // an upgrade raises the alert again, a repeat does not, and the stop and the fresh sign-in requirement stay.
      const upgrade = stopsTraffic(reason) && !stopsTraffic(pause.reason);
      // The 401's headers arrive before the body that names a session reset. A reset met by a fresh
      // sign-in is a new denial and voids it below.
      if (pause.reason === 'unauthorized' && reason === 'session-reset' && !pending()) {
        pause = { ...pause, reason };
        if (rec) persistPause({ ...rec, pause });
        return;
      }
      if (!upgrade && !pending() && reason !== 'akamai') return;
      // An Akamai block is news even where traffic already stopped: it is against this computer.
      const news = upgrade || (reason === 'akamai' && pause.reason !== 'akamai');
      // Each Akamai block is dated, and keeps its name: a sign-in begun before it must not answer it.
      if (news || reason === 'akamai' || (reason === 'session-reset' && pause.reason !== 'akamai')) pause = { reason, at: clock.now() };
      generation++;
      if (rec && !persistPause({ ...rec, signInPending: false, pause })) return;
      if (news) { try { options.notifier?.alert({ environment, title: SIGN_IN_TITLE, reason, at: pause!.at }); } catch { /* the pause stands without the alert */ } }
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
    if (!body || !usable(body.access_token) || !usable(body.refresh_token) ||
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
      const { rec: current, stop } = read();
      if (stop) throw new Error(`Saxo session paused: ${stop.reason}`);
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
        const clientId = appKey();
        // The lock wait and the key store take time: the grant, the shared stop and the deadline are
        // checked again at dispatch. An unsent grant stays marked, which a new sign-in clears.
        read();
        if (generation !== started) throw new SupersededError();
        if (clock.now() >= current.refreshExpiresAt) {
          raisePause('refresh-expired');
          throw new Error('Saxo refresh token expired');
        }
        tokens = await tokenRequest({
          grant_type: 'refresh_token',
          refresh_token: current.refreshToken,
          client_id: clientId,
          code_verifier: current.codeVerifier,
        });
      } catch (error) {
        read();
        // An Akamai block is against this computer, so it outlives the sign-in that met it.
        if (error instanceof TokenError && error.reason === 'akamai') raisePause('akamai');
        if (generation !== started) throw new SupersededError();
        raisePause(error instanceof TokenError ? error.reason : 'refresh-failed');
        throw error;
      }
      read();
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
    return !!run && !run.done && generation === run.generation && pending() && signInOf(rec) === run.signIn;
  };

  function usableRecord(): SaxoStoredSession {
    const { stop } = read();
    if (stop && stopsTraffic(stop.reason) && !inRecovery()) throw new Error(`Saxo session paused: ${stop.reason}`);
    if (!rec) throw new Error('Saxo session unavailable: sign in first');
    if (clock.now() >= rec.refreshExpiresAt) {
      raisePause('refresh-expired');
      throw new Error('Saxo refresh token expired');
    }
    return rec;
  }

  async function accessToken(): Promise<string> {
    const found = usableRecord();
    if (!effective() && clock.now() >= refreshDueAt(found)) {
      await refresh();
      // A stop or the deadline may have arrived while the refresh ran.
      usableRecord();
    }
    if (!rec || clock.now() >= rec.accessExpiresAt) throw new Error('Saxo access token expired');
    return rec.accessToken;
  }

  const vault: SaxoVault = Object.freeze({
    async read(): Promise<SaxoCredentials> { return { accessToken: await accessToken() }; },
    // The one door to every order write. Only a confirmed, unpaused session passes, both before and
    // after any refresh it waits for.
    async write(): Promise<SaxoCredentials> {
      requireActive();
      await accessToken();
      // The bearer of the reading that passed, which another process may have rotated meanwhile.
      const current = requireActive();
      if (clock.now() >= current.accessExpiresAt) throw new Error('Saxo access token expired');
      return { accessToken: current.accessToken };
    },
  });

  function requireActive(): SaxoStoredSession {
    let now = read();
    if (now.status === 'expired') {
      raisePause('refresh-expired');
      now = snapshot();
    }
    const { status, stop } = now;
    if (status !== 'active') throw new NotSentError(`Saxo trading is ${status === 'paused' ? `paused (${stop!.reason})` : status}; sign in and confirm the account`);
    return now.rec!;
  }

  // The code_verifier names the sign-in a request belongs to; a rejection of an older sign-in's token
  // says nothing about the current one. An Akamai block is against this computer, not a token.
  // One per request: the transport reports a denial at the headers and again when the answer ends, and
  // that is one block, not a later one. A reason only the body names is still its own.
  const refusalFor = (signedIn: string | undefined) => {
    const met = new Set<SaxoPauseReason>();
    return (reason: SaxoPauseReason) => {
      if (met.has(reason)) return;
      met.add(reason);
      const now = read();
      if (reason === 'akamai' || now.rec?.codeVerifier === signedIn) raisePause(reason);
    };
  };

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
    const { stop, status } = read();
    if (!rec) throw new NotSentError('Saxo session unavailable: sign in first');
    const readOnly = input.method === 'GET';
    if (stop && stopsTraffic(stop.reason) && !(readOnly && inRecovery())) {
      throw new NotSentError(`Saxo traffic stopped (${stop.reason}); sign in again`);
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
    if (readOnly) {
      if (options.requireConfirmedReads && (rec.accountKey !== accountKey || (status !== 'active' && !inRecovery()))) {
        throw new NotSentError('Saxo reads require the current verified account');
      }
      return;
    }
    if (status !== 'active') throw new NotSentError('Saxo order writes are refused until the session is signed in and confirmed');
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
      const refused = refusalFor(rec?.codeVerifier);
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

  async function signIn(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const attempt = ++signInAttempt;
    const clientId = appKey();
    if (environment === 'live') checkSaxoLiveSeparate(Entry);
    // Unreadable and Akamai markers already there are answered by this browser sign-in, which comes after them.
    read();
    const before = new Set(marks.map(stop => stop.id));
    const blockedAt = () => pause?.reason === 'akamai' ? pause.at : null;
    const blockedBefore = blockedAt();
    const signedBefore = signInOf(rec);
    const verifier = newCodeVerifier();
    const state = newState();
    const listener = await startLoopbackListener(state, options.signInTimeoutMs);
    let code: string;
    let abort: (() => void) | undefined;
    try {
      signal?.throwIfAborted();
      const cancelled = signal && new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
      });
      options.present?.(authorizeUrl({ environment, clientId, redirectUri: listener.redirectUri, challenge: codeChallenge(verifier), state, origin }).toString());
      code = await (cancelled ? Promise.race([listener.code, cancelled]) : listener.code);
    } finally {
      if (abort) signal?.removeEventListener('abort', abort);
      await listener.close();
    }
    signal?.throwIfAborted();
    // A pause raised during the browser step is what this sign-in answers, except an Akamai block, which
    // only a browser sign-in begun after it answers. One raised during the exchange, a later attempt or
    // another process's sign-in overtakes it.
    read();
    if ((blockedAt() !== null && blockedAt() !== blockedBefore) || marks.some(stop => stop.reason === 'akamai' && !stop.publishing && !before.has(stop.id))) {
      throw new SupersededError('Saxo traffic was blocked during this sign-in; sign in again');
    }
    // A sign-in completed while this browser was open is the newer one, and may have answered a block
    // that no longer shows.
    if (attempt !== signInAttempt || signInOf(rec) !== signedBefore) throw new SupersededError('Saxo was signed in again during this sign-in');
    const started = { generation, verifier: rec?.codeVerifier };
    const overtaken = () => {
      const now = read();
      return attempt !== signInAttempt || generation !== started.generation && (now.rec?.codeVerifier !== started.verifier || !!now.stop);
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
      if (overtaken()) {
        if (error instanceof TokenError && error.reason === 'akamai') raisePause('akamai');
        throw new SupersededError();
      }
      raisePause(error instanceof TokenError ? error.reason : 'refresh-failed');
      throw error;
    }
    if (overtaken()) throw new SupersededError();
    try {
      // The pause stays in the record until confirm() passes.
      // A stop read from a marker is carried into this process too: the marker is removed below.
      const carried = effective();
      persist(recordFrom(tokens, rec, {
        codeVerifier: verifier, accountKey, confirmedIdentity: null, confirmedAt: null, rotating: false, pause: carried, signInPending: true,
      }));
      pause = carried;
    } catch (error) {
      if (!(error instanceof SupersededError)) raisePause('persist-failed');
      throw error;
    }
    try {
      readMarks();
      guard.clearPaused(marks.filter(stop => answeredBySignIn(stop) && before.has(stop.id)).map(stop => stop.id));
    } catch { /* trading stays off */ }
    generation++;
    readMarks();
    scheduleRefresh();
  }

  // Both deadlines of the sign-in in hand, with the refresh token's own raising the pause on first
  // encounter. Raising it can adopt another process's sign-in, whose deadlines answer nothing here.
  function lapsed(): boolean {
    const tested = rec;
    if (!tested) return true;
    if (clock.now() >= tested.refreshExpiresAt) raisePause('refresh-expired');
    return clock.now() >= Math.min(tested.accessExpiresAt, tested.refreshExpiresAt) || signInOf(rec) !== signInOf(tested);
  }

  type Confirmation = { ok: true } | { ok: false; reason: string };

  // Compares the signed-in account with the configured AccountKey, AccountSubType and ClientKey through
  // /port/v1/clients/me and /port/v1/accounts/me. A mismatch pauses; it changes nothing else.
  async function verifyAccount(): Promise<Confirmation> {
    read();
    if (!rec || !pending()) return { ok: false, reason: 'a fresh browser sign-in is required first' };
    const expired: Confirmation = { ok: false, reason: 'the signed-in access token has expired; sign in again' };
    if (lapsed()) return expired;
    const signedIn = rec.codeVerifier;
    const replaced = () => read().rec?.codeVerifier !== signedIn;
    const overtaken: Confirmation = { ok: false, reason: 'the session changed during confirmation; sign in again' };
    const credentials: SaxoCredentials = { accessToken: rec.accessToken };
    // These reads pass the old pause, but not a new stop, an expiry or a replaced sign-in, checked at
    // each dispatch and retry.
    const startedAt = generation;
    const check = () => {
      read();
      if (lapsed() || generation !== startedAt || rec!.accessToken !== credentials.accessToken) {
        throw new NotSentError('Saxo session changed or expired during confirmation');
      }
    };
    const send = async (input: SaxoSendInput) => {
      const refused = refusalFor(signedIn);
      try {
        return await rawSend({ ...input, beforeWrite: check, onDenial: refused });
      } catch (error) {
        if (error instanceof SaxoStatusError && error.denial) refused(error.denial);
        throw error;
      }
    };
    try {
      const client = record(await send({ ...saxoRoutes.clientsMe(), credentials }));
      const accounts = record(await send({ ...saxoRoutes.accountsMe(), credentials }));
      const list = Array.isArray(accounts?.Data) ? accounts.Data.map(record).filter((a): a is Record<string, any> => !!a) : [];
      const signedInClient = typeof client?.ClientKey === 'string' && client.ClientKey.trim() ? client.ClientKey : null;
      const match = list.find(a => a.AccountKey === accountKey && a.Active !== false);
      const clientOk = signedInClient !== null && (clientKey === undefined || signedInClient === clientKey) &&
        (match?.ClientKey === undefined || match.ClientKey === signedInClient);
      const currencyOk = accountCurrency === undefined ||
        (typeof match?.Currency === 'string' && match.Currency.toUpperCase() === accountCurrency.toUpperCase());
      const isaCashOnlyOk = accountSubType !== 'UKISA' || (
        match?.UseCashPositionsAsMarginCollateral !== true &&
        match?.IsMarginTradingAllowed !== true &&
        !(typeof match?.AccountType === 'string' && /margin/i.test(match.AccountType))
      );
      if (!clientOk || !match || !currencyOk || !isaCashOnlyOk || (accountSubType !== undefined && match.AccountSubType !== accountSubType)) {
        if (replaced()) return overtaken;
        raisePause('account-mismatch');
        return { ok: false, reason: 'the signed-in Saxo account does not match the configured AccountKey, AccountSubType, Currency and cash-only limits' };
      }
    } catch {
      if (replaced()) return overtaken;
      return { ok: false, reason: 'account confirmation failed' };
    }
    if (replaced() || generation !== startedAt) return overtaken;
    return lapsed() ? expired : { ok: true };
  }

  // One confirmation at a time; a caller arriving while it runs gets its answer.
  function confirm(): Promise<Confirmation> {
    return confirming ??= confirmOnce().finally(() => { confirming = null; });
  }

  async function confirmOnce(): Promise<Confirmation> {
    read();
    // A grant that was being spent is never confirmed; only a new sign-in replaces it.
    if (rec?.rotating) return { ok: false, reason: 'a refresh was interrupted; sign in again' };
    const started = generation;
    // The stops a success answers: those in place before it began.
    const lifts = marks.map(stop => stop.id);
    const account = await verifyAccount();
    if (!account.ok) return account;
    if (generation !== started) return { ok: false, reason: 'the session changed during confirmation; sign in again' };
    if (!reconcile) return { ok: false, reason: 'order journal reconciliation failed' };
    const run = { failed: false, done: false, signIn: signInOf(rec), generation: started };
    const stillCurrent = () => {
      read();
      if (run.done || generation !== started || signInOf(rec) !== run.signIn || lapsed()) throw new SupersededError();
    };
    let reconciled = false;
    try { reconciled = await recovery.run(run, () => reconcile(stillCurrent)) === true; } catch { /* reported below */ } finally { run.done = true; }
    if (!reconciled || run.failed) return { ok: false, reason: 'order journal reconciliation failed' };
    read();
    if (generation !== started || !rec || !pending()) return { ok: false, reason: 'the session changed during confirmation; sign in again' };
    // Reconciliation takes time: both deadlines are checked again before anything is published.
    if (lapsed()) return { ok: false, reason: 'the signed-in access token has expired; sign in again' };
    // A grant being spent right now would be confirmed with a token that is about to be replaced.
    if (rec.rotating) return { ok: false, reason: 'a refresh was under way; confirm again' };
    // Confirmation is published only once it is durably stored and the shared stop lifted.
    try {
      persist({ ...rec, accountKey, confirmedIdentity: identity, confirmedAt: clock.now(), pause: null, signInPending: false }, lifts);
    } catch (error) {
      if (error instanceof SupersededError) return { ok: false, reason: 'the session changed during confirmation; sign in again' };
      // Raised through the pause path for its alert; an earlier pause has already raised one.
      lapsed();
      if (!pause && signInOf(rec) === run.signIn) raisePause('persist-failed');
      generation++;
      return { ok: false, reason: 'the confirmed session could not be stored' };
    }
    pause = null;
    generation++;
    // Another process may have stored a stop or a newer sign-in, or a deadline passed, since the lock was
    // released. A newer sign-in is left as it is.
    const published = read();
    if (signInOf(published.rec) !== run.signIn) return { ok: false, reason: 'the session changed during confirmation; sign in again' };
    if (published.stop) return { ok: false, reason: 'trading was stopped during confirmation; sign in again' };
    if (lapsed()) {
      // The confirmed record is already stored, so it is revoked; a refresh deadline has paused it already.
      if (!pause && signInOf(rec) === run.signIn) raisePause('persist-failed');
      return { ok: false, reason: 'the signed-in access token has expired; sign in again' };
    }
    try { options.notifier?.clear(environment); } catch { /* nothing to clear */ }
    scheduleRefresh();
    return { ok: true };
  }

  // Timer entry: pause when the refresh token has run out, refresh once the proactive point has passed.
  async function maintain(): Promise<void> {
    read();
    weeklyNotice();
    if (!rec || effective()) return;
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
    const { stop } = read();
    if (rec && !stop && clock.now() >= rec.refreshExpiresAt) raisePause('refresh-expired');
    else if (stop) { try { options.notifier?.alert({ environment, title: SIGN_IN_TITLE, reason: stop.reason, at: stop.at }); } catch { /* the pause stands */ } }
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
    status: () => read().status,
    pauseReason: () => read().stop?.reason ?? null,
    details() {
      const { status, rec, stop } = read();
      return { status, reason: stop?.reason ?? null, accessExpiresAt: rec?.accessExpiresAt ?? null,
        refreshExpiresAt: rec?.refreshExpiresAt ?? null, nextRefreshAt: rec && !stop ? refreshDueAt(rec) : null,
        refreshing: !!rec?.rotating, lastWeeklyNoticeOn: noticeDay };
    },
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
