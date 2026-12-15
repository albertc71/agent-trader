// Intent: Saxo OpenAPI transport - strict route allowlist, SIM/LIVE pinning, armed LIVE gate,
// real-network writes disabled until SIM confirms IOC brackets, 1 order/s rolling window,
// 120 req/min per service group, X-RateLimit-* and 429 waits, GET retries <=1, writes never retry.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { createSaxoTransport, rateLimitResetMs, SAXO_REAL_WRITES_ENABLED, SaxoStatusError } from './transport.ts';
import { saxoRoutes } from './routes.ts';
import { BrokerStatusError, BrokerUnconfirmedError, NotSentError, refusedBeforeExecution } from '../../errors.ts';
import { manualClock, scriptedRequest } from '../../test-request.ts';
import type { Answer } from '../../test-request.ts';

const creds = { accessToken: 'saxo-test-token' };
const requestId = '9558c3ac-554e-4474-a30d-179c8131c3a9';

test('Spec transport: real network order writes are disabled until SIM confirms IOC brackets', async () => {
  assert.equal(SAXO_REAL_WRITES_ENABLED, false);
  const simDefault = createSaxoTransport({ environment: 'sim' });
  await assert.rejects(
    simDefault({ ...saxoRoutes.placeOrder(), credentials: creds, requestId, body: { ManualOrder: false } }),
    error => error instanceof NotSentError && /SIM confirms IOC brackets/.test(error.message),
  );
});

test('Spec transport: LIVE refuses order writes unless armed, and SIM/LIVE pin to separate OpenAPI prefixes', async () => {
  const { request, sent } = scriptedRequest(() => ({ status: 201, body: '{"OrderId":"123"}' }));
  const unarmedLive = createSaxoTransport({ request, environment: 'live', liveOrdersArmed: false });
  await assert.rejects(
    unarmedLive({ ...saxoRoutes.placeOrder(), credentials: creds, requestId, body: { ManualOrder: false } }),
    error => error instanceof NotSentError && /not armed/.test(error.message),
  );
  assert.equal(sent.length, 0);

  const armedLive = createSaxoTransport({ request, environment: 'live', liveOrdersArmed: true });
  await armedLive({ ...saxoRoutes.placeOrder(), credentials: creds, requestId, body: { ManualOrder: false } });
  assert.equal(sent[0].url.href, 'https://gateway.saxobank.com/openapi/trade/v2/orders');
  assert.equal(sent[0].headers.authorization, 'Bearer saxo-test-token');
  assert.equal(sent[0].headers['x-request-id'], requestId);

  const sim = createSaxoTransport({ request, environment: 'sim' });
  await sim({ ...saxoRoutes.placeOrder(), credentials: creds, requestId, body: { ManualOrder: false } });
  assert.equal(sent[1].url.href, 'https://gateway.saxobank.com/sim/openapi/trade/v2/orders');
});

test('Spec transport: 1 order/second rolling window holds consecutive POST/PATCH/DELETE /trade/v2/orders', { timeout: 5_000 }, async () => {
  const clock = manualClock();
  const { request, sent } = scriptedRequest(() => ({ status: 200, body: '{"OrderId":"1"}' }));
  const send = createSaxoTransport({ request, clock, environment: 'sim' });

  await send({ ...saxoRoutes.placeOrder(), credentials: creds, requestId, body: {} });
  const second = send({ ...saxoRoutes.editOrder(), credentials: creds, requestId, body: {} });
  await tick(); await tick();
  assert.equal(sent.length, 1);
  clock.advance(999);
  await tick(); await tick();
  assert.equal(sent.length, 1);
  clock.advance(1);
  await second;
  assert.equal(sent.length, 2);

  // precheck does not share the 1 order/s order-write window
  await send({ ...saxoRoutes.precheckOrder(), credentials: creds, requestId, body: {} });
  assert.equal(sent.length, 3);

  const thirdWrite = send({ ...saxoRoutes.cancelOrders([1], 'acct-1'), credentials: creds, requestId });
  await tick(); await tick();
  assert.equal(sent.length, 3);
  clock.advance(1_000);
  await thirdWrite;
  assert.equal(sent.length, 4);
});

test('Spec transport: 120 requests/minute per service group isolate groups independently', { timeout: 5_000 }, async () => {
  const clock = manualClock();
  const { request, sent } = scriptedRequest(() => ({ status: 200, body: '{"Data":[]}' }));
  const send = createSaxoTransport({ request, clock, environment: 'sim' });

  for (let i = 0; i < 120; i++) {
    await send({ ...saxoRoutes.positionsMe('acct-1'), credentials: creds });
  }
  const blockedPort = send({ ...saxoRoutes.positionsMe('acct-1'), credentials: creds });
  await tick(); await tick();
  assert.equal(sent.length, 120);

  // Different service groups (ref, chart, dm, cs, trade) still proceed immediately!
  await send({ ...saxoRoutes.instrumentDetail(211), credentials: creds });
  await send({ ...saxoRoutes.charts(211, 'OneDay', 10), credentials: creds });
  await send({ ...saxoRoutes.disclaimers({ uic: 211 }), credentials: creds });
  await send({ ...saxoRoutes.orderActivities({ accountKey: 'acct-1' }), credentials: creds });
  await send({ ...saxoRoutes.infoPrices([211]), credentials: creds });
  assert.equal(sent.length, 125);

  clock.advance(60_000);
  await blockedPort;
  assert.equal(sent.length, 126);
});

