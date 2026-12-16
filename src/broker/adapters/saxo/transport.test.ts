// Intent: Saxo OpenAPI transport - strict route allowlist, SIM/LIVE pinning, armed LIVE gate,
// real-network writes disabled until SIM confirms IOC brackets, 1 order/s rolling window,
// 120 req/min per service group, X-RateLimit-* and 429 waits, GET retries <=1, writes never retry.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:http';
import { setImmediate as tick } from 'node:timers/promises';
import { createSaxoTransport, rateLimitResetMs, SAXO_REAL_WRITES_ENABLED, SaxoStatusError } from './transport.ts';
import { saxoRoutes } from './routes.ts';
import { BrokerStatusError, BrokerUnconfirmedError, NotSentError, refusedBeforeExecution } from '../../errors.ts';
import { manualClock, scriptedRequest } from '../../test-request.ts';
import type { Answer } from '../../test-request.ts';

const creds = { accessToken: 'saxo-test-token' };
const requestId = '9558c3ac-554e-4474-a30d-179c8131c3a9';

test('Spec transport: real network order writes are disabled until SIM confirms IOC brackets (even with custom request)', async () => {
  assert.equal(SAXO_REAL_WRITES_ENABLED, false);
  const simDefault = createSaxoTransport({ environment: 'sim' });
  await assert.rejects(
    simDefault({ ...saxoRoutes.placeOrder(), credentials: creds, requestId, body: { ManualOrder: false } }),
    error => error instanceof NotSentError && /SIM confirms IOC brackets/.test(error.message),
  );

  // Supplying a custom request function without standInOrigin still targets real gateway and stays refused.
  const { request, sent } = scriptedRequest(() => ({ status: 201, body: '{"OrderId":"123"}' }));
  const armedLiveRealDest = createSaxoTransport({ request, environment: 'live', liveOrdersArmed: true });
  await assert.rejects(
    armedLiveRealDest({ ...saxoRoutes.placeOrder(), credentials: creds, requestId, body: { ManualOrder: false } }),
    error => error instanceof NotSentError && /SIM confirms IOC brackets/.test(error.message),
  );
  assert.equal(sent.length, 0);
});

test('Spec transport: LIVE refuses order writes unless armed, and SIM/LIVE pin to separate OpenAPI prefixes', async () => {
  const { request, sent } = scriptedRequest(() => ({ status: 201, body: '{"Data":[],"OrderId":"123"}' }));
  const unarmedLive = createSaxoTransport({ request, standInOrigin: 'http://127.0.0.1:1', environment: 'live', liveOrdersArmed: false });
  await assert.rejects(
    unarmedLive({ ...saxoRoutes.placeOrder(), credentials: creds, requestId, body: { ManualOrder: false } }),
    error => error instanceof NotSentError && /not armed/.test(error.message),
  );
  assert.equal(sent.length, 0);

  const armedLive = createSaxoTransport({ request, standInOrigin: 'http://127.0.0.1:1', environment: 'live', liveOrdersArmed: true });
  await armedLive({ ...saxoRoutes.placeOrder(), credentials: creds, requestId, body: { ManualOrder: false } });
  assert.equal(sent[0].url.href, 'http://127.0.0.1:1/openapi/trade/v2/orders');
  assert.equal(sent[0].headers.authorization, 'Bearer saxo-test-token');
  assert.equal(sent[0].headers['x-request-id'], requestId);

  const liveGet = createSaxoTransport({ request, environment: 'live' });
  await liveGet({ ...saxoRoutes.clientsMe(), credentials: creds });
  assert.equal(sent[1].url.href, 'https://gateway.saxobank.com/openapi/port/v1/clients/me');

  const simGet = createSaxoTransport({ request, environment: 'sim' });
  await simGet({ ...saxoRoutes.clientsMe(), credentials: creds });
  assert.equal(sent[2].url.href, 'https://gateway.saxobank.com/sim/openapi/port/v1/clients/me');
});

