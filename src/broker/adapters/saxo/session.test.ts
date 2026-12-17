// Intent: Saxo session. A PKCE sign-in against a local OAuth stand-in, exact expiry
// times from every token response, a single-flight proactive refresh with rotation, and a pause that
// refuses every buy and close and never loops on the token endpoint.
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { cleanupStack } from '../../test-cleanup.ts';
import { createSaxoBroker } from './broker.ts';
import { createSaxoOAuthStandIn } from './oauth-stand-in.ts';
import { authorizeUrl, codeChallenge, newCodeVerifier, newState, SAXO_AUTH_ORIGIN, startLoopbackListener } from './pkce.ts';
import { createSaxoSession, REFRESH_FRACTION } from './session.ts';
import type { SaxoSessionOptions } from './session.ts';
import type { SaxoSessionAlert, SaxoSessionNotifier } from './session-alert.ts';
import { createFileSessionGuard } from './session-guard.ts';
import { openJournal } from '../../../orders/journal.ts';
import { BrokerUnconfirmedError } from '../../errors.ts';
import type { SaxoSessionGuard, SaxoStop } from './session-guard.ts';
import { createFileNotifier } from './session-alert.ts';
import { createSaxoStandIn } from './stand-in.ts';
import type { SaxoStandInOptions } from './stand-in.ts';
import { createSaxoTransport } from './transport.ts';
import type { SaxoEnvironment } from './venue.ts';
import { NotSentError } from '../../errors.ts';
import { manualClock } from '../../test-request.ts';
import { checkSaxoLiveSeparate, readSaxoSession, SAXO_ENTRIES, storeSaxoAppKey, writeSaxoSession } from '../../../secrets.ts';

const ORDER = { symbol: 'AAPL', instrument: 'saxo:211' as const, units: 1, limitRate: 40, stopLossRate: 38, takeProfitRate: 42 };
let ids = 0;
const uuid = () => `e558c3ac-554e-4474-a30d-${String(++ids).padStart(12, '0')}`;
// 2026-12-14 is a Monday (local noon, so the weekday is the same in any time zone).
const MONDAY = new Date(2026, 11, 14, 12, 0, 0).getTime();
const TUESDAY = new Date(2026, 11, 15, 12, 0, 0).getTime();

function memoryGuard(): SaxoSessionGuard {
  const markers = new Map<string, Omit<SaxoStop, 'id'>>();
  let added = 0;
  return {
    exclusive: fn => fn(),
    markPaused: stop => { const id = `stop-${++added}`; markers.set(id, stop); return id; },
    stops: () => [...markers].map(([id, stop]) => ({ id, ...stop })),
    clearPaused: ids => { for (const id of ids) markers.delete(id); },
  };
}

function memoryEntries(failWrites: () => boolean = () => false) {
  const store = new Map<string, string>();
  class Entry {
    readonly key: string;
    constructor(service: string, account: string) { this.key = `${service}/${account}`; }
    getPassword() { return store.get(this.key) ?? null; }
    setPassword(value: string) { if (failWrites()) throw new Error('keyring locked'); store.set(this.key, value); }
  }
  return { Entry, store };
}

async function harness(t: { after(fn: () => unknown): void }, opts: {
  environment?: SaxoEnvironment;
  start?: number;
  saxo?: SaxoStandInOptions;
  accountKey?: string;
  accountSubType?: string;
  expiresIn?: number;
  refreshExpiresIn?: number;
  failWrites?: () => boolean;
  reconcile?: (stillCurrent: () => void) => Promise<boolean>;
  session?: Partial<SaxoSessionOptions>;
} = {}) {
  const environment = opts.environment ?? 'sim';
  const clock = manualClock(opts.start ?? TUESDAY);
  const { Entry, store } = memoryEntries(opts.failWrites);
  storeSaxoAppKey(Entry, environment, `${environment}-app-key`);
  const oauth = createSaxoOAuthStandIn({
    appKey: `${environment}-app-key`, tokenPrefix: environment, now: clock.now,
    ...(opts.expiresIn ? { expiresIn: opts.expiresIn } : {}), ...(opts.refreshExpiresIn ? { refreshExpiresIn: opts.refreshExpiresIn } : {}),
  });
  const accountKey = opts.accountKey ?? 'acct-1';
  const saxo = createSaxoStandIn({ accountKey, accountSubType: opts.accountSubType ?? 'Normal', now: clock.now, ...opts.saxo });
  const [oauthOrigin, saxoOrigin] = [await oauth.start(), await saxo.start()];
  t.after(() => Promise.all([oauth.close(), saxo.close()]));

  const hooks: { reconcile?: () => Promise<void> } = {};
  const guard = memoryGuard();
  const alerts: SaxoSessionAlert[] = [];
  const notices: string[] = [];
  let clears = 0;
  const notifier: SaxoSessionNotifier = { alert: a => { alerts.push(a); }, clear: () => { clears++; }, notice: (_e, m) => { notices.push(m); } };
  const scheduled: { fn: () => void; delay: number }[] = [];
  let drive: Promise<unknown> = Promise.resolve();
  const transport = createSaxoTransport({ standInOrigin: saxoOrigin, environment, clock, liveOrdersArmed: true });
  const session = createSaxoSession({
    environment, Entry, accountKey, guard,
    ...(opts.accountSubType ? { accountSubType: opts.accountSubType } : {}),
    send: transport, oauthOrigin, notifier, clock,
    reconcile: opts.reconcile ?? (async () => { await hooks.reconcile?.(); return true; }),
    schedule: (fn, delay) => { scheduled.push({ fn, delay }); return () => undefined; },
    // The test plays the person's browser: it follows the authorize URL and delivers the redirect to the loopback listener.
    present: url => {
      drive = (async () => {
        const redirect = new URL(await oauth.authorizeRedirect(url));
        redirect.hostname = '127.0.0.1';
        await fetch(redirect);
      })();
    },
    ...opts.session,
  });
  const broker = createSaxoBroker({ send: session.guardSend(transport), vault: session.vault, environment, accountKey, onDelayedQuote: () => session.reportDelayedQuote() });
  const refreshRequests = () => oauth.requests.filter(r => r.form.grant_type === 'refresh_token');
  const orderPosts = () => saxo.state.requests.filter(r => r.method === 'POST' && r.path === '/trade/v2/orders');
  // Plays the person's browser for one more sign-in on a session built by the test.
  const present = (url: string) => {
    drive = (async () => {
      const redirect = new URL(await oauth.authorizeRedirect(url));
      redirect.hostname = '127.0.0.1';
      await fetch(redirect);
    })();
  };
  async function signInAndConfirm() {
    await session.signIn();
    await drive;
    return session.confirm();
  }
  return { guard, hooks, transport, present, oauthOrigin, saxoOrigin, notifier, clock, Entry, store, oauth, saxo, session, broker, alerts, notices, scheduled, refreshRequests, orderPosts, signInAndConfirm, drive: () => drive, clears: () => clears, environment };
}

test('PKCE: the code_verifier is 43 characters, the challenge is S256 of it, and the authorize URL is pinned to Saxo\'s SIM and LIVE hosts', () => {
  // RFC 7636 appendix B vector.
  assert.equal(codeChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  const verifiers = new Set(Array.from({ length: 50 }, newCodeVerifier));
  assert.equal(verifiers.size, 50);
  for (const v of verifiers) assert.match(v, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(newState(), newState());
  for (const [environment, host] of [['sim', 'sim.logonvalidation.net'], ['live', 'live.logonvalidation.net']] as const) {
    const url = authorizeUrl({ environment, clientId: 'k', redirectUri: 'http://localhost:5555/agent-trader', challenge: 'c', state: 's' });
    assert.equal(url.host, host);
    assert.equal(url.protocol, 'https:');
    assert.equal(url.pathname, '/authorize');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('response_type'), 'code');
  }
  assert.equal(SAXO_AUTH_ORIGIN.sim, 'https://sim.logonvalidation.net');
  assert.equal(SAXO_AUTH_ORIGIN.live, 'https://live.logonvalidation.net');
});

test('PKCE: the loopback listener answers only its own path and state, and delivers the first correct code', async () => {
  const listener = await startLoopbackListener('right-state', 5_000);
  const port = new URL(listener.redirectUri).port;
  assert.equal(new URL(listener.redirectUri).pathname, '/agent-trader');
  const base = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(`${base}/other?code=x&state=right-state`)).status, 404);
  assert.equal((await fetch(`${base}/agent-trader?code=forged&state=wrong-state`)).status, 400);
  assert.equal((await fetch(`${base}/agent-trader?state=right-state`)).status, 400);
  assert.equal((await fetch(`${base}/agent-trader?code=real-code&state=right-state`)).status, 200);
  assert.equal(await listener.code, 'real-code');
  await listener.close();
});