test('Spec transport: honours X-RateLimit-* remaining=0 reset and 429 Retry-After; GET retries once, writes never retry', { timeout: 5_000 }, async () => {
  const clock = manualClock();
  assert.equal(rateLimitResetMs('15', 1_000), 15_000);
  assert.equal(rateLimitResetMs('1700000010', 1_700_000_000_000), 10_000);

  let getCount = 0;
  const { request, sent } = scriptedRequest((entry): Answer => {
    if (entry.method === 'GET' && entry.url.pathname.endsWith('/ref/v1/instruments')) {
      return ++getCount === 1
        ? { status: 429, headers: { 'retry-after': '4' }, body: '{}' }
        : { status: 200, headers: { 'x-ratelimit-refminute-remaining': '0', 'x-ratelimit-refminute-reset': '10' }, body: '{"Data":[]}' };
    }
    if (entry.method === 'POST') return { status: 429, headers: { 'retry-after': '3' }, body: '{}' };
    return { status: 200, body: '{"Data":[]}' };
  });

  const send = createSaxoTransport({ request, clock, environment: 'sim' });
  const firstGet = send({ ...saxoRoutes.searchInstruments('AAPL'), credentials: creds });
  while (clock.sleeping === 0) await tick();
  assert.equal(sent.length, 1);
  clock.advance(4_000);
  await firstGet;
  assert.equal(sent.length, 2);

  // Subsequent ref call pauses 10 s due to x-ratelimit-refminute-remaining: 0, reset: 10
  const nextRef = send({ ...saxoRoutes.instrumentDetail(211), credentials: creds });
  await tick(); await tick();
  assert.equal(sent.length, 2);
  clock.advance(9_999);
  await tick(); await tick();
  assert.equal(sent.length, 2);
  clock.advance(1);
  await nextRef;
  assert.equal(sent.length, 3);

  // Order write NEVER retries on 429
  const writeErr = await send({ ...saxoRoutes.placeOrder(), credentials: creds, requestId, body: {} }).catch(e => e);
  assert.ok(writeErr instanceof BrokerStatusError);
  assert.equal(writeErr.status, 429);
  assert.equal(sent.filter(s => s.method === 'POST').length, 1);

  // GET never retries more than once even if 429 persists
  let always429 = 0;
  const { request: r2 } = scriptedRequest(() => { always429++; return { status: 429, headers: { 'retry-after': '1' } }; });
  const send2 = createSaxoTransport({ request: r2, clock, environment: 'sim' });
  const failingGet = send2({ ...saxoRoutes.clientsMe(), credentials: creds }).catch(e => e);
  while (clock.sleeping === 0) await tick();
  clock.advance(1_000);
  const err2 = await failingGet;
  assert.ok(err2 instanceof BrokerStatusError && err2.status === 429);
  assert.equal(always429, 2);
});

test('Spec transport: 409, 408, 5xx, timeouts, and error PreTradeDisclaimers extraction', async () => {
  for (const status of [408, 409, 500, 502, 503]) {
    const { request } = scriptedRequest(() => ({ status, body: '{"ErrorInfo":{"ErrorCode":"DuplicateOrder"}}' }));
    const err = await createSaxoTransport({ request })({ ...saxoRoutes.placeOrder(), credentials: creds, requestId, body: {} }).catch(e => e);
    assert.ok(err instanceof SaxoStatusError);
    assert.equal(err.status, status);
    assert.equal(refusedBeforeExecution(err), false);
  }
  const { request: preReq } = scriptedRequest(() => ({
    status: 400,
    body: JSON.stringify({ ErrorInfo: { ErrorCode: 'PreTradeDisclaimers' }, PreTradeDisclaimers: [{ DisclaimerId: 991 }] }),
  }));
  const discErr = await createSaxoTransport({ request: preReq })({ ...saxoRoutes.placeOrder(), credentials: creds, requestId, body: {} }).catch(e => e);
  assert.ok(discErr instanceof SaxoStatusError);
  assert.equal(discErr.code, 'PreTradeDisclaimers');
  assert.deepEqual(discErr.disclaimerIds, [991]);

  const { request: netErr } = scriptedRequest(() => 'network-error');
  await assert.rejects(
    createSaxoTransport({ request: netErr })({ ...saxoRoutes.placeOrder(), credentials: creds, requestId, body: {} }),
    BrokerUnconfirmedError,
  );
});
