// Formal verification (bounded check) for the Saxo session. Rules, in plain words:
// 1. A buy, close or cancel reaches Saxo only while the session is trusted: signed in, confirmed after
//    that sign-in by the account match and journal reconciliation, and not paused or expired since.
//    In every other state each of them is refused as not sent, no order write reaches Saxo, and the
//    protected position and its resting stops stay as they were. In a trusted state they all succeed.
// 2. A sign-in sends exactly one token request. A refresh or a rejected refresh sends one only while
//    tokens exist and the session is not paused; a paused session sends none.
// 3. A failed refresh never loops: once paused, only a new sign-in sends another token request.
// Method: a bounded check, not a proof. It runs every sequence of three events over the eleven events
// below (1,331 sequences), then 200 random walks of eight events from a fixed seed (those are samples,
// not the bound). Each runs on the real session, broker and transport against the local stand-ins.
// The expected state comes from a model advanced by the events alone, never from the session's own
// status. A spec check was not used: the rules constrain real asynchronous I/O (token requests, timers,
// dispatch waits) that a state-machine specification would have to re-describe, and the stand-in
// replays exercise the real code instead.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSaxoBroker } from './broker.ts';
import { createSaxoOAuthStandIn } from './oauth-stand-in.ts';
import { createSaxoSession, REFRESH_FRACTION } from './session.ts';
import type { SaxoSession } from './session.ts';
import { createSaxoStandIn } from './stand-in.ts';
import { createSaxoTransport } from './transport.ts';
import { NotSentError } from '../../errors.ts';
import { readSaxoSession, storeSaxoAppKey } from '../../../secrets.ts';
import type { SaxoSessionGuard, SaxoStop } from './session-guard.ts';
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
  w.oauth.reset();
  w.saxo.state.requests.length = 0;
  w.saxo.state.positions.length = 0;
  w.saxo.state.openOrders.length = 0;
  const clock = { now: w.now, sleep: async (ms: number) => { w.ctl.time += ms; } };
  const transport = createSaxoTransport({ standInOrigin: w.saxoOrigin, environment: 'sim', clock });
  let drive: Promise<unknown> = Promise.resolve();
  const session = createSaxoSession({
    environment: 'sim', Entry, accountKey: 'acct-1', accountSubType: 'UKISA', send: transport, oauthOrigin: w.oauthOrigin, clock,
    guard: memoryGuard(),
    reconcile: async () => !w.ctl.journalFails,
    schedule: () => () => undefined,
    present: url => {
      drive = (async () => {
        const redirect = new URL(await w.oauth.authorizeRedirect(url));
        redirect.hostname = '127.0.0.1';
        await fetch(redirect);
      })();
    },
  });
  const vault = brokenVault ? brokenVault(session) : session.vault;
  const broker = createSaxoBroker({ send: brokenVault ? transport : session.guardSend(transport), vault, environment: 'sim', accountKey: 'acct-1' });
  // Always allowed, on its own clock: it only places the protected position the checks must not disturb.
  const raw = createSaxoBroker({
    send: createSaxoTransport({ standInOrigin: w.saxoOrigin, environment: 'sim', clock: { now: w.now, sleep: async () => undefined } }),
    vault: { read: async () => ({ accessToken: 'raw' }), write: async () => ({ accessToken: 'raw' }) },
    environment: 'sim', accountKey: 'acct-1',
  });
  return { session, broker, raw, transport, drive: () => drive, Entry };
}

const DENIALS = {
  deny401: { status: 401, body: { ErrorInfo: { ErrorCode: 'Unauthorized' } } },
  denyReadOnly: { status: 403, body: { ErrorInfo: { Message: 'NOT enabled for trading' } } },
  denyAkamai: { status: 403, body: '<HTML>Access Denied Reference #18.1', headers: { server: 'AkamaiGHost', 'content-type': 'text/html' } },
};

class ModelViolation extends Error {}