test('Sign-in: authorization code exchange sends the code_verifier, stores exact expiry times, and trading starts only after confirmation', async t => {
  const h = await harness(t, { expiresIn: 900, refreshExpiresIn: 1800, accountSubType: 'UKISA', saxo: { accountSubType: 'UKISA' } });
  assert.equal(h.session.status(), 'signed-out');
  await h.session.signIn();
  await h.drive();
  assert.equal(h.session.status(), 'unconfirmed');
  await assert.rejects(h.broker.open(ORDER, uuid()), NotSentError);
  assert.equal(h.orderPosts().length, 0);

  const exchange = h.oauth.requests[0].form;
  assert.equal(exchange.grant_type, 'authorization_code');
  assert.equal(exchange.client_id, 'sim-app-key');
  assert.match(exchange.code_verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.match(exchange.redirect_uri, /^http:\/\/localhost:\d+\/agent-trader$/);

  assert.deepEqual(await h.session.confirm(), { ok: true });
  assert.equal(h.session.status(), 'active');
  const stored = readSaxoSession(h.Entry, 'sim')!;
  assert.equal(stored.expiresInSeconds, 900);
  assert.equal(stored.refreshExpiresInSeconds, 1800);
  assert.equal(stored.accessExpiresAt - stored.issuedAt, 900_000);
  assert.equal(stored.refreshExpiresAt - stored.issuedAt, 1_800_000);
  assert.equal(stored.codeVerifier, exchange.code_verifier);
  assert.equal(stored.accountKey, 'acct-1');
  assert.deepEqual([...h.store.keys()].sort(), ['agent-trader/saxo-sim-app-key', 'agent-trader/saxo-sim-session']);
  assert.equal(h.scheduled.at(-1)!.delay, 900_000 * REFRESH_FRACTION);
  assert.ok(REFRESH_FRACTION >= 0.75 && REFRESH_FRACTION <= 0.8);
  assert.equal(h.clears(), 1);
});

test('Sign-in: a token answer without exact expires_in and refresh_token_expires_in is refused, never defaulted', async t => {
  const h = await harness(t);
  h.oauth.omitExpiryFields();
  await assert.rejects(h.signInAndConfirm(), /exact expiry/);
  assert.equal(h.session.status(), 'paused');
  assert.equal(h.session.pauseReason(), 'invalid-response');
  assert.equal(h.alerts.length, 1);
});

test('Refresh: ten concurrent callers at the proactive point cause one refresh that sends grant_type, refresh_token, client_id and code_verifier, rotates the token, and persists it before any waiter gets the new token', async t => {
  const h = await harness(t);
  assert.deepEqual(await h.signInAndConfirm(), { ok: true });
  const first = readSaxoSession(h.Entry, 'sim')!;
  h.clock.advance(1200 * 1000 * REFRESH_FRACTION);
  const tokens = await Promise.all(Array.from({ length: 10 }, async () => {
    const { accessToken } = await h.session.vault.read();
    // Each waiter finds the rotated pair already in the key store when it gets the token.
    assert.equal(readSaxoSession(h.Entry, 'sim')!.accessToken, accessToken);
    return accessToken;
  }));
  assert.equal(h.refreshRequests().length, 1);
  assert.equal(new Set(tokens).size, 1);
  assert.notEqual(tokens[0], first.accessToken);
  const sent = h.refreshRequests()[0].form;
  assert.deepEqual(Object.keys(sent).sort(), ['client_id', 'code_verifier', 'grant_type', 'refresh_token']);
  assert.equal(sent.refresh_token, first.refreshToken);
  assert.equal(sent.code_verifier, first.codeVerifier);
  const second = readSaxoSession(h.Entry, 'sim')!;
  assert.notEqual(second.refreshToken, first.refreshToken);
  assert.equal(h.session.status(), 'active');

  // The rotated refresh token is the one the next refresh sends; the stand-in rejects a reused one.
  h.clock.advance(1200 * 1000 * REFRESH_FRACTION);
  await h.session.vault.read();
  assert.equal(h.refreshRequests()[1].form.refresh_token, second.refreshToken);
  assert.equal(h.session.status(), 'active');
});

test('Refresh: firing the scheduled timer refreshes, and the rotation\'s new expires_in and refresh_token_expires_in set the stored expiries and the next timer', async t => {
  const h = await harness(t);
  await h.signInAndConfirm();
  const first = readSaxoSession(h.Entry, 'sim')!;
  h.oauth.settings.expiresIn = 800;
  h.oauth.settings.refreshExpiresIn = 1600;
  h.clock.advance(1200 * 1000 * REFRESH_FRACTION);
  const timer = h.scheduled.at(-1)!;
  assert.equal(timer.delay, 1200 * 1000 * REFRESH_FRACTION);
  timer.fn();
  await until(() => readSaxoSession(h.Entry, 'sim')!.issuedAt !== first.issuedAt);
  assert.equal(h.refreshRequests().length, 1);
  const second = readSaxoSession(h.Entry, 'sim')!;
  assert.equal(second.expiresInSeconds, 800);
  assert.equal(second.refreshExpiresInSeconds, 1600);
  assert.equal(second.accessExpiresAt - second.issuedAt, 800_000);
  assert.equal(second.refreshExpiresAt - second.issuedAt, 1_600_000);
  assert.equal(second.rotating, false);
  assert.equal(h.scheduled.at(-1)!.delay, 800 * 1000 * REFRESH_FRACTION);
});

const until = async (condition: () => boolean) => {
  for (let i = 0; i < 400 && !condition(); i++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(condition(), 'condition was not reached');
};

async function assertRefused(h: Awaited<ReturnType<typeof harness>>) {
  const posts = h.orderPosts().length;
  await assert.rejects(h.broker.open(ORDER, uuid()), NotSentError);
  await assert.rejects(h.broker.close(80_001, 'saxo:211', uuid()), NotSentError);
  await assert.rejects(h.broker.cancel(50_001, uuid()), NotSentError);
  assert.equal(h.orderPosts().length, posts);
  assert.equal(h.saxo.state.requests.filter(r => r.method === 'DELETE').length, 0);
}

test('Pause: an expired refresh token pauses once, alerts "Sign in to Saxo UK", makes no token request, and refuses every buy and close', async t => {
  const h = await harness(t, { expiresIn: 600, refreshExpiresIn: 1200 });
  await h.signInAndConfirm();
  h.clock.advance(1_300_000);
  await assert.rejects(h.session.vault.read(), /expired/);
  assert.equal(h.session.status(), 'paused');
  assert.equal(h.session.pauseReason(), 'refresh-expired');
  assert.equal(h.refreshRequests().length, 0);
  assert.equal(h.alerts.length, 1);
  assert.equal(h.alerts[0].title, 'Sign in to Saxo UK');
  await assertRefused(h);
  await h.session.maintain();
  assert.equal(h.refreshRequests().length, 0);
  assert.equal(h.alerts.length, 1);
});

test('Pause: invalid_grant on refresh pauses at once and the token endpoint is never called again', async t => {
  const h = await harness(t);
  await h.signInAndConfirm();
  h.clock.advance(1200 * 1000 * REFRESH_FRACTION);
  h.oauth.replyNext({ status: 400, body: { error: 'invalid_grant' } });
  await assert.rejects(h.session.vault.read());
  assert.equal(h.session.pauseReason(), 'invalid-grant');
  for (let i = 0; i < 20; i++) {
    h.clock.advance(60_000);
    await h.session.maintain();
    await h.session.vault.read().catch(() => undefined);
    await h.session.vault.write().catch(() => undefined);
  }
  assert.equal(h.refreshRequests().length, 1);
  assert.equal(h.alerts.length, 1);
  await assertRefused(h);
});

test('Pause: a 403, a 5xx or an unusable answer on the token endpoint pauses too, with exactly one request', async t => {
  for (const [reply, reason] of [[{ status: 403, body: 'Access Denied' }, 'akamai'], [{ status: 503, body: {} }, 'refresh-failed'], [{ status: 201, body: { access_token: 'x' } }, 'invalid-response']] as const) {
    const h = await harness(t);
    await h.signInAndConfirm();
    h.clock.advance(1200 * 1000 * REFRESH_FRACTION);
    h.oauth.replyNext(reply);
    await assert.rejects(h.session.vault.read());
    assert.equal(h.session.pauseReason(), reason);
    await h.session.vault.read().catch(() => undefined);
    assert.equal(h.refreshRequests().length, 1);
  }
});

test('Pause: a key store that cannot keep the rotated tokens pauses instead of trusting memory', async t => {
  let fail = false;
  const h = await harness(t, { failWrites: () => fail });
  await h.signInAndConfirm();
  h.clock.advance(1200 * 1000 * REFRESH_FRACTION);
  // The rotation marker is written before the grant is spent; the write that stores the new tokens fails.
  let release!: () => void;
  h.oauth.replyNext({ status: 201, body: { access_token: 'a2', refresh_token: 'r2', expires_in: 1200, refresh_token_expires_in: 2400 }, gate: new Promise<void>(resolve => { release = resolve; }) });
  const reading = h.session.vault.read();
  await until(() => h.refreshRequests().length === 1);
  fail = true;
  release();
  await assert.rejects(reading, /locked/);
  assert.equal(h.refreshRequests().length, 1, 'the grant was spent once');
  assert.equal(h.session.pauseReason(), 'persist-failed');
  assert.equal(h.alerts.length, 1);
  await assertRefused(h);
  fail = false;
  const restarted = createSaxoSession({ guard: h.guard, environment: 'sim', Entry: h.Entry, accountKey: 'acct-1', send: h.transport, oauthOrigin: h.oauthOrigin, clock: h.clock });
  await restarted.maintain();
  await restarted.vault.read().catch(() => undefined);
  assert.equal(h.refreshRequests().length, 1, 'the spent grant is never sent again');
});

const DENIALS: [string, { status: number; body: unknown; headers?: Record<string, string> }, string][] = [
  ['401', { status: 401, body: { ErrorInfo: { ErrorCode: 'Unauthorized' } } }, 'unauthorized'],
  ['session reset', { status: 401, body: { ErrorInfo: { ErrorCode: 'SessionReset', Message: 'Session reset' } } }, 'session-reset'],
  ['read-only 403', { status: 403, body: { ErrorInfo: { ErrorCode: 'Forbidden', Message: 'Application is NOT enabled for trading' } } }, 'read-only'],
  ['Akamai 403', { status: 403, body: '<HTML>Access Denied Reference #18.2d', headers: { server: 'AkamaiGHost', 'content-type': 'text/html' } }, 'akamai'],
];

for (const [label, reply, reason] of DENIALS) {
  test(`Pause: a ${label} from Saxo pauses with ${reason}, alerts once, and every later buy and close is refused before the network`, async t => {
    const h = await harness(t, { saxo: { onRequest: req => (req.path === '/port/v1/balances/me' ? reply : null) } });
    assert.deepEqual(await h.signInAndConfirm(), { ok: true });
    const guarded = h.session.guardSend(createSaxoTransport({ standInOrigin: h.saxo.origin!, environment: 'sim', clock: h.clock }));
    await assert.rejects(guarded({ method: 'GET', path: '/port/v1/balances/me', credentials: await h.session.vault.read() }));
    assert.equal(h.session.status(), 'paused');
    assert.equal(h.session.pauseReason(), reason);
    assert.equal(h.alerts.length, 1);
    // A 401 is alerted from its headers; the body that names a session reset only refines the stored reason.
    assert.equal(h.alerts[0].reason, reason === 'session-reset' ? 'unauthorized' : reason);
    const seen = h.saxo.state.requests.length;
    await assertRefused(h);
    // An Akamai or 401 pause stops even reads; a read-only pause still lets reconciliation read.
    if (reason === 'read-only') await h.session.vault.read();
    else {
      await assert.rejects(h.session.vault.read());
      assert.equal(h.saxo.state.requests.length, seen, 'no request reaches Saxo after the pause');
    }
    assert.equal(h.refreshRequests().length, 0);
  });
}

test('Pause: a delayed LIVE quote pauses the session and refuses the buy', async t => {
  const h = await harness(t, {
    environment: 'live', accountKey: 'acct-live',
    saxo: { quotes: { 211: { ask: 40, bid: 39.95, lastTraded: 40, delayedByMinutes: 15 } } },
  });
  assert.deepEqual(await h.signInAndConfirm(), { ok: true });
  await assert.rejects(h.broker.open(ORDER, uuid()), /delayed/);
  assert.equal(h.session.pauseReason(), 'delayed-quotes');
  assert.equal(h.alerts.length, 1);
  await assertRefused(h);
});

test('Resume: buys and closes stay refused until a fresh sign-in, the matching account and journal reconciliation all pass', async t => {
  let reconcileFails = true;
  const h = await harness(t, { reconcile: async () => { if (reconcileFails) throw new Error('journal'); return true; } });
  reconcileFails = false;
  assert.deepEqual(await h.signInAndConfirm(), { ok: true });
  await h.broker.open(ORDER, uuid());
  h.session.reportDelayedQuote();
  assert.equal(h.session.status(), 'paused');

  assert.deepEqual(await h.session.confirm(), { ok: false, reason: 'a fresh browser sign-in is required first' });
  await assertRefused(h);

  await h.session.signIn();
  await h.drive();
  assert.equal(h.session.status(), 'paused', 'signing in alone does not resume trading');
  await assertRefused(h);

  reconcileFails = true;
  assert.deepEqual(await h.session.confirm(), { ok: false, reason: 'order journal reconciliation failed' });
  assert.equal(h.session.status(), 'paused');
  await assertRefused(h);

  reconcileFails = false;
  assert.deepEqual(await h.session.confirm(), { ok: true });
  assert.equal(h.session.status(), 'active');
  assert.equal(readSaxoSession(h.Entry, 'sim')!.pause, null);
  h.clock.advance(2_000);
  await h.broker.open(ORDER, uuid());
  assert.equal(h.orderPosts().length, 2);
});

test('Resume: an account whose AccountKey or AccountSubType differs from the configured one pauses and stays refused', async t => {
  for (const [config, saxo] of [
    [{ accountSubType: 'UKISA' }, { accountSubType: 'Normal' }],
    [{ accountKey: 'acct-1' }, { accountKey: 'someone-elses' }],
  ] as const) {
    const h = await harness(t, { ...config, saxo });
    const result = await h.signInAndConfirm();
    assert.equal(result.ok, false);
    assert.equal(h.session.status(), 'paused');
    assert.equal(h.session.pauseReason(), 'account-mismatch');
    assert.equal(h.alerts.length, 1);
    await assertRefused(h);
  }
});

test('Resume: a session that was never signed in refuses every buy and close', async t => {
  const h = await harness(t);
  await assert.rejects(h.session.vault.write(), NotSentError);
  assert.equal(h.session.status(), 'signed-out');
  await assertRefused(h);
  assert.deepEqual(await h.session.confirm(), { ok: false, reason: 'a fresh browser sign-in is required first' });
});

test('Restart: a pause survives a new session on the same key store entries and needs a new sign-in', async t => {
  const h = await harness(t);
  await h.signInAndConfirm();
  h.session.reportDelayedQuote();
  const again = createSaxoSession({ guard: h.guard, environment: 'sim', Entry: h.Entry, accountKey: 'acct-1', send: createSaxoTransport({ standInOrigin: h.saxo.origin!, environment: 'sim' }), oauthOrigin: h.oauth.origin!, clock: h.clock });
  assert.equal(again.status(), 'paused');
  assert.equal(again.pauseReason(), 'delayed-quotes');
  await assert.rejects(again.vault.write(), NotSentError);
});

test('Keys: SIM and LIVE use their own entries, and a LIVE start is refused when any LIVE key, token or code_verifier equals SIM', async t => {
  assert.deepEqual(SAXO_ENTRIES, {
    sim: { appKey: 'saxo-sim-app-key', session: 'saxo-sim-session' },
    live: { appKey: 'saxo-live-app-key', session: 'saxo-live-session' },
  });
  const sim = await harness(t);
  await sim.signInAndConfirm();
  const { Entry, store } = sim;
  assert.throws(() => checkSaxoLiveSeparate(Entry), /missing/);
  assert.throws(() => storeSaxoAppKey(Entry, 'live', 'sim-app-key'), /equals a SIM one/);
  storeSaxoAppKey(Entry, 'live', 'live-app-key');
  assert.doesNotThrow(() => checkSaxoLiveSeparate(Entry));
  const simSession = JSON.parse(store.get('agent-trader/saxo-sim-session')!);
  for (const field of ['accessToken', 'refreshToken', 'codeVerifier']) {
    store.set('agent-trader/saxo-live-session', JSON.stringify({ ...simSession, accessToken: 'live-access', refreshToken: 'live-refresh', codeVerifier: 'live-verifier-live-verifier-live-verifier', [field]: simSession[field] }));
    assert.throws(() => checkSaxoLiveSeparate(Entry), /equals a SIM one/, field);
    assert.throws(() => createSaxoSession({ environment: 'live', Entry, accountKey: 'a', send: createSaxoTransport({ environment: 'live' }) }), /equals a SIM one/, field);
  }
  store.set('agent-trader/saxo-live-app-key', 'sim-app-key');
  store.delete('agent-trader/saxo-live-session');
  assert.throws(() => createSaxoSession({ environment: 'live', Entry, accountKey: 'a', send: createSaxoTransport({ environment: 'live' }) }), /equals a SIM one/);
});

test('Keys: a LIVE refresh that returns a SIM token is refused when persisting and pauses', async t => {
  const h = await harness(t, { environment: 'live', accountKey: 'acct-live' });
  await h.signInAndConfirm();
  const live = readSaxoSession(h.Entry, 'live')!;
  // A SIM session holding the very token the LIVE server will issue next.
  const issued = 'live-access-clash';
  h.oauth.replyNext({ status: 201, body: { access_token: issued, refresh_token: 'live-refresh-clash', expires_in: 1200, refresh_token_expires_in: 2400 } });
  new h.Entry('agent-trader', 'saxo-sim-session').setPassword(JSON.stringify({ ...live, accessToken: issued, refreshToken: 'sim-refresh', codeVerifier: 'sim-verifier-sim-verifier-sim-verifier-0' }));
  h.clock.advance(1200 * 1000 * REFRESH_FRACTION);
  await assert.rejects(h.session.vault.read(), /equals a SIM one/);
  assert.equal(h.session.pauseReason(), 'persist-failed');
});

test('Keys: the OAuth origin override is accepted only on loopback, so tokens cannot be sent to another host', async t => {
  const h = await harness(t);
  for (const origin of ['https://evil.example', 'http://evil.example', 'http://10.0.0.5:80']) {
    assert.throws(() => createSaxoSession({ guard: h.guard, environment: 'sim', Entry: h.Entry, accountKey: 'a', send: createSaxoTransport({ environment: 'sim' }), oauthOrigin: origin }), /loopback/);
  }
});

test('Monday notice: the weekly sign-in notice is sent once on a Monday and not on other days', async t => {
  const monday = await harness(t, { start: MONDAY });
  await monday.signInAndConfirm();
  monday.session.start();
  monday.session.start();
  await monday.session.maintain();
  assert.equal(monday.notices.length, 1);
  assert.match(monday.notices[0], /Monday: sign in to Saxo UK/);
  monday.clock.advance(24 * 3_600_000);
  await monday.session.maintain();
  assert.equal(monday.notices.length, 1, 'Tuesday brings none');
  monday.clock.advance(6 * 24 * 3_600_000);
  await monday.session.maintain();
  assert.equal(monday.notices.length, 2, 'the next Monday brings one');
});

test('Alerts: the file notifier writes the desktop alert and clears it, and a file that cannot be written does not hide the notification', async t => {
  const { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'saxo-alert-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const shown: { title: string; body: string }[] = [];
  const notifier = createFileNotifier({ file: e => join(dir, `${e}.json`), notify: n => { shown.push(n); } });
  notifier.alert({ environment: 'sim', title: 'Sign in to Saxo UK', reason: 'akamai', at: 5 });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'sim.json'), 'utf8')), { environment: 'sim', title: 'Sign in to Saxo UK', reason: 'akamai', at: 5 });
  assert.equal(shown[0].title, 'Sign in to Saxo UK');
  notifier.clear('sim');
  assert.equal(existsSync(join(dir, 'sim.json')), false);
  // A file path under a regular file cannot be created; the notification is still raised first.
  writeFileSync(join(dir, 'blocker'), 'x');
  const blocked = createFileNotifier({ file: () => join(dir, 'blocker', 'sim.json'), notify: n => { shown.push(n); } });
  assert.throws(() => blocked.alert({ environment: 'sim', title: 'Sign in to Saxo UK', reason: 'akamai', at: 6 }));
  assert.equal(shown.length, 2);
  // And a notifier that throws does not stop the file.
  const failing = createFileNotifier({ file: e => join(dir, `${e}.json`), notify: () => { throw new Error('no daemon'); } });
  failing.alert({ environment: 'live', title: 'Sign in to Saxo UK', reason: 'akamai', at: 7 });
  assert.equal(existsSync(join(dir, 'live.json')), true);
});

