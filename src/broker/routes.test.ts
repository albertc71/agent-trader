// Intent: the approved adapter spec's route allow-list. Rule: a request is accepted only when its
// method, path and query match one of the listed Demo routes; anything else, including the Real
// account's routes, is refused before it can reach the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { budgetFor, routes } from './routes.ts';
import type { Request, Method } from './routes.ts';

// Typed from the spec, independently of routes.ts.
const SPEC: { method: Method; path: RegExp; query: Record<string, RegExp>; optional?: Record<string, RegExp>; budget: string }[] = [
  { method: 'GET', path: /^\/api\/v1\/trading\/info\/demo\/pnl$/, query: {}, budget: 'data' },
  { method: 'POST', path: /^\/api\/v2\/trading\/info\/demo\/eligibility$/, query: {}, budget: 'trading' },
  { method: 'POST', path: /^\/api\/v2\/trading\/execution\/demo\/orders$/, query: {}, budget: 'trading' },
  { method: 'GET', path: /^\/api\/v2\/trading\/info\/demo\/orders:lookup$/, query: { orderId: /^[1-9][0-9]*$/ }, budget: 'data' },
  { method: 'POST', path: /^\/api\/v1\/trading\/execution\/demo\/market-close-orders\/positions\/[1-9][0-9]*$/, query: {}, budget: 'trading' },
  { method: 'GET', path: /^\/api\/v1\/trading\/info\/demo\/close-orders\/[1-9][0-9]*$/, query: {}, budget: 'data' },
  { method: 'DELETE', path: /^\/api\/v2\/trading\/execution\/demo\/orders\/[1-9][0-9]*$/, query: {}, budget: 'trading' },
  { method: 'PATCH', path: /^\/api\/v2\/trading\/demo\/positions\/[1-9][0-9]*$/, query: {}, budget: 'data' },
  { method: 'GET', path: /^\/api\/v1\/market-data\/search$/, query: { fields: /^[A-Za-z][A-Za-z0-9]*(,[A-Za-z][A-Za-z0-9]*)*$/ },
    optional: { internalSymbolFull: /^[A-Za-z0-9][A-Za-z0-9._-]*$/, pageSize: /^[1-9][0-9]*$/, pageNumber: /^[1-9][0-9]*$/ }, budget: 'data' },
  { method: 'GET', path: /^\/api\/v1\/market-data\/instruments$/, query: { instrumentIds: /^[1-9][0-9]*(,[1-9][0-9]*)*$/ }, budget: 'data' },
  { method: 'GET', path: /^\/api\/v1\/market-data\/instruments\/rates$/, query: { instrumentIds: /^[1-9][0-9]*(,[1-9][0-9]*)*$/ }, budget: 'data' },
  { method: 'GET', path: /^\/api\/v1\/market-data\/instruments\/[1-9][0-9]*\/history\/candles\/(asc|desc)\/(OneMinute|FiveMinutes|TenMinutes|FifteenMinutes|ThirtyMinutes|OneHour|FourHours|OneDay|OneWeek)\/([1-9][0-9]{0,2}|1000)$/, query: {}, budget: 'data' },
];

function expected(request: Request): string | null {
  for (const spec of SPEC) {
    if (spec.method !== request.method || !spec.path.test(request.path)) continue;
    const query = request.query ?? {};
    const keys = Object.keys(query);
    const required = Object.keys(spec.query);
    const allowedKeys = [...required, ...Object.keys(spec.optional ?? {})];
    if (!required.every(key => key in query) || !keys.every(key => allowedKeys.includes(key))) return null;
    if (!keys.every(key => (spec.query[key] ?? spec.optional![key]).test(query[key]))) return null;
    return spec.budget;
  }
  return null;
}

test('Spec allow-list: each route builder produces an allowed request in its budget', () => {
  const built = [routes.portfolio(), routes.eligibility(), routes.open(), routes.openLookup(13902598), routes.cancel(13902598),
    routes.close(3384520391), routes.closeLookup(13904638), routes.editPosition(3384520391), routes.search('VOD.L', ['instrumentId', 'internalSymbolFull']),
    routes.instruments([1001, 2045]), routes.rates([1001]), routes.candles(1001, 'OneDay', 5)];
  assert.deepEqual(built.map(budgetFor), ['data', 'trading', 'trading', 'data', 'trading', 'trading', 'data', 'data', 'data', 'data', 'data', 'data']);
});

// Seeded generator: mulberry32.
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const VALID: Request[] = [routes.portfolio(), routes.eligibility(), routes.open(), routes.openLookup(13902598), routes.cancel(13902598),
  routes.close(3384520391), routes.closeLookup(13904638), routes.editPosition(3384520391), routes.search('VOD.L', ['instrumentId']),
  routes.instruments([1001]), routes.rates([1001, 2045]), routes.candles(1001, 'FiveMinutes', 100)];
// Realistic wrong turns: the Real account's routes (no /demo), removed v1 routes, other methods,
// bad ids, traversal, extra or missing query fields.
const MUTATIONS: ((request: Request, pick: () => number) => Request)[] = [
  request => ({ ...request, path: request.path.replace('/demo', '') }),
  request => ({ ...request, path: request.path.replace('/v2/', '/v1/') }),
  request => ({ ...request, path: request.path.replace('/v1/', '/v2/') }),
  (request, pick) => ({ ...request, method: (['GET', 'POST', 'DELETE', 'PATCH'] as Method[])[Math.floor(pick() * 4)] }),
  request => ({ ...request, path: request.path.replace(/\d+$/, '0') }),
  request => ({ ...request, path: request.path.replace(/\d+$/, '-5') }),
  request => ({ ...request, path: `${request.path}/1` }),
  request => ({ ...request, path: `${request.path}/../../v1/trading/execution/orders` }),
  request => ({ ...request, path: request.path.replace('demo', 'demo%2F') }),
  request => ({ ...request, path: request.path.toUpperCase() }),
  request => ({ ...request, query: { ...(request.query ?? {}), referenceId: '9558c3ac-554e-4474-a30d-179c8131c3a9' } }),
  request => ({ ...request, query: undefined }),
  request => ({ ...request, query: Object.fromEntries(Object.entries(request.query ?? { orderId: '1' }).map(([key]) => [key, '0'])) }),
  request => ({ ...request, path: request.path.replace('OneDay', 'TwoDays').replace('FiveMinutes', 'OneSecond').replace(/\/100$/, '/1001') }),
];

test('Formal verification (property, seed 20261205, 5000 cases): only spec routes are allowed', () => {
  const pick = random(20261205);
  let accepted = 0;
  for (let i = 0; i < 5000; i++) {
    let request = VALID[Math.floor(pick() * VALID.length)];
    const steps = Math.floor(pick() * 3);
    for (let step = 0; step < steps; step++) request = MUTATIONS[Math.floor(pick() * MUTATIONS.length)](request, pick);
    const want = expected(request);
    if (want) accepted++;
    assert.equal(budgetFor(request), want, `${request.method} ${request.path} ${JSON.stringify(request.query)}`);
  }
  assert.ok(accepted > 500 && accepted < 4500);
});
