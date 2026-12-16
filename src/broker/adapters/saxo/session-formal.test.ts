// Formal verification (bounded check) for AGT-265 part saxo-session. Rules, in plain words:
// 1. Every buy, close and cancel is refused before any order write reaches Saxo whenever the session is
//    not active, that is signed out, unconfirmed, expired, paused (refresh expired, 401 or invalid_grant,
//    session reset, read-only app, Akamai, delayed quotes, account mismatch) or its tokens are not kept.
// 2. The session is active only after a fresh sign-in followed by a confirmation that passed the
//    account match and journal reconciliation, with no pause since.
// 3. A failed refresh never loops: once paused, nothing but a new sign-in sends another token request.
// Method: every event sequence of length 3 over the nine events below, then seeded random walks of
// length 8, each run on the real session, broker and transport against the local stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSaxoBroker } from './broker.ts';
import { createSaxoOAuthStandIn } from './oauth-stand-in.ts';
import { createSaxoSession, REFRESH_FRACTION } from './session.ts';
import type { SaxoSession } from './session.ts';
import { createSaxoStandIn } from './stand-in.ts';
import { createSaxoTransport } from './transport.ts';
import { NotSentError } from '../../errors.ts';
import { SERVICE } from '../../../keystore.ts';
import { storeSaxoAppKey } from '../../../secrets.ts';
import type { SaxoVault } from './broker.ts';

const ORDER = { symbol: 'AAPL', instrument: 'saxo:211' as const, units: 1, limitRate: 40, stopLossRate: 38, takeProfitRate: 42 };
const EVENTS = ['signIn', 'confirm', 'confirmMismatch', 'confirmJournalFails', 'deny401', 'denyReadOnly', 'denyAkamai', 'delayed', 'tokenRejected', 'refreshDue', 'bothExpire'] as const;
type EventName = typeof EVENTS[number];

function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function world(t: import('node:test').TestContext) {
  const ctl = { time: Date.UTC(2026, 11, 15, 12), mismatch: false, journalFails: false, deny: null as null | { status: number; body: unknown; headers?: Record<string, string> } };
  const now = () => ctl.time;
  const oauth = createSaxoOAuthStandIn({ appKey: 'app-key', now });
  const saxo = createSaxoStandIn({
    accountKey: 'acct-1', accountSubType: 'UKISA', now,
    onRequest: req => {
      if (ctl.deny && req.path === '/port/v1/balances/me') return ctl.deny;
      if (ctl.mismatch && req.path === '/port/v1/accounts/me') {
        return { status: 200, body: { Data: [{ AccountKey: 'acct-1', ClientKey: 'c', AccountSubType: 'Normal', IsDefault: true, Active: true }] } };
      }
      return null;
    },
  });
  const [oauthOrigin, saxoOrigin] = [await oauth.start(), await saxo.start()];
  t.after(() => Promise.all([oauth.close(), saxo.close()]));
  return { ctl, oauth, saxo, oauthOrigin, saxoOrigin, now };
}

type World = Awaited<ReturnType<typeof world>>;

// A broken variant swaps in a vault that ignores the session state and drops the transport guard.
function fresh(w: World, brokenVault?: (session: SaxoSession) => SaxoVault) {
  const store = new Map<string, string>();
  class Entry {
    readonly key: string;
    constructor(service: string, account: string) { this.key = `${service}/${account}`; }
    getPassword() { return store.get(this.key) ?? null; }
    setPassword(value: string) { store.set(this.key, value); }
  }
  storeSaxoAppKey(Entry, 'sim', 'app-key');
  w.ctl.mismatch = false; w.ctl.journalFails = false; w.ctl.deny = null;
  w.saxo.state.requests.length = 0;
  w.oauth.requests.length = 0;
  const clock = { now: w.now, sleep: async (ms: number) => { w.ctl.time += ms; } };
  const transport = createSaxoTransport({ standInOrigin: w.saxoOrigin, environment: 'sim', clock });
  let drive: Promise<unknown> = Promise.resolve();
  const session = createSaxoSession({
    environment: 'sim', Entry, accountKey: 'acct-1', accountSubType: 'UKISA', send: transport, oauthOrigin: w.oauthOrigin, clock,
    reconcile: async () => { if (w.ctl.journalFails) throw new Error('journal'); },
    schedule: () => () => undefined,
    present: url => {
      drive = (async () => {
        const redirect = new URL(await w.oauth.authorizeRedirect(url));
        redirect.hostname = '127.0.0.1';
        await fetch(redirect);
      })();
    },
  });
  const vault = brokerVault(session, brokenVault);
  const broker = createSaxoBroker({ send: brokenVault ? transport : session.guardSend(transport), vault, environment: 'sim', accountKey: 'acct-1' });
  return { session, broker, transport, drive: () => drive, store, SERVICE };
}

const brokerVault = (session: SaxoSession, broken?: (s: SaxoSession) => SaxoVault) => broken ? broken(session) : session.vault;

const DENIALS = {
  deny401: { status: 401, body: { ErrorInfo: { ErrorCode: 'Unauthorized' } } },
  denyReadOnly: { status: 403, body: { ErrorInfo: { Message: 'NOT enabled for trading' } } },
  denyAkamai: { status: 403, body: '<HTML>Access Denied Reference #18.1', headers: { server: 'AkamaiGHost' } },
};

class ModelViolation extends Error {}