// ---- Interleavings, restarts and recovery ----

test('Dropped connection: a token request that is cut off pauses with one attempt and is never retried', async t => {
  const h = await harness(t);
  await h.signInAndConfirm();
  h.clock.advance(1200 * 1000 * REFRESH_FRACTION);
  h.oauth.replyNext({ status: 0, drop: true });
  await assert.rejects(h.session.vault.read());
  assert.equal(h.session.pauseReason(), 'refresh-failed');
  for (let i = 0; i < 10; i++) { await h.session.maintain(); await h.session.vault.read().catch(() => undefined); }
  assert.equal(h.refreshRequests().length, 1);
  assert.equal(h.alerts.length, 1);
});

test('Queue: an order waiting for capacity when the session pauses, or is signed in again, never leaves', async t => {
  for (const interrupt of ['pause', 'sign-in'] as const) {
    const h = await harness(t);
    await h.signInAndConfirm();
    await h.broker.open(ORDER, uuid());
    const queued = h.broker.open(ORDER, uuid());
    queued.catch(() => undefined);
    await until(() => h.clock.sleeping > 0);
    if (interrupt === 'pause') h.session.reportDelayedQuote();
    else { await h.session.signIn(); await h.drive(); }
    h.clock.advance(1_100);
    await assert.rejects(queued, NotSentError);
    assert.equal(h.orderPosts().length, 1, interrupt);
  }
});

test('Race: a refresh still in flight when the session pauses is dropped, and its tokens never overwrite the pause', async t => {
  const h = await harness(t);
  await h.signInAndConfirm();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  h.oauth.replyNext({ status: 201, body: { access_token: 'late-access', refresh_token: 'late-refresh', expires_in: 1200, refresh_token_expires_in: 2400 }, gate });
  h.clock.advance(1200 * 1000 * REFRESH_FRACTION);
  const waiter = h.session.vault.read();
  waiter.catch(() => undefined);
  await until(() => h.refreshRequests().length === 1);
  h.session.reportDelayedQuote();
  release();
  await assert.rejects(waiter, /changed while/);
  const stored = readSaxoSession(h.Entry, 'sim')!;
  assert.notEqual(stored.accessToken, 'late-access');
  assert.equal(stored.pause?.reason, 'delayed-quotes');
  assert.equal(h.session.status(), 'paused');
  await assertRefused(h);
});

test('Race: a confirmation still reconciling when the session pauses or signs in again does not resume trading', async t => {
  for (const interrupt of ['pause', 'sign-in'] as const) {
    const h = await harness(t);
    await h.signInAndConfirm();
    h.session.reportDelayedQuote();
    await h.session.signIn();
    await h.drive();
    let release!: () => void;
    h.hooks.reconcile = () => new Promise<void>(resolve => { release = resolve; });
    const confirming = h.session.confirm();
    await until(() => release !== undefined);
    if (interrupt === 'pause') h.session.reportDelayedQuote();
    else { h.hooks.reconcile = undefined; await h.session.signIn(); await h.drive(); }
    release();
    const result = await confirming;
    assert.equal(result.ok, false, interrupt);
    assert.equal(h.session.status() === 'active', false, interrupt);
    assert.equal(readSaxoSession(h.Entry, 'sim')!.confirmedAt, null, interrupt);
    await assertRefused(h);
  }
});

test('Restart: a refresh whose rotation cannot be recorded is not sent, and one cut short after it was recorded is not sent again', async t => {
  let failing = false;
  const h = await harness(t, { failWrites: () => failing });
  await h.signInAndConfirm();
  h.clock.advance(1200 * 1000 * REFRESH_FRACTION);
  failing = true;
  await assert.rejects(h.session.vault.read(), /locked/);
  assert.equal(h.refreshRequests().length, 0, 'the grant was never spent');
  assert.equal(h.session.pauseReason(), 'persist-failed');
  failing = false;

  // A process that dies with its request in flight: the record says rotating, so a restart stays paused.
  const h2 = await harness(t);
  await h2.signInAndConfirm();
  let release!: () => void;
  h2.oauth.replyNext({ status: 201, body: {}, gate: new Promise<void>(resolve => { release = resolve; }) });
  h2.clock.advance(1200 * 1000 * REFRESH_FRACTION);
  h2.session.vault.read().catch(() => undefined);
  await until(() => h2.refreshRequests().length === 1);
  const restarted = createSaxoSession({ guard: h2.guard, environment: 'sim', Entry: h2.Entry, accountKey: 'acct-1', send: h2.transport, oauthOrigin: h2.oauthOrigin, clock: h2.clock });
  assert.equal(restarted.status(), 'paused');
  await restarted.maintain();
  await restarted.vault.read().catch(() => undefined);
  await assert.rejects(restarted.vault.write(), NotSentError);
  assert.equal(h2.refreshRequests().length, 1, 'the restarted session sent no second grant');
  release();
});

test('Identity: a session confirmed for one account does not authorise a restart configured for another AccountKey, AccountSubType or ClientKey', async t => {
  const h = await harness(t, { accountSubType: 'UKISA', saxo: { accountSubType: 'UKISA' } });
  await h.signInAndConfirm();
  for (const change of [{ accountKey: 'acct-2' }, { accountSubType: 'Normal' }, { clientKey: 'other-client' }]) {
    const other = createSaxoSession({ guard: h.guard, environment: 'sim', Entry: h.Entry, accountKey: 'acct-1', accountSubType: 'UKISA', ...change, send: h.transport, oauthOrigin: h.oauthOrigin, clock: h.clock });
    assert.equal(other.status(), 'unconfirmed', JSON.stringify(change));
    await assert.rejects(other.vault.write(), NotSentError);
  }
  assert.equal(h.session.status(), 'active');
});

test('Identity: confirmation fails on a conflicting ClientKey, and an order that names another account is refused at dispatch', async t => {
  const conflicting = await harness(t, { saxo: { onRequest: req => req.path === '/port/v1/accounts/me'
    ? { status: 200, body: { Data: [{ AccountKey: 'acct-1', ClientKey: 'someone-else', AccountSubType: 'Normal', IsDefault: true, Active: true }] } } : null } });
  assert.equal((await conflicting.signInAndConfirm()).ok, false);
  assert.equal(conflicting.session.pauseReason(), 'account-mismatch');
  const wrongClient = await harness(t, { session: { clientKey: 'not-this-client' } });
  assert.equal((await wrongClient.signInAndConfirm()).ok, false);

  const h = await harness(t);
  await h.signInAndConfirm();
  const elsewhere = createSaxoBroker({ send: h.session.guardSend(h.transport), vault: h.session.vault, environment: 'sim', accountKey: 'another-account' });
  await assert.rejects(elsewhere.open(ORDER, uuid()), /confirmed account/);
  assert.equal(h.orderPosts().length, 0);
  await h.broker.open(ORDER, uuid());
  assert.equal(h.orderPosts().length, 1);
});

test('Recovery: after an auth loss the confirmation reads the journal through the guarded broker, and a failed read keeps trading off', async t => {
  const flags = { deny: false, failBalances: false };
  const h = await harness(t, { saxo: { onRequest: req => {
    if (flags.deny && req.path === '/port/v1/positions/me') return { status: 403, body: '<HTML>Access Denied Reference #1', headers: { server: 'AkamaiGHost', 'content-type': 'text/html' } };
    if (flags.failBalances && req.path === '/port/v1/balances/me') return { status: 500, body: {} };
    return null;
  } } });
  await h.signInAndConfirm();
  flags.deny = true;
  await h.broker.portfolio().catch(() => undefined);
  flags.deny = false;
  assert.equal(h.session.pauseReason(), 'akamai');
  await assert.rejects(h.broker.portfolio());

  h.hooks.reconcile = async () => { await h.broker.portfolio().catch(() => undefined); };
  await h.session.signIn();
  await h.drive();
  flags.failBalances = true;
  const failed = await h.session.confirm();
  assert.deepEqual(failed, { ok: false, reason: 'order journal reconciliation failed' });
  assert.equal(h.session.status(), 'paused');
  await assertRefused(h);

  flags.failBalances = false;
  const seen = h.saxo.state.requests.length;
  assert.deepEqual(await h.session.confirm(), { ok: true });
  assert.ok(h.saxo.state.requests.length > seen, 'the journal was read with the new credentials');
  assert.equal(h.session.status(), 'active');
  assert.ok(await h.broker.portfolio(), 'reads work again with the confirmed credentials');
});

test('Denials: a stricter denial replaces a milder pause, and any denial during re-sign-in voids it', async t => {
  const flags = { deny: null as null | { status: number; body: unknown; headers?: Record<string, string> } };
  const h = await harness(t, { saxo: { onRequest: req => (flags.deny && req.path === '/port/v1/balances/me' ? flags.deny : null) } });
  await h.signInAndConfirm();
  h.session.reportDelayedQuote();
  const probe = h.session.guardSend(h.transport);
  flags.deny = { status: 401, body: { ErrorInfo: { ErrorCode: 'Unauthorized' } } };
  await probe({ method: 'GET', path: '/port/v1/balances/me', credentials: { accessToken: (await h.session.vault.read()).accessToken } }).catch(() => undefined);
  assert.equal(h.session.pauseReason(), 'unauthorized');
  assert.equal(h.alerts.length, 2);
  await assert.rejects(h.session.vault.read());

  // A read-only pause during a fresh sign-in: a later Akamai answer voids that sign-in.
  const g = await harness(t, { saxo: { onRequest: req => (flags.deny && req.path === '/port/v1/balances/me' ? flags.deny : null) } });
  await g.signInAndConfirm();
  g.session.reportDelayedQuote();
  await g.session.signIn();
  await g.drive();
  flags.deny = { status: 403, body: '<HTML>Access Denied', headers: { server: 'AkamaiGHost', 'content-type': 'text/html' } };
  await g.session.guardSend(g.transport)({ method: 'GET', path: '/port/v1/balances/me', credentials: await g.session.vault.read() }).catch(() => undefined);
  assert.deepEqual(await g.session.confirm(), { ok: false, reason: 'a fresh browser sign-in is required first' });
});

test('Sign-in failures: a rejected code exchange or an unstorable session pauses and alerts, and a refused confirmation write keeps the pause', async t => {
  const rejected = await harness(t);
  await rejected.signInAndConfirm();
  rejected.oauth.replyNext({ status: 400, body: { error: 'invalid_grant' } });
  await assert.rejects(rejected.session.signIn().then(() => rejected.drive()));
  await rejected.drive().catch(() => undefined);
  assert.equal(rejected.session.pauseReason(), 'invalid-grant');
  assert.equal(rejected.alerts.length, 1);
  await assertRefused(rejected);

  let failing = false;
  const unstorable = await harness(t, { failWrites: () => failing });
  failing = true;
  await assert.rejects(unstorable.session.signIn().then(() => unstorable.drive()));
  await unstorable.drive().catch(() => undefined);
  assert.equal(unstorable.session.pauseReason(), 'persist-failed');

  failing = false;
  const refused = await harness(t, { failWrites: () => failing });
  await refused.session.signIn();
  await refused.drive();
  failing = true;
  assert.deepEqual(await refused.session.confirm(), { ok: false, reason: 'the confirmed session could not be stored' });
  assert.equal(refused.session.status(), 'paused');
  await assertRefused(refused);
});