test('Spec transport: 1 order/second rolling window holds consecutive POST/PATCH/DELETE /trade/v2/orders', { timeout: 5_000 }, async () => {
  const clock = manualClock();
  const { request, sent } = scriptedRequest(() => ({ status: 200, body: '{"OrderId":"1"}' }));
  const send = createSaxoTransport({ request, standInOrigin: 'http://127.0.0.1:1', clock, environment: 'sim' });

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

test('Spec transport: honours X-RateLimit-Session/SessionOrders/AppDay remaining=0 reset and 429 Retry-After; GET retries once, writes never retry', { timeout: 5_000 }, async () => {
  const clock = manualClock();
  assert.equal(rateLimitResetMs('15', 1_000), 15_000);
  assert.equal(rateLimitResetMs('1700000010', 1_700_000_000_000), 10_000);

  let getCount = 0;
  let postCount = 0;
  const { request, sent } = scriptedRequest((entry): Answer => {
    if (entry.method === 'GET' && entry.url.pathname.endsWith('/ref/v1/instruments')) {
      return ++getCount === 1
        ? {
            status: 429,
            headers: {
              'x-ratelimit-session-remaining': '0',
              'x-ratelimit-session-reset': '4',
              'x-ratelimit-appday-remaining': '9999997',
              'x-ratelimit-appday-reset': '82119',
            },
            body: '{}',
          }
        : {
            status: 200,
            headers: {
              'x-ratelimit-session-remaining': '0',
              'x-ratelimit-session-reset': '10',
              'x-ratelimit-appday-remaining': '9999996',
              'x-ratelimit-appday-reset': '82115',
            },
            body: '{"Data":[]}',
          };
    }
    if (entry.method === 'GET' && entry.url.pathname.endsWith('/ref/v1/instruments/details/211/Stock')) {
      return { status: 200, headers: { 'x-ratelimit-appday-remaining': '0', 'x-ratelimit-appday-reset': '5' }, body: '{"Uic":211}' };
    }
    if (entry.method === 'POST') {
      return ++postCount === 1
        ? {
            status: 429,
            headers: {
              'x-ratelimit-sessionorders-remaining': '0',
              'x-ratelimit-sessionorders-reset': '3',
              'x-ratelimit-session-remaining': '50',
              'x-ratelimit-session-reset': '60',
              'x-ratelimit-appday-remaining': '9999998',
              'x-ratelimit-appday-reset': '82119',
            },
            body: '{}',
          }
        : { status: 201, headers: { 'x-ratelimit-sessionorders-remaining': '0', 'x-ratelimit-sessionorders-reset': '1' }, body: '{"OrderId":"2"}' };
    }
    return { status: 200, body: '{"Data":[]}' };
  });

  const send = createSaxoTransport({ request, standInOrigin: 'http://127.0.0.1:1', clock, environment: 'sim' });
  let firstDone = false;
  const firstGet = send({ ...saxoRoutes.searchInstruments('AAPL'), credentials: creds }).finally(() => { firstDone = true; });
  while (!firstDone && clock.sleeping === 0) await tick();
  assert.equal(sent.length, 1);
  // Waits 4 s for Session-Reset, NOT 82,119 s for AppDay-Reset since AppDay-Remaining > 0.
  clock.advance(3_999);
  await tick(); await tick();
  assert.equal(sent.length, 1);
  clock.advance(1);
  await firstGet;
  assert.equal(sent.length, 2);

  // Subsequent ref call pauses 10 s due to x-ratelimit-session-remaining: 0, reset: 10
  const nextRef = send({ ...saxoRoutes.instrumentDetail(211), credentials: creds });
  await tick(); await tick();
  assert.equal(sent.length, 2);
  clock.advance(9_999);
  await tick(); await tick();
  assert.equal(sent.length, 2);
  clock.advance(1);
  await nextRef;
  assert.equal(sent.length, 3);

  // AppDay=0 pauses all groups for 5 s
  const afterAppDay = send({ ...saxoRoutes.positionsMe('acct-1'), credentials: creds });
  await tick(); await tick();
  assert.equal(sent.length, 3);
  clock.advance(4_999);
  await tick(); await tick();
  assert.equal(sent.length, 3);
  clock.advance(1);
  await afterAppDay;
  assert.equal(sent.length, 4);

  // Order write NEVER retries on 429; SessionOrders-Reset=3 holds next order write > 1s,
  // while non-exhausted Session/AppDay on the same 429 never pause reads in the trade group.
  const writeErr = await send({ ...saxoRoutes.placeOrder(), credentials: creds, requestId, body: {} }).catch(e => e);
  assert.ok(writeErr instanceof BrokerStatusError);
  assert.equal(writeErr.status, 429);
  assert.equal(sent.filter(s => s.method === 'POST').length, 1);

  await send({ ...saxoRoutes.infoPrices([211]), credentials: creds });
  assert.equal(sent.filter(s => s.url.pathname.endsWith('/trade/v1/infoprices/list')).length, 1);

  const heldOrder = send({ ...saxoRoutes.placeOrder(), credentials: creds, requestId, body: {} });
  await tick(); await tick();
  assert.equal(sent.filter(s => s.method === 'POST').length, 1);
  clock.advance(2_999);
  await tick(); await tick();
  assert.equal(sent.filter(s => s.method === 'POST').length, 1);
  clock.advance(1);
  await heldOrder;
  assert.equal(sent.filter(s => s.method === 'POST').length, 2);

  // GET honours Retry-After and never retries more than once even if 429 persists
  let always429 = 0;
  const { request: r2 } = scriptedRequest(() => { always429++; return { status: 429, headers: { 'retry-after': '1' } }; });
  const send2 = createSaxoTransport({ request: r2, standInOrigin: 'http://127.0.0.1:1', clock, environment: 'sim' });
  let failingDone = false;
  const failingGet = send2({ ...saxoRoutes.clientsMe(), credentials: creds }).catch(e => e).finally(() => { failingDone = true; });
  while (!failingDone && clock.sleeping === 0) await tick();
  clock.advance(1_000);
  const err2 = await failingGet;
  assert.ok(err2 instanceof BrokerStatusError && err2.status === 429);
  assert.equal(always429, 2);
});

test('Spec transport: 409, 408, 5xx, timeouts, and error PreTradeDisclaimers extraction', async () => {
  for (const status of [408, 409, 500, 502, 503]) {
    const { request } = scriptedRequest(() => ({ status, body: '{"ErrorInfo":{"ErrorCode":"DuplicateOrder"}}' }));
    const err = await createSaxoTransport({ request, standInOrigin: 'http://127.0.0.1:1' })({ ...saxoRoutes.placeOrder(), credentials: creds, requestId, body: {} }).catch(e => e);
    assert.ok(err instanceof SaxoStatusError);
    assert.equal(err.status, status);
    assert.equal(refusedBeforeExecution(err), false);
  }
  const { request: preReq } = scriptedRequest(() => ({
    status: 400,
    body: JSON.stringify({
      ErrorInfo: { ErrorCode: 'PreTradeDisclaimers' },
      PreTradeDisclaimers: { DisclaimerContext: 'ctx-err-1', DisclaimerTokens: ['tok-991'] },
    }),
  }));
  const discErr = await createSaxoTransport({ request: preReq, standInOrigin: 'http://127.0.0.1:1' })({ ...saxoRoutes.placeOrder(), credentials: creds, requestId, body: {} }).catch(e => e);
  assert.ok(discErr instanceof SaxoStatusError);
  assert.equal(discErr.code, 'PreTradeDisclaimers');
  assert.equal(discErr.disclaimerContext, 'ctx-err-1');
  assert.deepEqual(discErr.disclaimerTokens, ['tok-991']);

  const { request: netErr } = scriptedRequest(() => 'network-error');
  await assert.rejects(
    createSaxoTransport({ request: netErr, standInOrigin: 'http://127.0.0.1:1' })({ ...saxoRoutes.placeOrder(), credentials: creds, requestId, body: {} }),
    BrokerUnconfirmedError,
  );
});

// Intent: Saxo session pause needs a 401 or an Akamai block to be recognised even when the body never
// arrives whole, and an ordinary Saxo permission error in JSON must not read as an edge block.
test('Spec transport: a 401 or Akamai 403 is recognised from its headers when the body stalls or is too large, and a JSON 403 is not an edge block', async () => {
  const call = (answer: Answer, deadlineMs = 30) => {
    const { request } = scriptedRequest(() => answer);
    return createSaxoTransport({ request, standInOrigin: 'http://127.0.0.1:1', deadlineMs })({ ...saxoRoutes.balancesMe(), credentials: creds, requestId }).catch(e => e);
  };
  const stalled401 = await call({ status: 401, body: 'partial', headers: { 'content-type': 'application/json' }, stall: true });
  assert.ok(stalled401 instanceof SaxoStatusError);
  assert.equal(stalled401.denial, 'unauthorized');
  const stalledAkamai = await call({ status: 403, body: '<HTML>Acc', headers: { 'content-type': 'text/html', 'x-akamai-request-id': '1a2b' }, stall: true });
  assert.ok(stalledAkamai instanceof SaxoStatusError);
  assert.equal(stalledAkamai.denial, 'akamai');
  const oversized401 = await call({ status: 401, body: Buffer.alloc(1_100_000, 97), headers: { 'content-type': 'text/plain' } });
  assert.ok(oversized401 instanceof SaxoStatusError);
  assert.equal(oversized401.denial, 'unauthorized');
  // Saxo's own permission answer is JSON, even when it passed the edge and carries its header.
  const json403 = await call({ status: 403, body: '{"ErrorInfo":{"ErrorCode":"Forbidden"}}', headers: { 'content-type': 'application/json', 'x-akamai-request-id': '1a2b' } });
  assert.ok(json403 instanceof SaxoStatusError);
  assert.equal(json403.denial, null);
  // A stalled answer with no refusing status stays unknown.
  assert.ok(await call({ status: 200, body: '{"a"', stall: true }) instanceof BrokerUnconfirmedError);
  // The Akamai request id's value is not searched for the word.
  const plain403 = await call({ status: 403, body: 'nope', headers: { 'content-type': 'text/plain', 'x-request-id': 'akamai' } });
  assert.equal((plain403 as SaxoStatusError).denial, null);
});

// Intent: the stop must not wait for the body of a refusal.
test('Spec saxo transport: a 401 is signalled from the headers while its body is still open', async t => {
  let finish!: () => void;
  const server = createServer((_req, res) => { res.writeHead(401, { 'content-type': 'application/json' }); res.flushHeaders(); finish = () => res.end('{}'); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const send = createSaxoTransport({ standInOrigin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, environment: 'sim' });
  let signalled!: (value: string) => void;
  const denial = new Promise<string>(resolve => { signalled = resolve; });
  const call = send({ method: 'GET', path: '/port/v1/balances/me', credentials: { accessToken: 'x' }, onDenial: signalled });
  assert.equal(await denial, 'unauthorized');
  finish();
  await assert.rejects(call);
});