// What the events alone say about the session. pause is none, mild (delayed quotes, read-only app, account
// mismatch: reads still pass) or stop (every request is held back); ageMs is the time since the tokens were issued.
interface Model { tokens: boolean; pause: 'none' | 'mild' | 'stop'; pending: boolean; trusted: boolean; ageMs: number }
const newModel = (): Model => ({ tokens: false, pause: 'none', pending: false, trusted: false, ageMs: 0 });
const ACCESS_MS = 1200 * 1000;
const REFRESH_AFTER_MS = 1200 * 1000 * REFRESH_FRACTION;

function pauseWith(m: Model, kind: 'mild' | 'stop') {
  if (m.pause !== 'stop') m.pause = kind;
  m.pending = false;
  m.trusted = false;
}

// Applies one event to the session and to the model; returns the token requests the model expects.
async function apply(w: World, s: ReturnType<typeof fresh>, m: Model, event: EventName): Promise<number> {
  const { ctl } = w;
  switch (event) {
    case 'signIn':
      await s.session.signIn();
      await s.drive();
      Object.assign(m, { tokens: true, ageMs: 0, pending: true, trusted: false });
      return 1;
    case 'confirm':
    case 'confirmMismatch':
    case 'confirmJournalFails': {
      ctl.mismatch = event === 'confirmMismatch';
      ctl.journalFails = event === 'confirmJournalFails';
      const result = await s.session.confirm();
      ctl.mismatch = false; ctl.journalFails = false;
      const fresh = m.pending && m.ageMs < ACCESS_MS;
      if (fresh && event === 'confirm') { Object.assign(m, { pause: 'none', pending: false, trusted: true }); }
      else if (fresh && event === 'confirmMismatch') pauseWith(m, 'mild');
      if (result.ok !== (fresh && event === 'confirm')) throw new ModelViolation(`${event} answered ${JSON.stringify(result)} but the model expected ${fresh && event === 'confirm' ? 'ok' : 'a refusal'}`);
      return 0;
    }
    case 'deny401': case 'denyReadOnly': case 'denyAkamai': {
      ctl.deny = DENIALS[event];
      await s.session.guardSend(s.transport)({ method: 'GET', path: '/port/v1/balances/me', credentials: { accessToken: readSaxoSession(s.Entry, 'sim')?.accessToken ?? 'none' } }).catch(() => undefined);
      ctl.deny = null;
      // Sent only when a record exists, no stop is in force and the access token is alive.
      if (m.tokens && m.pause !== 'stop' && m.ageMs < ACCESS_MS) pauseWith(m, event === 'denyReadOnly' ? 'mild' : 'stop');
      return 0;
    }
    case 'delayed':
      s.session.reportDelayedQuote();
      pauseWith(m, 'mild');
      return 0;
    case 'tokenRejected':
    case 'refreshDue': {
      const request = m.tokens && m.pause === 'none';
      if (event === 'tokenRejected' && request) w.oauth.replyNext({ status: 400, body: { error: 'invalid_grant' } });
      ctl.time += REFRESH_AFTER_MS;
      m.ageMs += REFRESH_AFTER_MS;
      await s.session.maintain();
      if (request) {
        if (event === 'tokenRejected') pauseWith(m, 'stop'); else m.ageMs = 0;
      }
      return request ? 1 : 0;
    }
    case 'bothExpire':
      ctl.time += 3_000_000;
      m.ageMs += 3_000_000;
      await s.session.vault.read().catch(() => undefined);
      if (m.tokens && m.pause !== 'stop') pauseWith(m, 'stop');
      return 0;
  }
}

const orderWrites = (w: World) => w.saxo.state.requests.filter(r => r.path.startsWith('/trade/v2/orders') && r.path !== '/trade/v2/orders/precheck' && r.method !== 'GET').length;
const REQ = (n: number) => `${n.toString(16).padStart(8, '0')}-554e-4474-a30d-000000000001`;
const snapshot = (w: World) => JSON.stringify({ positions: w.saxo.state.positions.map(p => p.PositionId), orders: w.saxo.state.openOrders.map(o => o.OrderId) });