test('Deadlines: the refresh token\'s own expiry pauses even while the access token is valid, and a write meeting both expired raises the alert', async t => {
  const shortRefresh = await harness(t, { expiresIn: 1200, refreshExpiresIn: 600 });
  await shortRefresh.signInAndConfirm();
  assert.equal(shortRefresh.scheduled.at(-1)!.delay, 600_000, 'the timer wakes at the refresh token\'s expiry');
  shortRefresh.clock.advance(601_000);
  assert.equal(shortRefresh.session.status(), 'expired');
  await assert.rejects(shortRefresh.broker.open(ORDER, uuid()), NotSentError);
  assert.equal(shortRefresh.session.pauseReason(), 'refresh-expired');
  assert.equal(shortRefresh.alerts.length, 1);
  assert.equal(shortRefresh.refreshRequests().length, 0);

  const timerPause = await harness(t, { expiresIn: 1200, refreshExpiresIn: 600 });
  await timerPause.signInAndConfirm();
  timerPause.clock.advance(601_000);
  timerPause.scheduled.at(-1)!.fn();
  await until(() => timerPause.session.status() === 'paused');
  assert.equal(timerPause.alerts.length, 1);

  const bothExpired = await harness(t, { expiresIn: 600, refreshExpiresIn: 1200 });
  await bothExpired.signInAndConfirm();
  bothExpired.clock.advance(1_300_000);
  await assert.rejects(bothExpired.broker.close(80_001, 'saxo:211', uuid()), NotSentError);
  assert.equal(bothExpired.alerts.length, 1);
  assert.equal(bothExpired.session.pauseReason(), 'refresh-expired');

  const restart = await harness(t, { expiresIn: 600, refreshExpiresIn: 1200 });
  await restart.signInAndConfirm();
  restart.clock.advance(1_300_000);
  const again = createSaxoSession({ guard: restart.guard, environment: 'sim', Entry: restart.Entry, accountKey: 'acct-1', send: restart.transport, oauthOrigin: restart.oauthOrigin, clock: restart.clock, notifier: restart.notifier });
  again.start();
  assert.equal(again.pauseReason(), 'refresh-expired');
  again.stop();
});

test('Writers: a session that finds another process stored a newer record adopts it and does not spend its own old grant', async t => {
  const h = await harness(t);
  await h.signInAndConfirm();
  const other = createSaxoSession({ guard: h.guard, environment: 'sim', Entry: h.Entry, accountKey: 'acct-1', send: h.transport, oauthOrigin: h.oauthOrigin, clock: h.clock, present: h.present, reconcile: async () => true });
  await other.signIn();
  await h.drive();
  const requestsBefore = h.oauth.requests.length;
  await h.session.vault.read();
  assert.equal(h.oauth.requests.length, requestsBefore, 'no grant was sent from the stale copy');
  assert.equal(h.session.status(), 'unconfirmed');
  await assert.rejects(h.session.vault.write(), NotSentError);
  assert.equal(readSaxoSession(h.Entry, 'sim')!.signInPending, true);
});

test('Delayed quotes: LIVE rates polling pauses the session, SIM does not', async t => {
  const quotes = { 211: { ask: 40, bid: 39.95, lastTraded: 40, delayedByMinutes: 15 } };
  const live = await harness(t, { environment: 'live', saxo: { quotes } });
  await live.signInAndConfirm();
  await live.broker.rates([211]);
  assert.equal(live.session.pauseReason(), 'delayed-quotes');
  const sim = await harness(t, { saxo: { quotes } });
  await sim.signInAndConfirm();
  await sim.broker.rates([211]);
  assert.equal(sim.session.status(), 'active');
});

test('Keys: a SIM value found in any LIVE slot is refused, at setup, at start and when a session is stored', async t => {
  const sim = await harness(t);
  await sim.signInAndConfirm();
  const simSession = readSaxoSession(sim.Entry, 'sim')!;
  // A SIM refresh token used as the LIVE app key, and a SIM app key in a LIVE token slot.
  assert.throws(() => storeSaxoAppKey(sim.Entry, 'live', simSession.refreshToken), /equals a SIM one/);
  assert.throws(() => storeSaxoAppKey(sim.Entry, 'live', 'sim-app-key'), /equals a SIM one/);
  storeSaxoAppKey(sim.Entry, 'live', 'live-app-key');
  sim.store.set('agent-trader/saxo-live-session', JSON.stringify({ ...simSession, accessToken: 'sim-app-key', refreshToken: 'live-r', codeVerifier: 'live-v-live-v-live-v-live-v-live-v-live-v' }));
  assert.throws(() => checkSaxoLiveSeparate(sim.Entry), /equals a SIM one/);
  // And SIM keys cannot be set to a LIVE value either.
  sim.store.delete('agent-trader/saxo-live-session');
  assert.throws(() => storeSaxoAppKey(sim.Entry, 'sim', 'live-app-key'), /SIM credential equals a LIVE one/);
});

test('Timers: the Monday reminder survives a Sunday pause, and a stopped session does not rearm after a late refresh', async t => {
  const sunday = new Date(2026, 11, 13, 12, 0, 0).getTime();
  const h = await harness(t, { start: sunday });
  await h.signInAndConfirm();
  h.session.start();
  h.session.reportDelayedQuote();
  h.clock.advance(24 * 3_600_000);
  const reminder = h.scheduled.filter(timer => timer.delay === 3_600_000).at(-1)!;
  reminder.fn();
  assert.equal(h.notices.length, 1);
  assert.equal(h.scheduled.filter(timer => timer.delay === 3_600_000).length, 2, 'the reminder armed the next hour');

  const g = await harness(t);
  await g.signInAndConfirm();
  let release!: () => void;
  g.oauth.replyNext({ status: 201, body: { access_token: 'a2', refresh_token: 'r2', expires_in: 1200, refresh_token_expires_in: 2400 }, gate: new Promise<void>(resolve => { release = resolve; }) });
  g.clock.advance(1200 * 1000 * REFRESH_FRACTION);
  const waiter = g.session.vault.read();
  await until(() => g.refreshRequests().length === 1);
  g.session.stop();
  const timers = g.scheduled.length;
  release();
  await waiter;
  assert.equal(g.scheduled.length, timers, 'a refresh that finished after stop armed no timer');
});

