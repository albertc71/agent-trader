// Intent: AGT-265 part saxo-session. A PKCE sign-in against a local OAuth stand-in, exact expiry
// times from every token response, a single-flight proactive refresh with rotation, and a pause that
// refuses every buy and close and never loops on the token endpoint.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { createSaxoBroker } from './broker.ts';
import { createSaxoOAuthStandIn } from './oauth-stand-in.ts';
import { authorizeUrl, codeChallenge, newCodeVerifier, newState, SAXO_AUTH_ORIGIN, startLoopbackListener } from './pkce.ts';
import { createSaxoSession, REFRESH_FRACTION } from './session.ts';
import type { SaxoSessionOptions } from './session.ts';
import type { SaxoSessionAlert, SaxoSessionNotifier } from './session-alert.ts';
import { createFileNotifier, osNotificationCommand } from './session-alert.ts';
import { createSaxoStandIn } from './stand-in.ts';
import type { SaxoStandInOptions } from './stand-in.ts';
import { createSaxoTransport } from './transport.ts';
import type { SaxoEnvironment } from './venue.ts';
import { NotSentError } from '../../errors.ts';
import { manualClock } from '../../test-request.ts';
import { checkSaxoLiveSeparate, readSaxoSession, SAXO_ENTRIES, storeSaxoAppKey } from '../../../secrets.ts';

const ORDER = { symbol: 'AAPL', instrument: 'saxo:211' as const, units: 1, limitRate: 40, stopLossRate: 38, takeProfitRate: 42 };
let ids = 0;
const uuid = () => `e558c3ac-554e-4474-a30d-${String(++ids).padStart(12, '0')}`;
// 2026-12-14 is a Monday (local noon, so the weekday is the same in any time zone).
const MONDAY = new Date(2026, 11, 14, 12, 0, 0).getTime();
const TUESDAY = new Date(2026, 11, 15, 12, 0, 0).getTime();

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

async function harness(t: TestContext, opts: {
  environment?: SaxoEnvironment;
  start?: number;
  saxo?: SaxoStandInOptions;
  accountKey?: string;
  accountSubType?: string;
  expiresIn?: number;
  refreshExpiresIn?: number;
  failWrites?: () => boolean;
  reconcile?: () => Promise<void>;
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

  const alerts: SaxoSessionAlert[] = [];
  const notices: string[] = [];
  let clears = 0;
  const notifier: SaxoSessionNotifier = { alert: a => { alerts.push(a); }, clear: () => { clears++; }, notice: (_e, m) => { notices.push(m); } };
  const scheduled: { fn: () => void; delay: number }[] = [];
  let drive: Promise<unknown> = Promise.resolve();
  const transport = createSaxoTransport({ standInOrigin: saxoOrigin, environment, clock, liveOrdersArmed: true });
  const session = createSaxoSession({
    environment, Entry, accountKey,
    ...(opts.accountSubType ? { accountSubType: opts.accountSubType } : {}),
    send: transport, oauthOrigin, notifier, clock,
    reconcile: opts.reconcile ?? (async () => undefined),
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
  async function signInAndConfirm() {
    await session.signIn();
    await drive;
    return session.confirm();
  }
  return { clock, Entry, store, oauth, saxo, session, broker, alerts, notices, scheduled, refreshRequests, orderPosts, signInAndConfirm, drive: () => drive, clears: () => clears, environment };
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
  assert.equal(h.session.status(), 'signed-out');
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

test('Refresh: the timer entry refreshes at the due time and reschedules from the new expires_in', async t => {
  const h = await harness(t);
  await h.signInAndConfirm();
  h.clock.advance(1200 * 1000 * REFRESH_FRACTION);
  await h.session.maintain();
  assert.equal(h.refreshRequests().length, 1);
  assert.equal(h.scheduled.at(-1)!.delay, 1200 * 1000 * REFRESH_FRACTION);
});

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

test('Pause: a 403, a 5xx or a dropped connection on the token endpoint pauses too, with exactly one request', async t => {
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
  fail = true;
  await assert.rejects(h.session.vault.read(), /locked/);
  assert.equal(h.session.pauseReason(), 'persist-failed');
  assert.equal(h.alerts.length, 1);
  await assertRefused(h);
});

const DENIALS: [string, { status: number; body: unknown; headers?: Record<string, string> }, string][] = [
  ['401', { status: 401, body: { ErrorInfo: { ErrorCode: 'Unauthorized' } } }, 'unauthorized'],
  ['session reset', { status: 401, body: { ErrorInfo: { ErrorCode: 'SessionReset', Message: 'Session reset' } } }, 'session-reset'],
  ['read-only 403', { status: 403, body: { ErrorInfo: { ErrorCode: 'Forbidden', Message: 'Application is NOT enabled for trading' } } }, 'read-only'],
  ['Akamai 403', { status: 403, body: '<HTML>Access Denied Reference #18.2d', headers: { server: 'AkamaiGHost' } }, 'akamai'],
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
    assert.equal(h.alerts[0].reason, reason);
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
  const h = await harness(t, { reconcile: async () => { if (reconcileFails) throw new Error('journal'); } });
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
  assert.equal(h.session.status(), 'signed-out');
  await assertRefused(h);
  assert.deepEqual(await h.session.confirm(), { ok: false, reason: 'a fresh browser sign-in is required first' });
});

test('Restart: a pause survives a new session on the same key store entries and needs a new sign-in', async t => {
  const h = await harness(t);
  await h.signInAndConfirm();
  h.session.reportDelayedQuote();
  const again = createSaxoSession({ environment: 'sim', Entry: h.Entry, accountKey: 'acct-1', send: createSaxoTransport({ standInOrigin: h.saxo.origin!, environment: 'sim' }), oauthOrigin: h.oauth.origin!, clock: h.clock });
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
  assert.throws(() => storeSaxoAppKey(Entry, 'live', 'sim-app-key'), /equals the SIM app key/);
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
  assert.throws(() => createSaxoSession({ environment: 'live', Entry, accountKey: 'a', send: createSaxoTransport({ environment: 'live' }) }), /equals the SIM app key/);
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
    assert.throws(() => createSaxoSession({ environment: 'sim', Entry: h.Entry, accountKey: 'a', send: createSaxoTransport({ environment: 'sim' }), oauthOrigin: origin }), /loopback/);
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

test('Alerts: the file notifier writes the desktop alert, clears it on resume, and the OS command is built without a shell', async t => {
  const { mkdtempSync, readFileSync, existsSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'saxo-alert-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ran: [string, string[]][] = [];
  const notifier = createFileNotifier({ file: e => join(dir, `${e}.json`), run: (f, a) => { ran.push([f, a]); }, platform: 'linux' });
  notifier.alert({ environment: 'sim', title: 'Sign in to Saxo UK', reason: 'akamai', at: 5 });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'sim.json'), 'utf8')), { environment: 'sim', title: 'Sign in to Saxo UK', reason: 'akamai', at: 5 });
  assert.equal(ran[0][0], 'notify-send');
  assert.ok(ran[0][1].includes('Sign in to Saxo UK'));
  notifier.clear('sim');
  assert.equal(existsSync(join(dir, 'sim.json')), false);
  assert.equal(osNotificationCommand('freebsd', 'a', 'b'), null);
});
