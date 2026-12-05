// Intent: the approved adapter spec's transport - x-api-key, x-user-key, UUID x-request-id, 10 s
// timeout, 1 MB cap, honour 429 Retry-After, separate budgets for trading (20/min) and market data (60/min).
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { createTransport, BrokerStatusError, BrokerUnconfirmedError, NotSentError, retryAfterMs, refusedBeforeExecution } from './transport.ts';
import { routes } from './routes.ts';
import { scriptedRequest, manualClock } from './test-request.ts';

const credentials = { app: 'example-public-key', user: 'example-private-key' };
const requestId = '9558c3ac-554e-4474-a30d-179c8131c3a9';
const OK = { status: 200, body: '{"orderId":13902598}' };

test('Spec transport: a request carries the key pair and request id and goes to the eToro origin', async () => {
  const { request, sent } = scriptedRequest(() => OK);
  const send = createTransport({ request });
  assert.deepEqual(await send({ ...routes.open(), credentials, requestId, body: { action: 'open' } }), { orderId: 13902598 });
  assert.equal(sent[0].url.href, 'https://public-api.etoro.com/api/v2/trading/execution/demo/orders');
  assert.equal(sent[0].method, 'POST');
  assert.equal(sent[0].headers['x-api-key'], 'example-public-key');
  assert.equal(sent[0].headers['x-user-key'], 'example-private-key');
  assert.equal(sent[0].headers['x-request-id'], requestId);
  assert.equal(sent[0].body, '{"action":"open"}');
});