test('Loopback: a request target that is not a URL is answered with 400 and the sign-in still completes', async () => {
  const net = await import('node:net');
  const listener = await startLoopbackListener('s1', 5_000);
  const port = Number(new URL(listener.redirectUri).port);
  const answer = await new Promise<string>((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write('GET http://[::1 HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
    let text = '';
    socket.on('data', chunk => { text += chunk; });
    socket.on('end', () => resolve(text));
    socket.on('error', reject);
  });
  assert.match(answer, /^HTTP\/1\.1 400/);
  assert.equal((await fetch(`http://127.0.0.1:${port}/agent-trader?code=c&state=s1`)).status, 200);
  assert.equal(await listener.code, 'c');
  await listener.close();
});

test('Dispatch: credentials replaced by a rotation while an order waited are refused, and a read after the refresh token expired pauses without a token request', async t => {
  const h = await harness(t);
  await h.signInAndConfirm();
  const stale = (await h.session.vault.write()).accessToken;
  h.clock.advance(1200 * 1000 * REFRESH_FRACTION);
  await h.session.vault.read();
  assert.equal(h.refreshRequests().length, 1);
  const body = { AccountKey: 'acct-1', Uic: 211, AssetType: 'Stock', BuySell: 'Buy', Amount: 1, OrderType: 'Limit', OrderPrice: 40 };
  await assert.rejects(h.session.guardSend(h.transport)({ method: 'POST', path: '/trade/v2/orders', body, credentials: { accessToken: stale } }), /replaced/);
  assert.equal(h.orderPosts().length, 0);

  const g = await harness(t, { expiresIn: 1200, refreshExpiresIn: 600 });
  await g.signInAndConfirm();
  g.clock.advance(601_000);
  await assert.rejects(g.session.vault.read(), /expired/);
  assert.equal(g.session.pauseReason(), 'refresh-expired');
  assert.equal(g.refreshRequests().length, 0);
});

test('Pause: a read after a milder pause, with the access token due, sends no token request', async t => {
  const h = await harness(t);
  await h.signInAndConfirm();
  h.session.reportDelayedQuote();
  h.clock.advance(1200 * 1000 * REFRESH_FRACTION);
  await h.session.vault.read();
  assert.equal(h.refreshRequests().length, 0);
});

test('Dispatch: the caller\'s beforeWrite runs once per dispatch, and a GET after the refresh token expired pauses', async t => {
  const h = await harness(t, { expiresIn: 1200, refreshExpiresIn: 600 });
  await h.signInAndConfirm();
  let calls = 0;
  await h.session.guardSend(h.transport)({ method: 'GET', path: '/port/v1/balances/me', credentials: await h.session.vault.read(), beforeWrite: () => { calls++; } });
  assert.equal(calls, 1);
  h.clock.advance(601_000);
  await assert.rejects(h.session.guardSend(h.transport)({ method: 'GET', path: '/port/v1/balances/me', credentials: { accessToken: 'x' } }), NotSentError);
  assert.equal(h.session.pauseReason(), 'refresh-expired');
});

test('Confirm: a record found mid-rotation is never confirmed, even with a fresh sign-in pending', async t => {
  const h = await harness(t);
  await h.session.signIn();
  await h.drive();
  const record = readSaxoSession(h.Entry, 'sim')!;
  h.store.set('agent-trader/saxo-sim-session', JSON.stringify({ ...record, rotating: true, revision: record.revision + 1 }));
  const result = await h.session.confirm();
  assert.equal(result.ok, false);
  assert.equal(h.session.status() === 'active', false);
});

test('Keys: a LIVE key is refused when the SIM session entry no longer parses but still holds a matching token', async t => {
  const h = await harness(t);
  await h.signInAndConfirm();
  const record = readSaxoSession(h.Entry, 'sim')!;
  h.store.set('agent-trader/saxo-sim-session', JSON.stringify({ accessToken: record.accessToken, broken: true }));
  assert.throws(() => storeSaxoAppKey(h.Entry, 'live', record.accessToken), /equals a SIM one/);
});

async function freshSignIn(h: Awaited<ReturnType<typeof harness>>) {
  await h.session.signIn();
  await h.drive();
}

test('Ownership: two sessions holding the same revision spend the refresh token once, and a held lock refuses the write', async t => {
  const h = await harness(t);
  await h.signInAndConfirm();
  const twin = createSaxoSession({ guard: h.guard, environment: 'sim', Entry: h.Entry, accountKey: 'acct-1', send: h.transport, oauthOrigin: h.oauthOrigin, clock: h.clock });
  h.clock.advance(1200 * 1000 * REFRESH_FRACTION);
  await Promise.allSettled([h.session.vault.read(), twin.vault.read()]);
  assert.equal(h.refreshRequests().length, 1);

  const dir = mkdtempSync(join(tmpdir(), 'saxo-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const one = createFileSessionGuard('sim', dir);
  const two = createFileSessionGuard('sim', dir);
  one.exclusive(() => assert.throws(() => two.exclusive(() => undefined), /locked by another process/));
  assert.equal(two.exclusive(() => 'free again'), 'free again');
  const id = one.markPaused({ reason: 'unauthorized', signIn: 's' });
  assert.deepEqual(two.stops().map(stop => stop.reason), ['unauthorized']);
  // A stop added while another is being lifted is a marker of its own and stays.
  const later = two.markPaused({ reason: 'akamai', signIn: 's' });
  two.clearPaused([id]);
  assert.deepEqual(one.stops().map(stop => stop.reason), ['akamai']);
  one.clearPaused([later]);
  assert.deepEqual(one.stops(), []);
  // A marker cut short on disk still stops trading.
  writeFileSync(join(dir, 'saxo-sim-session.paused', id), '{"reason":');
  assert.deepEqual(one.stops(), [{ id, reason: 'persist-failed', signIn: '' }]);
});

test('Stale sign-in: an exchange overtaken by a later sign-in publishes nothing and raises no pause', async t => {
  for (const outcome of ['success', 'failure'] as const) {
    const h = await harness(t);
    await h.signInAndConfirm();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    h.oauth.replyNext(outcome === 'success'
      ? { status: 201, body: { access_token: 'old-a', refresh_token: 'old-r', expires_in: 1200, refresh_token_expires_in: 2400 }, gate }
      : { status: 400, body: { error: 'invalid_grant' }, gate });
    const first = h.session.signIn();
    first.catch(() => undefined);
    const firstBrowser = h.drive();
    await until(() => h.oauth.requests.filter(r => r.form.grant_type === 'authorization_code').length === 2);
    await freshSignIn(h);
    release();
    await assert.rejects(first, /changed while/);
    await firstBrowser;
    assert.notEqual(readSaxoSession(h.Entry, 'sim')!.accessToken, 'old-a', outcome);
    assert.equal(h.session.pauseReason(), null, outcome);
  }
});

test('Handoff: the engine\'s first confirmation accepts the sign-in another process just stored', async t => {
  const h = await harness(t);
  const command = createSaxoSession({ guard: h.guard, environment: 'sim', Entry: h.Entry, accountKey: 'acct-1', send: h.transport, oauthOrigin: h.oauthOrigin, clock: h.clock, present: h.present });
  await command.signIn();
  await h.drive();
  assert.deepEqual(await h.session.confirm(), { ok: true });
});

test('Storage: a pause the key store cannot record, and a confirmation that cannot be read back, still hold after a restart', async t => {
  let failing = false;
  const h = await harness(t, { failWrites: () => failing });
  await h.signInAndConfirm();
  failing = true;
  h.session.reportDelayedQuote();
  failing = false;
  const restarted = () => createSaxoSession({ guard: h.guard, environment: 'sim', Entry: h.Entry, accountKey: 'acct-1', send: h.transport, oauthOrigin: h.oauthOrigin, clock: h.clock });
  assert.equal(restarted().status(), 'paused');
  await assert.rejects(restarted().vault.write(), NotSentError);
});

test('Storage: an unreadable key store stops trading with a refusal before sending, and the timer does not crash', async t => {
  const h = await harness(t);
  await h.signInAndConfirm();
  const credentials = await h.session.vault.read();
  const read = h.Entry.prototype.getPassword;
  h.Entry.prototype.getPassword = () => { throw new Error('keyring locked'); };
  t.after(() => { h.Entry.prototype.getPassword = read; });
  await assert.rejects(h.session.guardSend(h.transport)({ method: 'GET', path: '/port/v1/balances/me', credentials }), NotSentError);
  await h.session.maintain();
  assert.equal(h.session.pauseReason(), 'persist-failed');
  assert.equal(h.alerts.length, 1);
});

test('Recovery: a round with one failed journal lookup is refused although every answer was HTTP 200', async t => {
  const flags = { broken: false };
  const h = await harness(t, { saxo: { onRequest: req => (flags.broken && req.path === '/port/v1/balances/me' ? { status: 200, body: {} } : null) } });
  await h.signInAndConfirm();
  const dir = mkdtempSync(join(tmpdir(), 'saxo-journal-'));
  const journal = openJournal(join(dir, 'orders.db'));
  t.after(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });
  await journal.submitEdit({ editStops: async () => { throw new BrokerUnconfirmedError('lost', 'Saxo'); } }, 80_001, { stopLossRate: 39 }).catch(() => undefined);
  assert.equal(journal.unresolved().length, 1);
  h.hooks.reconcile = undefined;
  const session = createSaxoSession({ guard: h.guard, environment: 'sim', Entry: h.Entry, accountKey: 'acct-1', send: h.transport, oauthOrigin: h.oauthOrigin, clock: h.clock, present: h.present,
    reconcile: async () => { let ok = true; await journal.reconcile(broker, undefined, () => { ok = false; }); return ok; } });
  const broker = createSaxoBroker({ send: session.guardSend(h.transport), vault: session.vault, environment: 'sim', accountKey: 'acct-1' });
  await session.signIn();
  await h.drive();
  flags.broken = true;
  assert.deepEqual(await session.confirm(), { ok: false, reason: 'order journal reconciliation failed' });
  flags.broken = false;
  assert.deepEqual(await session.confirm(), { ok: true });
});

test('Recovery: only the confirmation\'s own reads pass the old stop, and overlapping confirmations share one round', async t => {
  const h = await harness(t);
  await h.signInAndConfirm();
  await h.session.guardSend(h.transport)({ method: 'GET', path: '/port/v1/balances/me', credentials: await h.session.vault.read() });
  h.clock.advance(3_000_000);
  await h.session.vault.read().catch(() => undefined);
  await freshSignIn(h);
  let release!: () => void;
  let rounds = 0;
  h.hooks.reconcile = () => { rounds++; return new Promise<void>(resolve => { release = resolve; }); };
  const first = h.session.confirm();
  await until(() => release !== undefined);
  const second = h.session.confirm();
  await assert.rejects(h.session.vault.read(), /paused/, 'an unrelated caller stays stopped');
  release();
  assert.deepEqual([await first, await second], [{ ok: true }, { ok: true }]);
  assert.equal(rounds, 1);
});

test('Deadlines: a confirmation that outlives the refresh token publishes nothing, and a read with another token is not sent', async t => {
  const h = await harness(t, { expiresIn: 1200, refreshExpiresIn: 600 });
  await freshSignIn(h);
  h.hooks.reconcile = async () => { h.clock.advance(601_000); };
  assert.equal((await h.session.confirm()).ok, false);
  assert.equal(h.session.pauseReason(), 'refresh-expired');

  const g = await harness(t);
  await g.signInAndConfirm();
  await assert.rejects(g.session.guardSend(g.transport)({ method: 'GET', path: '/port/v1/balances/me', credentials: { accessToken: 'someone-else' } }), /replaced/);
});

const gated = () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  return { gate, release };
};
const TOKENS = { access_token: 'next-access', refresh_token: 'next-refresh', expires_in: 1200, refresh_token_expires_in: 2400 };

test('Rotation: a confirmation running while a refresh starts never publishes the rotating record or resends the grant', async t => {
  const h = await harness(t);
  await freshSignIn(h);
  const reconciling = gated();
  let started = false;
  h.hooks.reconcile = () => { started = true; return reconciling.gate; };
  const confirming = h.session.confirm();
  await until(() => started);
  const token = gated();
  h.oauth.replyNext({ status: 201, body: TOKENS, gate: token.gate });
  h.clock.advance(1200 * 1000 * REFRESH_FRACTION);
  const reading = h.session.vault.read();
  await until(() => h.refreshRequests().length === 1);
  reconciling.release();
  assert.deepEqual(await confirming, { ok: false, reason: 'a refresh was under way; confirm again' });
  token.release();
  await reading;
  assert.equal(readSaxoSession(h.Entry, 'sim')!.accessToken, 'next-access', 'the successor was kept');
  await h.session.vault.read();
  assert.equal(h.refreshRequests().length, 1);
});

test('Shared stop: a pause only the marker could keep stops a running peer and denies the pending sign-in', async t => {
  let failing = false;
  const h = await harness(t, { failWrites: () => failing });
  await h.signInAndConfirm();
  const peer = createSaxoSession({ guard: h.guard, environment: 'sim', Entry: h.Entry, accountKey: 'acct-1', send: h.transport, oauthOrigin: h.oauthOrigin, clock: h.clock });
  assert.equal(peer.status(), 'active');
  failing = true;
  h.session.reportDelayedQuote();
  failing = false;
  await assert.rejects(peer.vault.write(), NotSentError);
  assert.equal(peer.status(), 'paused');

  await freshSignIn(h);
  failing = true;
  h.session.reportDelayedQuote();
  failing = false;
  const restarted = createSaxoSession({ guard: h.guard, environment: 'sim', Entry: h.Entry, accountKey: 'acct-1', send: h.transport, oauthOrigin: h.oauthOrigin, clock: h.clock, reconcile: async () => true });
  assert.deepEqual(await restarted.confirm(), { ok: false, reason: 'a fresh browser sign-in is required first' });
});

test('Storage: a confirmation whose write landed but could not be read back stays off, also after a restart, until a new sign-in', async t => {
  const h = await harness(t);
  await freshSignIn(h);
  const proto = h.Entry.prototype;
  const { setPassword, getPassword } = proto;
  let broken = false;
  let landed = false;
  proto.setPassword = function (value: string) { setPassword.call(this, value); broken = JSON.parse(value).confirmedAt !== null; landed ||= broken; };
  proto.getPassword = function () { if (broken) { broken = false; return null; } return getPassword.call(this); };
  t.after(() => Object.assign(proto, { setPassword, getPassword }));
  assert.deepEqual(await h.session.confirm(), { ok: false, reason: 'the confirmed session could not be stored' });
  Object.assign(proto, { setPassword, getPassword });
  assert.equal(landed, true, 'the confirmed record was written before its read-back failed');
  assert.equal(readSaxoSession(h.Entry, 'sim')!.confirmedAt, null, 'and was then replaced by the stored pause');
  assert.equal(h.session.status(), 'paused');
  assert.deepEqual(h.alerts.map(alert => alert.reason), ['persist-failed']);
  const restarted = createSaxoSession({ guard: h.guard, environment: 'sim', Entry: h.Entry, accountKey: 'acct-1', send: h.transport, oauthOrigin: h.oauthOrigin, clock: h.clock });
  assert.equal(restarted.status(), 'paused');
  await assert.rejects(restarted.vault.write(), NotSentError);
  await freshSignIn(h);
  assert.deepEqual(await h.session.confirm(), { ok: true });
});

test('Storage: a confirmation whose stop cannot be lifted reports failure and stays off', async t => {
  const h = await harness(t);
  await freshSignIn(h);
  h.guard.clearPaused = () => { throw new Error('read-only folder'); };
  assert.equal((await h.session.confirm()).ok, false);
  assert.equal(h.session.status(), 'paused');
});

test('Replaced sign-in: a failed refresh that another process\'s new sign-in overtook leaves that sign-in usable', async t => {
  const h = await harness(t);
  await h.signInAndConfirm();
  const token = gated();
  h.oauth.replyNext({ status: 400, body: { error: 'invalid_grant' }, gate: token.gate });
  h.clock.advance(1200 * 1000 * REFRESH_FRACTION);
  const reading = h.session.vault.read();
  reading.catch(() => undefined);
  await until(() => h.refreshRequests().length === 1);
  const command = createSaxoSession({ guard: h.guard, environment: 'sim', Entry: h.Entry, accountKey: 'acct-1', send: h.transport, oauthOrigin: h.oauthOrigin, clock: h.clock, present: h.present });
  await command.signIn();
  await h.drive();
  token.release();
  await assert.rejects(reading);
  assert.equal(readSaxoSession(h.Entry, 'sim')!.signInPending, true);
  assert.deepEqual(await h.session.confirm(), { ok: true });
});

test('Account reads: a 401 during verification pauses from its headers, and a session reset on a fresh sign-in requires another one', async t => {
  const flags = { deny: false };
  const h = await harness(t, { saxo: { onRequest: req => (flags.deny && req.path === '/port/v1/clients/me'
    ? { status: 401, body: { ErrorInfo: { ErrorCode: 'SessionReset' } } } : null) } });
  await freshSignIn(h);
  h.session.reportDelayedQuote();
  flags.deny = true;
  await freshSignIn(h);
  assert.equal((await h.session.confirm()).ok, false);
  assert.equal(h.session.pauseReason(), 'session-reset');
  flags.deny = false;
  assert.deepEqual(await h.session.confirm(), { ok: false, reason: 'a fresh browser sign-in is required first' });
  assert.equal(h.saxo.state.requests.filter(r => r.path === '/port/v1/accounts/me').length, 0, 'no second read follows the denial');

  const g = await harness(t, { saxo: { onRequest: req => (flags.deny && req.path === '/port/v1/clients/me' ? { status: 401, body: { ErrorInfo: { ErrorCode: 'SessionReset' } } } : null) } });
  await g.signInAndConfirm();
  await g.session.guardSend(g.transport)({ method: 'GET', path: '/port/v1/balances/me', credentials: await g.session.vault.read() });
  g.clock.advance(3_000_000);
  await g.session.vault.read().catch(() => undefined);
  await freshSignIn(g);
  flags.deny = true;
  await g.session.confirm();
  flags.deny = false;
  assert.deepEqual(await g.session.confirm(), { ok: false, reason: 'a fresh browser sign-in is required first' });

  // A 403 names the reset only in its body: after an old 401 it still voids the sign-in that met it.
  const answer = { status: 0 };
  const k = await harness(t, { saxo: { onRequest: req => (answer.status && req.path === '/port/v1/clients/me' ? { status: answer.status, body: { ErrorInfo: { ErrorCode: answer.status === 401 ? 'Unauthorized' : 'SessionReset' } } } : null) } });
  await k.signInAndConfirm();
  answer.status = 401;
  await assert.rejects(k.session.guardSend(k.transport)({ method: 'GET', path: '/port/v1/clients/me', credentials: await k.session.vault.read() }));
  assert.equal(k.session.pauseReason(), 'unauthorized');
  await freshSignIn(k);
  answer.status = 403;
  assert.equal((await k.session.confirm()).ok, false);
  answer.status = 0;
  assert.equal(k.session.pauseReason(), 'session-reset');
  assert.deepEqual(await k.session.confirm(), { ok: false, reason: 'a fresh browser sign-in is required first' });
});

test('Recovery: a round overtaken by a new sign-in can neither read nor write the journal, and cannot read another account', async t => {
  const h = await harness(t);
  await freshSignIn(h);
  const round = gated();
  const seen: string[] = [];
  const session = createSaxoSession({ guard: h.guard, environment: 'sim', Entry: h.Entry, accountKey: 'acct-1', send: h.transport, oauthOrigin: h.oauthOrigin, clock: h.clock, present: h.present,
    reconcile: async stillCurrent => {
      const read = async (accountKey: string) => session.guardSend(h.transport)({ method: 'GET', path: '/port/v1/balances/me', query: { AccountKey: accountKey }, credentials: await session.vault.read() });
      await assert.rejects(read('another-account'), /does not belong/);
      seen.push('other account refused');
      await round.gate;
      await assert.rejects(read('acct-1'), /does not belong/);
      assert.throws(stillCurrent);
      seen.push('overtaken refused');
      return true;
    } });
  await session.signIn();
  await h.drive();
  const confirming = session.confirm();
  await until(() => seen.length === 1);
  await freshSignIn(h);
  round.release();
  assert.equal((await confirming).ok, false);
  assert.deepEqual(seen, ['other account refused', 'overtaken refused']);
});

test('Identity: keys containing the separator do not let one account\'s confirmation authorise another', async t => {
  const h = await harness(t, { accountKey: 'a|Normal', accountSubType: 'Normal', session: { clientKey: undefined } });
  assert.deepEqual(await h.signInAndConfirm(), { ok: true });
  const other = createSaxoSession({ guard: h.guard, environment: 'sim', Entry: h.Entry, accountKey: 'a', accountSubType: 'Normal|Normal', send: h.transport, oauthOrigin: h.oauthOrigin, clock: h.clock });
  assert.equal(other.status(), 'unconfirmed');
  // The same values in other fields, under the same AccountKey, are another identity too.
  const shifted = createSaxoSession({ guard: h.guard, environment: 'sim', Entry: h.Entry, accountKey: 'a|Normal', clientKey: 'Normal', send: h.transport, oauthOrigin: h.oauthOrigin, clock: h.clock });
  assert.equal(shifted.status(), 'unconfirmed');
});

test('Startup: an unreadable key store refuses the start with the alert', async t => {
  const h = await harness(t);
  const read = h.Entry.prototype.getPassword;
  h.Entry.prototype.getPassword = () => { throw new Error('keyring locked'); };
  t.after(() => { h.Entry.prototype.getPassword = read; });
  assert.throws(() => createSaxoSession({ guard: h.guard, environment: 'sim', Entry: h.Entry, accountKey: 'acct-1', send: h.transport, notifier: h.notifier }), /keyring locked/);
  assert.equal(h.alerts.length, 1);
});

test('Keys: a damaged session entry on either side cannot hide a shared token, and unparseable text refuses', async t => {
  const h = await harness(t);
  await h.signInAndConfirm();
  const token = readSaxoSession(h.Entry, 'sim')!.accessToken;
  storeSaxoAppKey(h.Entry, 'live', 'live-app-key');
  h.store.set('agent-trader/saxo-live-session', JSON.stringify({ accessToken: token }));
  assert.throws(() => checkSaxoLiveSeparate(h.Entry), /equals a SIM one/);
  h.store.set('agent-trader/saxo-live-session', '{not json');
  assert.throws(() => checkSaxoLiveSeparate(h.Entry), /cannot be read/);
});

// Saxo refuses another request with 401 while these wait their turn: that pause stops all traffic.
const revoking = () => {
  const flags = { busy: false, revoked: false };
  const onRequest = (req: { path: string }) => {
    if (flags.revoked && req.path === '/ref/v1/exchanges') return { status: 401, body: {} };
    return flags.busy && req.path === '/port/v1/balances/me' ? { status: 429, body: {}, headers: { 'retry-after': '5' } } : null;
  };
  return { flags, saxo: { onRequest } };
};

test('Queue: a GET retry waiting out a 429 when the session is refused never leaves', async t => {
  const { flags, saxo } = revoking();
  const h = await harness(t, { saxo });
  await h.signInAndConfirm();
  const send = h.session.guardSend(h.transport);
  const credentials = await h.session.vault.read();
  const sent = () => h.saxo.state.requests.filter(r => r.path === '/port/v1/balances/me').length;
  flags.busy = true;
  const retried = send({ method: 'GET', path: '/port/v1/balances/me', query: { AccountKey: 'acct-1' }, credentials });
  retried.catch(() => undefined);
  await until(() => h.clock.sleeping > 0);
  assert.equal(sent(), 1);
  flags.busy = false;
  flags.revoked = true;
  await assert.rejects(send({ method: 'GET', path: '/ref/v1/exchanges', credentials }));
  h.clock.advance(6_000);
  await assert.rejects(retried, NotSentError);
  assert.equal(sent(), 1);
});

test('Queue: a protective DELETE waiting for the order window when the session is refused never leaves', async t => {
  const { flags, saxo } = revoking();
  const h = await harness(t, { saxo });
  await h.signInAndConfirm();
  const send = h.session.guardSend(h.transport);
  const credentials = await h.session.vault.read();
  const sent = () => h.saxo.state.requests.filter(r => r.method === 'DELETE').length;
  await h.broker.open(ORDER, uuid());
  let called = 0;
  const removal = send({ method: 'DELETE', path: '/trade/v2/orders/1', query: { AccountKey: 'acct-1' }, credentials, beforeWrite: () => { called++; } });
  removal.catch(() => undefined);
  await until(() => h.clock.sleeping > 0);
  flags.revoked = true;
  await assert.rejects(send({ method: 'GET', path: '/ref/v1/exchanges', credentials }));
  h.clock.advance(2_000);
  await assert.rejects(removal, NotSentError);
  assert.equal(sent(), 0);
  assert.equal(called, 0);
});

test('Shared stop: a stop added while a confirmation is publishing survives it, and the confirmation fails', async t => {
  const h = await harness(t);
  await freshSignIn(h);
  const proto = h.Entry.prototype;
  const { setPassword } = proto;
  const peer = createSaxoSession({ guard: h.guard, environment: 'sim', Entry: h.Entry, accountKey: 'acct-1', send: h.transport, oauthOrigin: h.oauthOrigin, clock: h.clock });
  const seen: string[] = [];
  // While the confirmed record is being stored, a running peer still sees trading off, and one that could
  // not take the lock writes its marker.
  proto.setPassword = function (value: string) {
    setPassword.call(this, value);
    if (JSON.parse(value).confirmedAt === null) return;
    seen.push(peer.status());
    h.guard.markPaused({ reason: 'persist-failed', signIn: 'other-sign-in' });
  };
  t.after(() => Object.assign(proto, { setPassword }));
  assert.equal((await h.session.confirm()).ok, false);
  Object.assign(proto, { setPassword });
  assert.deepEqual(seen, ['paused']);
  assert.equal(h.session.status(), 'paused');
  await assert.rejects(h.session.vault.write(), NotSentError);
});

test('Shared stop: an unreadable marker denies the pending sign-in until a later browser sign-in', async t => {
  const h = await harness(t);
  await freshSignIn(h);
  h.guard.markPaused({ reason: 'persist-failed', signIn: '' });
  assert.deepEqual(await h.session.confirm(), { ok: false, reason: 'a fresh browser sign-in is required first' });
  await freshSignIn(h);
  assert.deepEqual(await h.session.confirm(), { ok: true });
  assert.equal(h.session.status(), 'active');
});

test('Shared stop: the stronger of a stored pause and a marker is in force, and a finished publication lifts itself', async t => {
  const h = await harness(t);
  await h.signInAndConfirm();
  const publishing = h.guard.markPaused({ reason: 'persist-failed', signIn: 'other', publishing: true });
  assert.equal(h.session.status(), 'paused');
  h.guard.clearPaused([publishing]);
  assert.equal(h.session.status(), 'active');
  h.session.reportDelayedQuote();
  h.guard.markPaused({ reason: 'akamai', signIn: 'other' });
  assert.equal(h.session.pauseReason(), 'akamai');
  await assert.rejects(h.session.vault.read(), /akamai/);
});

test('Replaced entry: a new sign-in written at the same revision is adopted, not overwritten', async t => {
  const h = await harness(t);
  await h.signInAndConfirm();
  const old = readSaxoSession(h.Entry, 'sim')!;
  const replacement = { ...old, codeVerifier: 'v'.repeat(43), accessToken: 'other-access', refreshToken: 'other-refresh', confirmedAt: null, confirmedIdentity: null };
  writeSaxoSession(h.Entry, 'sim', replacement);
  assert.equal(h.session.status(), 'unconfirmed');
  h.session.reportDelayedQuote();
  assert.equal(readSaxoSession(h.Entry, 'sim')!.refreshToken, 'other-refresh');
});

for (const [label, arrive] of [
  ['the refresh token expires', (h: Awaited<ReturnType<typeof harness>>) => h.clock.advance(3_000_000)],
  ['a marker-only stop arrives', (h: Awaited<ReturnType<typeof harness>>) => { h.guard.markPaused({ reason: 'unauthorized', signIn: 'other' }); }],
] as const) test(`Refresh authority: when ${label} during the key store write, the grant is not sent`, async t => {
  const h = await harness(t);
  await h.signInAndConfirm();
  h.clock.advance(1200 * 1000 * REFRESH_FRACTION);
  const proto = h.Entry.prototype;
  const { setPassword } = proto;
  proto.setPassword = function (value: string) { setPassword.call(this, value); if (JSON.parse(value).rotating) arrive(h); };
  t.after(() => Object.assign(proto, { setPassword }));
  await assert.rejects(h.session.vault.read());
  assert.equal(h.refreshRequests().length, 0);
});

test('Refresh authority: a marker-only stop arriving while the grant is in flight drops the successor', async t => {
  const h = await harness(t);
  await h.signInAndConfirm();
  const first = readSaxoSession(h.Entry, 'sim')!;
  const { gate, release } = gated();
  h.oauth.replyNext({ status: 201, body: TOKENS, gate });
  h.clock.advance(1200 * 1000 * REFRESH_FRACTION);
  const waiter = h.session.vault.read();
  waiter.catch(() => undefined);
  await until(() => h.refreshRequests().length === 1);
  h.guard.markPaused({ reason: 'unauthorized', signIn: 'other' });
  release();
  await assert.rejects(waiter);
  assert.equal(readSaxoSession(h.Entry, 'sim')!.accessToken, first.accessToken);
});

test('Account reads: a refresh token expiring before the accounts answer pauses, alerts and starts no journal round', async t => {
  let rounds = 0;
  let expire = () => {};
  const h = await harness(t, { reconcile: async () => { rounds++; return true; }, saxo: { onRequest: req => { if (req.path === '/port/v1/accounts/me') expire(); return null; } } });
  await freshSignIn(h);
  expire = () => h.clock.advance(3_000_000);
  assert.equal((await h.session.verifyAccount()).ok, false);
  assert.equal(h.session.pauseReason(), 'refresh-expired');
  assert.equal(h.alerts.length, 1);
  expire = () => {};
  await freshSignIn(h);
  expire = () => h.clock.advance(3_000_000);
  assert.equal((await h.session.confirm()).ok, false);
  assert.equal(h.session.pauseReason(), 'refresh-expired');
  assert.equal(rounds, 0);
});

test('Account reads: an Akamai block answering an overtaken sign-in still stops the replacement', async t => {
  let replace = () => {};
  const h = await harness(t, { saxo: { onRequest: req => {
    if (req.path !== '/port/v1/clients/me') return null;
    replace();
    return { status: 403, body: 'Access Denied', headers: { 'content-type': 'text/html', 'x-akamai-request-id': '1' } };
  } } });
  await freshSignIn(h);
  replace = () => {
    const old = readSaxoSession(h.Entry, 'sim')!;
    writeSaxoSession(h.Entry, 'sim', { ...old, revision: old.revision + 1, codeVerifier: 'v'.repeat(43), accessToken: 'other-access', refreshToken: 'other-refresh' });
  };
  assert.equal((await h.session.verifyAccount()).ok, false);
  assert.equal(h.session.pauseReason(), 'akamai');
});

test('Account reads: a blank ClientKey confirms nothing', async t => {
  const h = await harness(t, { session: { clientKey: undefined }, saxo: { onRequest: req => (req.path === '/port/v1/clients/me' ? { status: 200, body: { ClientKey: ' ' } }
    : req.path === '/port/v1/accounts/me' ? { status: 200, body: { Data: [{ AccountKey: 'acct-1', AccountSubType: 'Normal', Active: true }] } } : null) } });
  await freshSignIn(h);
  assert.equal((await h.session.confirm()).ok, false);
  assert.equal(h.session.status(), 'paused');
});

for (const event of ['a stop', 'a replacement sign-in'] as const) test(`Recovery: ${event} arriving during the journal round refuses the journal write it was about to make`, async t => {
  const defer = cleanupStack(t);
  const dir = mkdtempSync(join(tmpdir(), 'saxo-journal-'));
  defer(() => rmSync(dir, { recursive: true, force: true }));
  const journal = openJournal(join(dir, 'orders.db'));
  defer(() => journal.close());
  let arrive = () => {};
  const h: Awaited<ReturnType<typeof harness>> = await harness({ after: defer }, { reconcile: async stillCurrent => {
    let failed = false;
    await journal.reconcile({ portfolio: async () => { const answer = await h.broker.portfolio(); arrive(); return answer; }, lookupOpen: h.broker.lookupOpen, lookupClose: h.broker.lookupClose, closedPositions: h.broker.closedPositions }, stillCurrent, () => { failed = true; });
    return !failed;
  } });
  await freshSignIn(h);
  await journal.submitEdit({ editStops: async () => { throw new BrokerUnconfirmedError('lost', 'Saxo'); } }, 80_001, { stopLossRate: 39 }).catch(() => undefined);
  const before = journal.unresolved().map(entry => entry.state);
  assert.equal(before.length, 1);
  arrive = () => {
    if (event === 'a stop') { h.guard.markPaused({ reason: 'unauthorized', signIn: 'other' }); return; }
    const old = readSaxoSession(h.Entry, 'sim')!;
    writeSaxoSession(h.Entry, 'sim', { ...old, revision: old.revision + 1, codeVerifier: 'v'.repeat(43), accessToken: 'other-access', refreshToken: 'other-refresh' });
  };
  assert.equal((await h.session.confirm()).ok, false);
  assert.deepEqual(journal.unresolved().map(entry => entry.state), before, 'nothing was written after it');
});

test('Keys: a LIVE start is refused when whitespace or an unexpected shape would hide a shared SIM token', async t => {
  const h = await harness(t);
  await h.signInAndConfirm();
  const sim = readSaxoSession(h.Entry, 'sim')!;
  const entry = new h.Entry('agent-trader', SAXO_ENTRIES.sim.session);
  new h.Entry('agent-trader', SAXO_ENTRIES.live.appKey).setPassword(sim.refreshToken);
  entry.setPassword(`${JSON.stringify(sim)}\n`);
  assert.throws(() => checkSaxoLiveSeparate(h.Entry), /equals a SIM one/);
  for (const text of ['', '[]', '7', JSON.stringify({ refreshToken: [sim.refreshToken] })]) {
    entry.setPassword(text);
    assert.throws(() => checkSaxoLiveSeparate(h.Entry), /cannot be read/, text);
  }
});

// Writes a record the way another process would, between this session's read and its turn at the lock.
function beforeNextLock(h: Awaited<ReturnType<typeof harness>>, write: () => void) {
  const { exclusive } = h.guard;
  h.guard.exclusive = fn => { h.guard.exclusive = exclusive; write(); return exclusive(fn); };
}

test('Writers: a record stored while the lock is awaited is neither overwritten nor paused for the old one', async t => {
  for (const act of ['refresh', 'pause'] as const) {
    const h = await harness(t);
    await h.signInAndConfirm();
    const old = readSaxoSession(h.Entry, 'sim')!;
    const other = { ...old, revision: old.revision + 1, codeVerifier: 'v'.repeat(43), accessToken: 'other-access', refreshToken: 'other-refresh' };
    if (act === 'refresh') h.clock.advance(1200 * 1000 * REFRESH_FRACTION);
    beforeNextLock(h, () => writeSaxoSession(h.Entry, 'sim', other));
    if (act === 'refresh') await h.session.vault.read().catch(() => undefined);
    else h.session.reportDelayedQuote();
    assert.equal(h.refreshRequests().length, 0, act);
    assert.deepEqual(readSaxoSession(h.Entry, 'sim'), other, act);
  }
});

test('Akamai: a block answering an overtaken refresh or code exchange still pauses the replacement', async t => {
  for (const request of ['refresh', 'exchange'] as const) {
    const h = await harness(t);
    await h.signInAndConfirm();
    const token = gated();
    h.oauth.replyNext({ status: 403, body: {}, gate: token.gate });
    if (request === 'refresh') h.clock.advance(1200 * 1000 * REFRESH_FRACTION);
    const first = request === 'refresh' ? h.session.vault.read() : h.session.signIn();
    first.catch(() => undefined);
    const browser = h.drive();
    await until(() => request === 'refresh' ? h.refreshRequests().length === 1
      : h.oauth.requests.filter(r => r.form.grant_type === 'authorization_code').length === 2);
    const command = createSaxoSession({ guard: h.guard, environment: 'sim', Entry: h.Entry, accountKey: 'acct-1', send: h.transport, oauthOrigin: h.oauthOrigin, clock: h.clock, present: h.present });
    await command.signIn();
    await h.drive();
    token.release();
    await assert.rejects(first);
    await browser;
    assert.equal(h.session.pauseReason(), 'akamai', request);
    assert.equal(h.alerts.at(-1)?.reason, 'akamai', request);
  }
});

test('Stale sign-in: an exchange answering after a later attempt has begun publishes nothing, and the later one completes', async t => {
  const h = await harness(t);
  const [early, late] = [gated(), gated()];
  const exchanges = () => h.oauth.requests.filter(r => r.form.grant_type === 'authorization_code').length;
  h.oauth.replyNext({ status: 201, body: TOKENS, gate: early.gate });
  const first = h.session.signIn();
  first.catch(() => undefined);
  const firstBrowser = h.drive();
  await until(() => exchanges() === 1);
  h.oauth.replyNext({ status: 201, body: { ...TOKENS, access_token: 'later-access' }, gate: late.gate });
  const second = h.session.signIn();
  second.catch(() => undefined);
  await until(() => exchanges() === 2);
  early.release();
  await assert.rejects(first, /changed while/);
  late.release();
  await second;
  await firstBrowser;
  assert.equal(readSaxoSession(h.Entry, 'sim')!.accessToken, 'later-access');
});

test('Account reads: a stop arriving between the two reads keeps the second from being sent', async t => {
  let stop = () => {};
  const h = await harness(t, { saxo: { onRequest: req => { if (req.path === '/port/v1/clients/me') stop(); return null; } } });
  await freshSignIn(h);
  stop = () => { h.guard.markPaused({ reason: 'akamai', signIn: 'other' }); };
  assert.equal((await h.session.verifyAccount()).ok, false);
  assert.equal(h.saxo.state.requests.filter(r => r.path === '/port/v1/accounts/me').length, 0);
  // The block is against this computer: confirming again never lifts it, only a later browser sign-in.
  stop = () => {};
  assert.deepEqual(await h.session.confirm(), { ok: false, reason: 'a fresh browser sign-in is required first' });
  assert.equal(h.session.pauseReason(), 'akamai');
  await freshSignIn(h);
  assert.deepEqual(await h.session.confirm(), { ok: true });
});

for (const denial of ['unauthorized', 'akamai'] as const) test(`Rotation: ${denial} answering a read while a peer refreshes is stored, and the peer's successor is dropped`, async t => {
  const token = gated();
  let answer = () => {};
  let denying = false;
  const h = await harness(t, { saxo: { onRequest: req => {
    if (!denying || req.path !== '/port/v1/balances/me') return null;
    answer();
    return denial === 'unauthorized' ? { status: 401, body: {} } : { status: 403, body: 'Access Denied', headers: { 'content-type': 'text/html', server: 'AkamaiGHost' } };
  } } });
  await h.signInAndConfirm();
  const peer = createSaxoSession({ guard: h.guard, environment: 'sim', Entry: h.Entry, accountKey: 'acct-1', send: h.transport, oauthOrigin: h.oauthOrigin, clock: h.clock });
  const credentials = await h.session.vault.read();
  h.oauth.replyNext({ status: 201, body: TOKENS, gate: token.gate });
  let refreshing: Promise<void> | undefined;
  answer = () => { h.clock.advance(1200 * 1000 * REFRESH_FRACTION); refreshing = peer.maintain(); };
  denying = true;
  await assert.rejects(h.session.guardSend(h.transport)({ method: 'GET', path: '/port/v1/balances/me', credentials }));
  token.release();
  await refreshing;
  assert.equal(readSaxoSession(h.Entry, 'sim')!.pause?.reason, denial);
  assert.equal(readSaxoSession(h.Entry, 'sim')!.accessToken, credentials.accessToken, 'the successor was not published');
  assert.deepEqual(h.alerts.map(alert => alert.reason), [denial]);
  assert.equal(peer.status(), 'paused');
});

test('Writers: a pause retried over a newer record of the same sign-in keeps the stronger stop, and the writer holds it', async t => {
  for (const [theirs, ours] of [['delayed-quotes', 'unauthorized'], ['akamai', 'delayed-quotes']] as const) {
    let denying = false;
    const h = await harness(t, { saxo: { onRequest: req => (denying && req.path === '/port/v1/balances/me' ? { status: 401, body: {} } : null) } });
    await h.signInAndConfirm();
    const credentials = await h.session.vault.read();
    const old = readSaxoSession(h.Entry, 'sim')!;
    beforeNextLock(h, () => writeSaxoSession(h.Entry, 'sim', { ...old, revision: old.revision + 1, pause: { reason: theirs, at: h.clock.now() } }));
    if (ours === 'unauthorized') {
      denying = true;
      await assert.rejects(h.session.guardSend(h.transport)({ method: 'GET', path: '/port/v1/balances/me', credentials }));
    } else h.session.reportDelayedQuote();
    const kept = theirs === 'akamai' ? theirs : ours;
    assert.equal(readSaxoSession(h.Entry, 'sim')!.pause?.reason, kept);
    assert.equal(h.session.pauseReason(), kept);
    await assert.rejects(h.session.vault.read(), new RegExp(kept));
  }
});

test('Refresh authority: a mild stop arriving while the successor is stored lets reads continue and refuses the waiting write', async t => {
  const h = await harness(t);
  await h.signInAndConfirm();
  h.clock.advance(1200 * 1000 * REFRESH_FRACTION);
  const proto = h.Entry.prototype;
  const { setPassword } = proto;
  proto.setPassword = function (value: string) {
    setPassword.call(this, value);
    if (!JSON.parse(value).rotating && h.refreshRequests().length === 1) h.guard.markPaused({ reason: 'delayed-quotes', signIn: 'other' });
  };
  t.after(() => Object.assign(proto, { setPassword }));
  await assert.rejects(h.session.vault.write(), NotSentError);
  assert.equal(h.refreshRequests().length, 1);
  assert.ok(await h.session.vault.read());
});

test('Dispatch: a rotation adopted during any key store read never lets the replaced bearer leave after it', async t => {
  // Each round, the peer's rotated record appears from one later read of the session entry onwards.
  for (let from = 1; from <= 8; from++) {
    const h = await harness(t);
    await h.signInAndConfirm();
    const credentials = await h.session.vault.read();
    const old = readSaxoSession(h.Entry, 'sim')!;
    const rotated = JSON.stringify({ ...old, revision: old.revision + 1, accessToken: 'rotated-access', refreshToken: 'rotated-refresh' });
    const proto = h.Entry.prototype;
    const { getPassword } = proto;
    let reads = 0;
    let seen = false;
    let seenAtDispatch = false;
    proto.getPassword = function () {
      if (!this.key.endsWith('saxo-sim-session') || ++reads < from) return getPassword.call(this);
      seen = true;
      return rotated;
    };
    const sent = await h.session.guardSend(h.transport)({ method: 'POST', path: '/trade/v2/orders/precheck', body: { AccountKey: 'acct-1' }, credentials, beforeWrite: () => { seenAtDispatch = seen; } })
      .then(() => true, error => !(error instanceof NotSentError));
    Object.assign(proto, { getPassword });
    assert.equal(sent && seenAtDispatch, false, `rotation from read ${from}`);
  }
});

test('Confirm: a deadline passing or a peer stop stored while the confirmation is published reports failure and stays off', async t => {
  for (const [label, seconds, reason] of [['refresh', 3000, 'refresh-expired'], ['access', 1300, 'persist-failed']] as const) {
    const h = await harness(t);
    await freshSignIn(h);
    const proto = h.Entry.prototype;
    const { setPassword } = proto;
    proto.setPassword = function (value: string) { setPassword.call(this, value); if (JSON.parse(value).confirmedAt !== null) h.clock.advance(seconds * 1000); };
    assert.equal((await h.session.confirm()).ok, false, label);
    Object.assign(proto, { setPassword });
    assert.equal(h.session.pauseReason(), reason, label);
    assert.deepEqual(h.alerts.map(alert => alert.reason), [reason], label);
    assert.equal(h.clears(), 0, label);
  }

  for (const [label, seconds, reason] of [['refresh', 3000, 'refresh-expired'], ['access', 1300, 'persist-failed']] as const) {
    const g = await harness(t);
    await freshSignIn(g);
    const { clearPaused } = g.guard;
    g.guard.clearPaused = ids => { clearPaused(ids); g.clock.advance(seconds * 1000); };
    assert.equal((await g.session.confirm()).ok, false, `${label} during marker removal`);
    g.guard.clearPaused = clearPaused;
    assert.equal(g.session.pauseReason(), reason, label);
    assert.equal(readSaxoSession(g.Entry, 'sim')!.confirmedAt, null, `the published confirmation is revoked, ${label}`);
    assert.deepEqual(g.alerts.map(alert => alert.reason), [reason], label);
    assert.equal(g.clears(), 0, label);
  }

  const r = await harness(t);
  await freshSignIn(r);
  const locked = r.guard.exclusive;
  r.guard.exclusive = fn => {
    const result = locked(fn);
    const stored = readSaxoSession(r.Entry, 'sim')!;
    if (stored.confirmedAt !== null) writeSaxoSession(r.Entry, 'sim', { ...stored, revision: stored.revision + 1, codeVerifier: 'v'.repeat(43), confirmedAt: null, confirmedIdentity: null, signInPending: true });
    return result;
  };
  assert.equal((await r.session.confirm()).ok, false, 'a replacement met on the last reading is not this confirmation');
  assert.equal(r.session.pauseReason(), null);
  assert.equal(r.session.status(), 'unconfirmed');
  assert.equal(r.clears(), 0);

  const h = await harness(t);
  await freshSignIn(h);
  const { exclusive } = h.guard;
  h.guard.exclusive = fn => {
    const result = exclusive(fn);
    const stored = readSaxoSession(h.Entry, 'sim')!;
    if (stored.confirmedAt !== null) writeSaxoSession(h.Entry, 'sim', { ...stored, revision: stored.revision + 1, pause: { reason: 'delayed-quotes', at: h.clock.now() } });
    return result;
  };
  assert.equal((await h.session.confirm()).ok, false);
  assert.equal(h.session.status(), 'paused');
  assert.equal(h.clears(), 0);
});

test('Tokens: an answer whose tokens could not be read back pauses as invalid and leaves the stored record readable', async t => {
  for (const [field, value] of [['access_token', ' padded '], ['refresh_token', '   ']] as const) {
    const h = await harness(t);
    await h.signInAndConfirm();
    h.oauth.replyNext({ status: 201, body: { ...TOKENS, [field]: value } });
    h.clock.advance(1200 * 1000 * REFRESH_FRACTION);
    await assert.rejects(h.session.vault.read());
    assert.equal(h.session.pauseReason(), 'invalid-response', field);
    assert.ok(readSaxoSession(h.Entry, 'sim'), field);
  }
});

test('Keys: a session entry holding only part of its secrets refuses the LIVE start and a LIVE key', async t => {
  const h = await harness(t);
  new h.Entry('agent-trader', SAXO_ENTRIES.live.appKey).setPassword('live-app-key');
  const entry = new h.Entry('agent-trader', SAXO_ENTRIES.sim.session);
  for (const partial of [{ refresh_token: 'shared' }, { accessToken: 'only-this' }, {}]) {
    entry.setPassword(JSON.stringify(partial));
    assert.throws(() => checkSaxoLiveSeparate(h.Entry), /cannot be read/);
    assert.throws(() => storeSaxoAppKey(h.Entry, 'live', 'shared'), /cannot be read/);
  }
});

// A refused grant is raised once, so nothing raises it again if the retried write is not held.
test('Writers: a refused grant retried over a milder pause stored meanwhile stops the writer', async t => {
  const h = await harness(t);
  await h.signInAndConfirm();
  const token = gated();
  h.oauth.replyNext({ status: 400, body: { error: 'invalid_grant' }, gate: token.gate });
  h.clock.advance(1200 * 1000 * REFRESH_FRACTION);
  const reading = h.session.vault.read();
  reading.catch(() => undefined);
  await until(() => h.refreshRequests().length === 1);
  beforeNextLock(h, () => {
    const stored = readSaxoSession(h.Entry, 'sim')!;
    writeSaxoSession(h.Entry, 'sim', { ...stored, revision: stored.revision + 1, pause: { reason: 'delayed-quotes', at: h.clock.now() } });
  });
  token.release();
  await assert.rejects(reading);
  assert.equal(h.session.pauseReason(), 'invalid-grant');
  await assert.rejects(h.session.vault.read(), /invalid-grant/);
});

test('Akamai: a block stored while the browser sign-in is open is not answered by it, first or repeated, in the record or a marker', async t => {
  for (const source of ['first', 'repeated', 'marker', 'then reset'] as const) {
    let blocked = false;
    let reset = false;
    let duringBrowser: (() => Promise<void>) | null = null;
    let h!: Awaited<ReturnType<typeof harness>>;
    h = await harness(t, {
      saxo: { onRequest: req => (blocked && req.path === '/port/v1/balances/me' ? { status: 403, body: 'Access Denied', headers: { 'content-type': 'text/html', 'x-akamai-request-id': '1' } }
        : reset && req.path === '/port/v1/clients/me' ? { status: 403, body: { ErrorInfo: { ErrorCode: 'SessionReset' } } } : null) },
      session: { present: url => { const run = duringBrowser; duringBrowser = null; void Promise.resolve(run?.()).then(() => h.present(url)); } },
    });
    await h.signInAndConfirm();
    const peer = createSaxoSession({ guard: h.guard, environment: 'sim', Entry: h.Entry, accountKey: 'acct-1', send: h.transport, oauthOrigin: h.oauthOrigin, clock: h.clock, present: h.present });
    const meetBlock = async () => {
      blocked = true;
      await assert.rejects(peer.guardSend(h.transport)({ method: 'GET', path: '/port/v1/balances/me', credentials: await peer.vault.read() }));
      blocked = false;
    };
    if (source === 'repeated') await meetBlock();
    let exchanges = 0;
    const codes = () => h.oauth.requests.filter(r => r.form.grant_type === 'authorization_code').length;
    duringBrowser = async () => {
      h.clock.advance(1000);
      if (source === 'first') await meetBlock();
      else if (source === 'marker') h.guard.markPaused({ reason: 'akamai', signIn: 'another' });
      else if (source === 'then reset') {
        // A sign-in begun after the block meets a session reset, which must not rename the block.
        await meetBlock();
        await peer.signIn();
        await h.drive();
        reset = true;
        assert.equal((await peer.confirm()).ok, false);
        reset = false;
      }
      else {
        h.oauth.replyNext({ status: 403, body: {} });
        await assert.rejects(peer.signIn());
        await h.drive();
      }
      exchanges = codes();
    };
    await assert.rejects(h.session.signIn(), /blocked during this sign-in/, source);
    await h.drive();
    assert.equal(codes(), exchanges, `no code is exchanged after the block, ${source}`);
    assert.equal(h.session.pauseReason(), 'akamai', source);
    assert.equal((await h.signInAndConfirm()).ok, true, `a later sign-in answers it, ${source}`);
  }
});

test('Shared stop: an Akamai block held only by a marker stays on the session that signs in after it, until it confirms', async t => {
  const h = await harness(t);
  await h.signInAndConfirm();
  h.guard.markPaused({ reason: 'akamai', signIn: 'another' });
  await h.session.signIn();
  await h.drive();
  assert.equal(h.session.pauseReason(), 'akamai');
  await assert.rejects(h.session.vault.read(), /paused: akamai/);
  h.clock.advance(1200 * 1000 * REFRESH_FRACTION);
  await h.session.maintain();
  assert.equal(h.refreshRequests().length, 0);
  assert.equal((await h.session.confirm()).ok, true);
});

test('Refresh authority: a write gets the bearer of the reading that passed it, whenever a peer rotates', async t => {
  for (let from = 1; from <= 8; from++) {
    const h = await harness(t);
    await h.signInAndConfirm();
    const old = readSaxoSession(h.Entry, 'sim')!;
    const rotated = JSON.stringify({ ...old, revision: old.revision + 1, accessToken: 'rotated-access', refreshToken: 'rotated-refresh' });
    const proto = h.Entry.prototype;
    const { getPassword } = proto;
    let reads = 0;
    let seen = false;
    proto.getPassword = function () {
      if (!this.key.endsWith('saxo-sim-session') || ++reads < from) return getPassword.call(this);
      seen = true;
      return rotated;
    };
    const { accessToken } = await h.session.vault.write();
    Object.assign(proto, { getPassword });
    assert.equal(accessToken, seen ? 'rotated-access' : old.accessToken, `rotation from read ${from}`);
  }
});

test('Account reads: a retry waiting out a 429 never leaves once the refresh token expired or the sign-in was replaced', async t => {
  for (const [method, change] of [['verifyAccount', 'expiry'], ['verifyAccount', 'replacement'], ['confirm', 'expiry'], ['confirm', 'replacement']] as const) {
    const label = `${method}, ${change}`;
    let busy = false;
    let rounds = 0;
    const h = await harness(t, {
      reconcile: async () => { rounds++; return true; },
      saxo: { onRequest: req => (busy && req.path === '/port/v1/accounts/me' ? { status: 429, body: {}, headers: { 'retry-after': '5' } } : null) },
    });
    await freshSignIn(h);
    const reads = () => h.saxo.state.requests.filter(r => r.path === '/port/v1/accounts/me').length;
    busy = true;
    const answer = h.session[method]();
    await until(() => h.clock.sleeping > 0);
    busy = false;
    if (change === 'replacement') {
      const old = readSaxoSession(h.Entry, 'sim')!;
      writeSaxoSession(h.Entry, 'sim', { ...old, revision: old.revision + 1, codeVerifier: 'v'.repeat(43) });
    }
    h.clock.advance(change === 'expiry' ? 3_000_000 : 6_000);
    assert.equal((await answer).ok, false, label);
    assert.equal(reads(), 1, label);
    assert.equal(rounds, 0, label);
    assert.equal(h.session.pauseReason(), change === 'expiry' ? 'refresh-expired' : null, label);
    assert.deepEqual(h.alerts.map(alert => alert.reason), change === 'expiry' ? ['refresh-expired'] : [], label);
  }
});

test('Deadlines: an expiry met as another process signs in never confirms or pauses the newer sign-in', async t => {
  for (const met of ['account read', 'before publication', 'journal guard', 'during publication'] as const) {
    let expire = () => {};
    let guardThrew = false;
    const h = await harness(t, {
      saxo: { onRequest: req => { if (met === 'account read' && req.path === '/port/v1/accounts/me') expire(); return null; } },
      reconcile: async stillCurrent => {
        if (met === 'before publication' || met === 'journal guard') expire();
        if (met === 'journal guard') {
          assert.throws(stillCurrent);
          guardThrew = true;
        }
        return true;
      },
    });
    await freshSignIn(h);
    const old = readSaxoSession(h.Entry, 'sim')!;
    const { exclusive, clearPaused } = h.guard;
    let replace = false;
    h.guard.exclusive = fn => {
      if (replace) {
        replace = false;
        const stored = readSaxoSession(h.Entry, 'sim')!;
        writeSaxoSession(h.Entry, 'sim', {
          ...old, revision: stored.revision + 1, codeVerifier: 'v'.repeat(43),
          accessExpiresAt: h.clock.now() + 1_200_000, refreshExpiresAt: h.clock.now() + 2_400_000,
        });
      }
      return exclusive(fn);
    };
    expire = () => { h.clock.advance(3_000_000); replace = true; };
    if (met === 'during publication') h.guard.clearPaused = ids => { clearPaused(ids); expire(); };
    assert.equal((await h.session.confirm()).ok, false, met);
    if (met === 'journal guard') assert.equal(guardThrew, true);
    const stored = readSaxoSession(h.Entry, 'sim')!;
    assert.equal(stored.codeVerifier, 'v'.repeat(43), met);
    assert.equal(stored.confirmedAt, null, `the newer sign-in awaits its own checks, ${met}`);
    assert.equal(stored.pause, null, met);
    assert.equal(h.session.status(), 'unconfirmed', met);
  }
});

test('Akamai: a block met before any session is stored stops another browser already signing in', async t => {
  let during: (() => Promise<void>) | null = null;
  let h!: Awaited<ReturnType<typeof harness>>;
  h = await harness(t, { session: { present: url => { const run = during; during = null; void Promise.resolve(run?.()).then(() => h.present(url)); } } });
  const peer = createSaxoSession({ guard: h.guard, environment: 'sim', Entry: h.Entry, accountKey: 'acct-1', send: h.transport, oauthOrigin: h.oauthOrigin, clock: h.clock, present: h.present });
  during = async () => {
    h.oauth.replyNext({ status: 403, body: {} });
    await assert.rejects(peer.signIn());
    await h.drive();
  };
  await assert.rejects(h.session.signIn(), /blocked during this sign-in/);
  await h.drive();
  assert.equal(h.oauth.requests.filter(r => r.form.grant_type === 'authorization_code').length, 1);
  assert.equal(h.session.pauseReason(), 'akamai');
  assert.equal((await h.signInAndConfirm()).ok, true);
});

test('Akamai: a browser left open while another sign-in recovers from a block exchanges nothing over it', async t => {
  let during: (() => Promise<void>) | null = null;
  let blocked = false;
  let h!: Awaited<ReturnType<typeof harness>>;
  h = await harness(t, {
    saxo: { onRequest: req => (blocked && req.path === '/port/v1/balances/me' ? { status: 403, body: 'Access Denied', headers: { 'content-type': 'text/html', 'x-akamai-request-id': '1' } } : null) },
    session: { present: url => { const run = during; during = null; void Promise.resolve(run?.()).then(() => h.present(url)); } },
  });
  await h.signInAndConfirm();
  const peer = createSaxoSession({ guard: h.guard, environment: 'sim', Entry: h.Entry, accountKey: 'acct-1', send: h.transport, oauthOrigin: h.oauthOrigin, clock: h.clock, present: h.present, reconcile: async () => true });
  let recovered = '';
  during = async () => {
    blocked = true;
    await assert.rejects(peer.guardSend(h.transport)({ method: 'GET', path: '/port/v1/balances/me', credentials: await peer.vault.read() }));
    blocked = false;
    await peer.signIn();
    await h.drive();
    assert.equal((await peer.confirm()).ok, true);
    recovered = readSaxoSession(h.Entry, 'sim')!.codeVerifier;
  };
  await assert.rejects(h.session.signIn(), /signed in again during this sign-in/);
  await h.drive();
  // The first sign-in's and the recovering one's: the older browser's code is never sent.
  assert.equal(h.oauth.requests.filter(r => r.form.grant_type === 'authorization_code').length, 2);
  assert.equal(readSaxoSession(h.Entry, 'sim')!.codeVerifier, recovered);
  assert.equal(h.session.status(), 'active');
});

test('Akamai: a block reported at the headers and again at the end of one answer is stored once', async t => {
  let blocked = '';
  const h = await harness(t, { saxo: { onRequest: req => (req.path === blocked ? { status: 403, body: 'Access Denied', headers: { 'content-type': 'text/html', 'x-akamai-request-id': '1' } } : null) } });
  await h.signInAndConfirm();
  const credentials = await h.session.vault.read();
  let before = readSaxoSession(h.Entry, 'sim')!.revision;
  blocked = '/port/v1/balances/me';
  await assert.rejects(h.session.guardSend(h.transport)({ method: 'GET', path: blocked, credentials }));
  assert.equal(readSaxoSession(h.Entry, 'sim')!.revision, before + 1, 'a trading request');

  blocked = '';
  await freshSignIn(h);
  before = readSaxoSession(h.Entry, 'sim')!.revision;
  blocked = '/port/v1/clients/me';
  assert.equal((await h.session.verifyAccount()).ok, false);
  assert.equal(readSaxoSession(h.Entry, 'sim')!.revision, before + 1, 'an account read');
});

// VISION: one configured account's feed permission cannot travel with another account's bearer.
test('Configured Saxo polling refuses another account’s replacement session', async t => {
  const h = await harness(t, { accountKey: 'saxo-sim-acct-1', session: { requireConfirmedReads: true } });
  assert.deepEqual(await h.signInAndConfirm(), { ok: true });
  const charts = { method: 'GET' as const, path: '/chart/v3/charts', query: { Uic: '211', AssetType: 'Stock', Horizon: '5', Count: '2' } };
  const send = h.session.guardSend(h.transport);
  await send({ ...charts, credentials: await h.session.vault.read() });
  const otherKey = 'saxo-sim-acct-2';
  const otherBroker = createSaxoStandIn({ accountKey: otherKey });
  const origin = await otherBroker.start();
  t.after(() => otherBroker.close());
  const other = createSaxoSession({ environment: 'sim', Entry: h.Entry, accountKey: otherKey, clock: h.clock,
    guard: h.guard, send: createSaxoTransport({ standInOrigin: origin, clock: h.clock }),
    oauthOrigin: h.oauthOrigin, present: h.present, reconcile: async () => true,
    schedule: () => () => undefined });
  await other.signIn();
  await h.drive();
  assert.deepEqual(await other.confirm(), { ok: true });
  assert.equal(h.session.status(), 'unconfirmed');
  await assert.rejects(async () => send({ ...charts, credentials: await h.session.vault.read() }), /current verified account/);
  assert.equal(h.saxo.state.requests.filter(r => r.path === '/chart/v3/charts').length, 1);
});