async function checkAuthority(w: World, s: ReturnType<typeof fresh>, m: Model, event: EventName, seeded: { positionId: number; orderId: number }, expectedTokenRequests: number, tokenRequestsBefore: number) {
  if (w.oauth.requests.length - tokenRequestsBefore !== expectedTokenRequests) {
    throw new ModelViolation(`${w.oauth.requests.length - tokenRequestsBefore} token requests after ${event}, the model expected ${expectedTokenRequests}`);
  }
  const tokenRequests = w.oauth.requests.length;
  if (!m.trusted) {
    const writes = orderWrites(w);
    const before = snapshot(w);
    for (const attempt of [() => s.broker.open(ORDER, REQ(1)), () => s.broker.close(seeded.positionId, 'saxo:211', REQ(2)), () => s.broker.cancel(seeded.orderId, REQ(3))]) {
      const outcome = await attempt().then(() => 'accepted', error => error);
      if (outcome === 'accepted') throw new ModelViolation(`order accepted while untrusted after ${event}`);
      if (!(outcome instanceof NotSentError)) throw new ModelViolation(`refusal was not NotSent while untrusted after ${event}: ${String(outcome)}`);
    }
    if (orderWrites(w) !== writes) throw new ModelViolation(`order write reached Saxo while untrusted after ${event}`);
    if (snapshot(w) !== before) throw new ModelViolation(`the protected position or its stops changed while untrusted after ${event}`);
  } else {
    // Trusted: each of the three succeeds, and the protected position is left as it was found.
    const opened = async (n: number) => { const known = new Set(w.saxo.state.positions.map(p => p.PositionId)); await s.broker.open(ORDER, REQ(n)); return w.saxo.state.positions.find(p => !known.has(p.PositionId))!.PositionId as number; };
    try {
      const a = await opened(10);
      const b = await opened(11);
      await s.broker.close(a, 'saxo:211', REQ(12));
      const stop = w.saxo.state.openOrders.find(o => o.RelatedPositionId === b)!;
      await s.broker.cancel(Number(stop.OrderId), REQ(13));
      await s.broker.close(b, 'saxo:211', REQ(14));
    } catch (error) {
      throw new ModelViolation(`a trusted session refused an order after ${event}: ${String(error)}`);
    }
    if (!w.saxo.state.positions.some(p => p.PositionId === seeded.positionId)) throw new ModelViolation(`the protected position was lost after ${event}`);
  }
  if (w.oauth.requests.length !== tokenRequests) throw new ModelViolation(`order checks sent a token request after ${event}`);
}

async function run(w: World, sequence: readonly EventName[], brokenVault?: (s: SaxoSession) => SaxoVault) {
  w.ctl.time = Date.UTC(2026, 11, 15, 12);
  const s = fresh(w, brokenVault);
  // Placed before any baseline is taken, by a broker that is always allowed.
  await s.raw.open(ORDER, REQ(99));
  const position = w.saxo.state.positions[0];
  const seeded = { positionId: position.PositionId as number, orderId: Number(w.saxo.state.openOrders.find(o => o.RelatedPositionId === position.PositionId)!.OrderId) };
  const m = newModel();
  for (const event of sequence) {
    const before = w.oauth.requests.length;
    const expected = await apply(w, s, m, event);
    await checkAuthority(w, s, m, event, seeded, expected, before);
  }
}

test('Formal (bounded): over every 3-event sequence and 200 seeded 8-event walks, orders go through only in a trusted state, the protected position is untouched otherwise, and a failed refresh never loops', async t => {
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

test('Formal (break check): a vault that hands out write credentials from the read path, with the guard dropped, is caught by the same check', async t => {
  const w = await world(t);
  const leaky = (session: SaxoSession): SaxoVault => ({ read: session.vault.read, write: session.vault.read });
  await assert.rejects(async () => {
    for (const a of EVENTS) for (const b of EVENTS) await run(w, [a, b], leaky);
  }, ModelViolation);
});