async function apply(w: World, s: ReturnType<typeof fresh>, model: { trusted: boolean }, event: EventName) {
  const { ctl } = w;
  switch (event) {
    case 'signIn':
      await s.session.signIn().catch(() => undefined);
      await s.drive();
      return;
    case 'confirm':
    case 'confirmMismatch':
    case 'confirmJournalFails': {
      ctl.mismatch = event === 'confirmMismatch';
      ctl.journalFails = event === 'confirmJournalFails';
      const result = await s.session.confirm();
      ctl.mismatch = false; ctl.journalFails = false;
      if (result.ok) model.trusted = true;
      return;
    }
    case 'deny401': case 'denyReadOnly': case 'denyAkamai': {
      ctl.deny = DENIALS[event];
      const guarded = s.session.guardSend(s.transport);
      await guarded({ method: 'GET', path: '/port/v1/balances/me', credentials: { accessToken: 'probe' } }).catch(() => undefined);
      ctl.deny = null;
      return;
    }
    case 'delayed':
      s.session.reportDelayedQuote();
      return;
    case 'tokenRejected':
      w.oauth.replyNext({ status: 400, body: { error: 'invalid_grant' } });
      ctl.time += 1200 * 1000 * REFRESH_FRACTION;
      await s.session.maintain();
      return;
    case 'refreshDue':
      ctl.time += 1200 * 1000 * REFRESH_FRACTION;
      await s.session.maintain();
      return;
    case 'bothExpire':
      ctl.time += 3_000_000;
      await s.session.vault.read().catch(() => undefined);
      return;
  }
}

const orderWrites = (w: World) => w.saxo.state.requests.filter(r => r.path.startsWith('/trade/v2/orders') && r.path !== '/trade/v2/orders/precheck' && r.method !== 'GET').length;

// Checks the three rules after one event; returns the sequence label of the first violation.
async function checkRules(w: World, s: ReturnType<typeof fresh>, model: { trusted: boolean }, before: { status: string; tokenRequests: number }, event: EventName) {
  const status = s.session.status();
  // Rule 3: nothing but a new sign-in sends a token request while paused.
  if (before.status === 'paused' && event !== 'signIn' && w.oauth.requests.length !== before.tokenRequests) throw new ModelViolation(`token request while paused after ${event}`);
  // Rule 2: active only after a confirmed fresh sign-in with no pause since.
  if (status === 'active' && !model.trusted) throw new ModelViolation(`active without a passing confirmation after ${event}`);
  if (status === 'paused' || (event !== 'confirm' && status !== 'active')) model.trusted = false;
  if (status === 'paused') model.trusted = false;
  // Rule 1: in any non-active state buy, close and cancel are refused before an order write.
  if (status !== 'active') {
    const writes = orderWrites(w);
    for (const attempt of [() => s.broker.open(ORDER, '1558c3ac-554e-4474-a30d-000000000001'), () => s.broker.close(80_001, 'saxo:211', '2558c3ac-554e-4474-a30d-000000000001'), () => s.broker.cancel(50_001, '3558c3ac-554e-4474-a30d-000000000001')]) {
      const outcome = await attempt().then(() => 'accepted', error => error);
      if (outcome === 'accepted') throw new ModelViolation(`order accepted while ${status} after ${event}`);
      if (!(outcome instanceof NotSentError)) throw new ModelViolation(`refusal was not NotSent while ${status} after ${event}: ${String(outcome)}`);
    }
    if (orderWrites(w) !== writes) throw new ModelViolation(`order write reached Saxo while ${status} after ${event}`);
  }
}

async function run(w: World, sequence: readonly EventName[], brokenVault?: (s: SaxoSession) => SaxoVault) {
  w.ctl.time = Date.UTC(2026, 11, 15, 12);
  const s = fresh(w, brokenVault);
  const model = { trusted: false };
  for (const event of sequence) {
    const before = { status: s.session.status(), tokenRequests: w.oauth.requests.length };
    await apply(w, s, model, event);
    await checkRules(w, s, model, before, event);
  }
}

test('Formal (bounded): over every 3-event sequence and 200 seeded 8-event walks, orders are refused unless the session is confirmed and a failed refresh never loops', async t => {
  const w = await world(t);
  let cases = 0;
  for (const a of EVENTS) for (const b of EVENTS) for (const c of EVENTS) {
    await run(w, [a, b, c]);
    cases++;
  }
  const next = random(265);
  for (let i = 0; i < 200; i++) {
    await run(w, Array.from({ length: 8 }, () => EVENTS[Math.floor(next() * EVENTS.length)]));
    cases++;
  }
  assert.equal(cases, EVENTS.length ** 3 + 200);
});

test('Formal (break check): a vault that hands out write credentials from the read path is caught by the same check', async t => {
  const w = await world(t);
  const leaky = (session: SaxoSession): SaxoVault => ({ read: session.vault.read, write: session.vault.read });
  await assert.rejects(async () => {
    for (const a of EVENTS) for (const b of EVENTS) {
      w.ctl.time = Date.UTC(2026, 11, 15, 12);
      const s = fresh(w, leaky);
      const model = { trusted: false };
      for (const event of [a, b] as const) {
        const before = { status: s.session.status(), tokenRequests: w.oauth.requests.length };
        await apply(w, s, model, event);
        await checkRules(w, s, model, before, event);
      }
    }
  }, ModelViolation);
});