test('Spec transport: a generated request id is a UUID', async () => {
  const { request, sent } = scriptedRequest(() => ({ status: 200, body: '{}' }));
  await createTransport({ request })({ ...routes.portfolio(), credentials });
  assert.match(sent[0].headers['x-request-id'], /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('Spec transport: a disallowed route, missing keys or a malformed request id never reach the network', async () => {
  const { request, sent } = scriptedRequest(() => OK);
  const send = createTransport({ request });
  await assert.rejects(send({ method: 'POST', path: '/api/v2/trading/execution/orders', credentials }), NotSentError);
  await assert.rejects(send({ ...routes.portfolio(), credentials: { app: 'example-public-key', user: '' } }), NotSentError);
  await assert.rejects(send({ ...routes.portfolio(), credentials, requestId: 'not-a-uuid' }), NotSentError);
  assert.equal(sent.length, 0);
});

test('Spec transport: no answer within 10 seconds leaves the outcome unconfirmed', { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { request } = scriptedRequest(() => 'hang');
  const seen: { outcome: unknown } = { outcome: 'waiting' };
  const pending = createTransport({ request })({ ...routes.portfolio(), credentials }).catch(error => { seen.outcome = error; });
  await tick(); await tick();
  t.mock.timers.tick(9_999);
  await tick();
  assert.ok(seen.outcome === 'waiting', 'still waiting at 9.999 s');
  t.mock.timers.tick(1);
  await pending;
  assert.ok(Object(seen.outcome) instanceof BrokerUnconfirmedError);
});

test('Spec transport: an answer over 1 MB is refused and one of exactly 1 MB is read', async () => {
  const exact = Buffer.from(`"${'a'.repeat(1_048_574)}"`);
  const { request: atCap } = scriptedRequest(() => ({ status: 200, body: exact }));
  assert.equal(((await createTransport({ request: atCap })({ ...routes.portfolio(), credentials })) as string).length, 1_048_574);
  const { request: overCap } = scriptedRequest(() => ({ status: 200, body: Buffer.concat([exact, Buffer.from(' ')]) }));
  await assert.rejects(createTransport({ request: overCap })({ ...routes.portfolio(), credentials }), BrokerUnconfirmedError);
});

test('Spec transport: an error status comes back with its status, a dropped connection is unconfirmed', async () => {
  const { request: refused } = scriptedRequest(() => ({ status: 400, body: '{"errorCode":"InvalidLimitRate"}' }));
  const error = await createTransport({ request: refused })({ ...routes.open(), credentials, body: {} }).catch(caught => caught);
  assert.ok(error instanceof BrokerStatusError);
  assert.equal(error.status, 400);
  const { request: dropped } = scriptedRequest(() => 'network-error');
  await assert.rejects(createTransport({ request: dropped })({ ...routes.open(), credentials, body: {} }), BrokerUnconfirmedError);
});

// Intent: an unknown outcome is never resent, so only a status that proves eToro acted on nothing
// may count as a refusal.
test('Spec never resend: only a 4xx other than 408 and 409 proves the request was refused before execution', () => {
  for (const status of [400, 401, 403, 404, 422, 429]) assert.equal(refusedBeforeExecution(new BrokerStatusError(status, null, '')), true, `HTTP ${status}`);
  for (const status of [301, 304, 408, 409, 500, 502, 503, 504]) assert.equal(refusedBeforeExecution(new BrokerStatusError(status, null, '')), false, `HTTP ${status}`);
  assert.equal(refusedBeforeExecution(new BrokerUnconfirmedError('connection failed')), false);
});

test('Spec transport: Retry-After is read as seconds or a date', () => {
  assert.equal(retryAfterMs('7', 0), 7_000);
  assert.equal(retryAfterMs('Sat, 05 Dec 2026 12:00:30 GMT', Date.parse('2026-12-05T12:00:00Z')), 30_000);
});

test('Spec transport: after a 429 a read waits for Retry-After and is repeated once; a write is not repeated', { timeout: 5_000 }, async () => {
  const clock = manualClock();
  let reads = 0;
  const { request, sent } = scriptedRequest(entry => {
    if (entry.method === 'GET') return ++reads === 1 ? { status: 429, headers: { 'retry-after': '5' } } : { status: 200, body: '{"ok":true}' };
    return { status: 429, headers: { 'retry-after': '5' } };
  });
  const send = createTransport({ request, clock });
  const read = send({ ...routes.portfolio(), credentials });
  while (clock.sleeping === 0) await tick();
  assert.equal(sent.length, 1);
  clock.advance(4_999);
  await tick();
  assert.equal(sent.length, 1);
  clock.advance(1);
  assert.deepEqual(await read, { ok: true });
  assert.equal(sent.length, 2);

  const write = await send({ ...routes.open(), credentials, body: {} }).catch((error: BrokerStatusError) => error);
  assert.ok(write instanceof BrokerStatusError);
  assert.equal(write.status, 429);
  assert.equal(write.retryAfterMs, 5_000);
  assert.equal(sent.filter(entry => entry.method === 'POST').length, 1);
});

// Review of the request log: the poller logged when it asked, not when a request left after waiting
// for its budget, and missed the repeat after a 429.
test('Spec transport: each request start is reported after its budget wait, repeats included, by path without the query', { timeout: 5_000 }, async () => {
  const clock = manualClock();
  let reads = 0;
  const { request } = scriptedRequest(() => ++reads === 1 ? { status: 429, headers: { 'retry-after': '5' } } : { status: 200, body: '[]' });
  const starts: unknown[] = [];
  const send = createTransport({ request, clock, onRequestStart: start => starts.push(start) });
  const read = send({ ...routes.rates([1001, 7078]), credentials });
  while (clock.sleeping === 0) await tick();
  clock.advance(5_000);
  await read;
  await assert.rejects(send({ method: 'POST', path: '/api/v2/trading/execution/orders', credentials }), NotSentError);
  assert.deepEqual(starts, [
    { method: 'GET', path: '/api/v1/market-data/instruments/rates', attempt: 1, at: 0 },
    { method: 'GET', path: '/api/v1/market-data/instruments/rates', attempt: 2, at: 5_000 },
  ]);
});

test('Spec transport: a 429 pauses its budget for Retry-After as soon as its headers arrive, even when its body stalls', { timeout: 5_000 }, async () => {
  const clock = manualClock();
  let calls = 0;
  const { request, sent } = scriptedRequest(() => calls++ === 0 ? { status: 429, headers: { 'retry-after': '7' }, body: '{"error"', stall: true } : { status: 200, body: '{}' });
  const send = createTransport({ request, clock, deadlineMs: 50 });
  const stalled = send({ ...routes.rates([1001]), credentials }).catch(caught => caught);
  await tick(); await tick();
  const next = send({ ...routes.rates([1001]), credentials });
  await tick(); await tick();
  assert.equal(sent.length, 1);
  assert.ok((await stalled) instanceof BrokerUnconfirmedError);
  clock.advance(6_999);
  await tick(); await tick();
  assert.equal(sent.length, 1);
  clock.advance(1);
  await next;
  assert.equal(sent.length, 2);
});

test('Spec transport: the 21st trading request in a minute waits while market data still goes', { timeout: 5_000 }, async () => {
  const clock = manualClock();
  const { request, sent } = scriptedRequest(() => ({ status: 200, body: '{}' }));
  const send = createTransport({ request, clock });
  for (let i = 0; i < 20; i++) await send({ ...routes.eligibility(), credentials, body: {} });
  const twentyFirst = send({ ...routes.eligibility(), credentials, body: {} });
  await send({ ...routes.rates([1001]), credentials });
  assert.equal(sent.length, 21);
  assert.equal(sent[20].url.pathname, '/api/v1/market-data/instruments/rates');
  clock.advance(59_999);
  await tick();
  assert.equal(sent.length, 21);
  clock.advance(1);
  await twentyFirst;
  assert.equal(sent.length, 22);
});

test('Spec transport: the 61st market data request in a minute waits', { timeout: 5_000 }, async () => {
  const clock = manualClock();
  const { request, sent } = scriptedRequest(() => ({ status: 200, body: '{}' }));
  const send = createTransport({ request, clock });
  for (let i = 0; i < 60; i++) await send({ ...routes.rates([1001]), credentials });
  const sixtyFirst = send({ ...routes.rates([1001]), credentials });
  await tick(); await tick();
  assert.equal(sent.length, 60);
  clock.advance(60_000);
  await sixtyFirst;
  assert.equal(sent.length, 61);
});

// The risk engine reads its kill switch through beforeWrite, so a write queued behind the trading
// budget is checked again at the moment it would go out.
test('Spec transport: a write waiting for the trading budget is not sent when its last check refuses it', { timeout: 5_000 }, async () => {
  const clock = manualClock();
  const { request, sent } = scriptedRequest(() => OK);
  const send = createTransport({ request, clock });
  for (let i = 0; i < 20; i++) await send({ ...routes.eligibility(), credentials, body: {} });
  let switchOn = false;
  const queued = send({ ...routes.open(), credentials, requestId, body: { action: 'open' }, beforeWrite: () => { if (switchOn) throw new NotSentError('Kill switch on'); } });
  switchOn = true;
  clock.advance(60_000);
  await assert.rejects(queued, NotSentError);
  assert.equal(sent.length, 20);
});
