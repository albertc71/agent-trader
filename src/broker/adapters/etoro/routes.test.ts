// Intent: the approved adapter spec's route allow-list. Rule: a request is accepted only when its
// method, path and query match one of the listed Demo routes; anything else, including the Real
// account's routes, is refused before it can reach the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { budgetFor, routes, routesFor } from './routes.ts';
import type { Request } from './routes.ts';

test('Spec allow-list: each route builder produces an allowed request in its budget', () => {
  const built = [routes.portfolio(), routes.eligibility(), routes.open(), routes.openLookup(13902598), routes.cancel(13902598),
    routes.close(3384520391), routes.closeLookup(13904638), routes.editPosition(3384520391), routes.tradeHistory('2026-12-03', 1, 100),
    routes.search('VOD.L', ['instrumentId', 'internalSymbolFull']), routes.instruments([1001, 2045]), routes.rates([1001]), routes.candles(1001, 'OneDay', 5)];
  assert.deepEqual(built.map(request => budgetFor(request)), ['data', 'trading', 'trading', 'data', 'trading', 'trading', 'data', 'data', 'data', 'data', 'data', 'data', 'data']);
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

// Every route the approved spec lists, written out as literal requests with the budget the spec
// gives it: order writes and eligibility are trading, everything else is data.
const ALLOWED: { request: Request; budget: 'trading' | 'data' }[] = [
  { request: { method: 'GET', path: '/api/v1/trading/info/demo/pnl' }, budget: 'data' },
  { request: { method: 'POST', path: '/api/v2/trading/info/demo/eligibility' }, budget: 'trading' },
  { request: { method: 'POST', path: '/api/v2/trading/execution/demo/orders' }, budget: 'trading' },
  { request: { method: 'GET', path: '/api/v2/trading/info/demo/orders:lookup', query: { orderId: '13902598' } }, budget: 'data' },
  { request: { method: 'POST', path: '/api/v1/trading/execution/demo/market-close-orders/positions/3384520391' }, budget: 'trading' },
  { request: { method: 'GET', path: '/api/v1/trading/info/demo/close-orders/13904638' }, budget: 'data' },
  { request: { method: 'DELETE', path: '/api/v2/trading/execution/demo/orders/13902598' }, budget: 'trading' },
  { request: { method: 'PATCH', path: '/api/v2/trading/demo/positions/3384520391' }, budget: 'data' },
  // The Demo account's closed-trade history, read to record the closes eToro makes itself at a
  // position's stop loss or take profit. Its Real twin, /api/v1/trading/info/trade/history, stays refused.
  { request: { method: 'GET', path: '/api/v1/trading/info/trade/demo/history', query: { minDate: '2026-12-03', page: '1', pageSize: '100' } }, budget: 'data' },
  { request: { method: 'GET', path: '/api/v1/market-data/search', query: { fields: 'instrumentId,internalSymbolFull', internalSymbolFull: 'VOD.L' } }, budget: 'data' },
  { request: { method: 'GET', path: '/api/v1/market-data/instruments', query: { instrumentIds: '1001,2045' } }, budget: 'data' },
  { request: { method: 'GET', path: '/api/v1/market-data/instruments/rates', query: { instrumentIds: '1001' } }, budget: 'data' },
  { request: { method: 'GET', path: '/api/v1/market-data/instruments/1001/history/candles/desc/OneDay/5' }, budget: 'data' },
  // eToro's candles reference allows up to 1000 candles in one read.
  { request: { method: 'GET', path: '/api/v1/market-data/instruments/2045/history/candles/asc/OneMinute/1000' }, budget: 'data' },
];

const INTERVALS = ['OneMinute', 'FiveMinutes', 'TenMinutes', 'FifteenMinutes', 'ThirtyMinutes', 'OneHour', 'FourHours', 'OneDay', 'OneWeek'];
const ID_IN_PATH = /\/(\d+)(?=\/|$)/;

// Changes the spec allows: any positive id where it names {id}, any listed candle interval, either
// direction and any count from 1 to 1000.
const KEEPS: ((request: Request, pick: () => number) => Request)[] = [
  (request, pick) => ({ ...request, path: request.path.replace(/\/history\/candles\/\w+\/\w+\/\d+$/, () =>
    `/history/candles/${pick() < 0.5 ? 'asc' : 'desc'}/${INTERVALS[Math.floor(pick() * INTERVALS.length)]}/${1 + Math.floor(pick() * 1000)}`) }),
  (request, pick) => ({ ...request, path: request.path.replace(/\/(?:positions|orders|close-orders|instruments)\/\d+/, match => match.replace(/\d+$/, String(1 + Math.floor(pick() * 1e12)))) }),
  (request, pick) => request.query?.orderId ? { ...request, query: { orderId: String(1 + Math.floor(pick() * 1e12)) } } : request,
  (request, pick) => request.query?.minDate ? { ...request, query: { minDate: new Date(Date.UTC(2025, 0, 1) + Math.floor(pick() * 730) * 86_400_000).toISOString().slice(0, 10),
    page: String(1 + Math.floor(pick() * 999)), pageSize: String(1 + Math.floor(pick() * 999)) } } : request,
];

// Changes that leave no route the spec lists, whatever route they start from; each returns null
// when it does not apply to the request.
const BREAKS: ((request: Request, pick: () => number) => Request | null)[] = [
  request => request.path.includes('/demo/') ? { ...request, path: request.path.replace('/demo/', '/') } : null, // the Real account's route
  request => request.path.includes('/demo/') ? { ...request, path: request.path.replace('/demo/', '/real/') } : null,
  request => ({ ...request, method: 'PUT' as Request['method'] }),
  request => ({ ...request, path: request.path.toUpperCase() }),
  request => ({ ...request, path: `${request.path}/x` }),
  request => ({ ...request, path: request.path.replace('/api/', '/api/v1/../') }),
  request => ({ ...request, path: request.path.replace(/\/([^/]+)$/, '%2F$1') }),
  request => ({ ...request, query: { ...(request.query ?? {}), referenceId: '9558c3ac-554e-4474-a30d-179c8131c3a9' } }),
  (request, pick) => ID_IN_PATH.test(request.path) ? { ...request, path: request.path.replace(ID_IN_PATH, `/${['0', '-5', '1.5', 'abc'][Math.floor(pick() * 4)]}`) } : null,
  request => request.query && Object.keys(request.query).some(key => key !== 'internalSymbolFull')
    ? { ...request, query: Object.fromEntries(Object.entries(request.query).filter(([key]) => key === 'internalSymbolFull')) } : null,
  (request, pick) => request.query?.minDate ? { ...request, query: { ...request.query,
    ...[{ minDate: '2026-13-01' }, { minDate: '2026-12-3' }, { minDate: '2026/12/03' }, { minDate: '2026-12-03T00:00:00Z' }, { page: '0' }, { pageSize: '1000' }][Math.floor(pick() * 6)] } } : null,
];

test('Formal verification (property, seed 20261205, 5000 cases): only spec routes are allowed', () => {
  const pick = random(20261205);
  let refused = 0;
  for (let i = 0; i < 5000; i++) {
    const { request: start, budget } = ALLOWED[Math.floor(pick() * ALLOWED.length)];
    let request = start;
    for (let step = Math.floor(pick() * 3); step > 0; step--) request = KEEPS[Math.floor(pick() * KEEPS.length)](request, pick);
    let broken = false;
    if (pick() < 0.6) {
      const changed = BREAKS[Math.floor(pick() * BREAKS.length)](request, pick);
      if (changed && JSON.stringify(changed) !== JSON.stringify(request)) { request = changed; broken = true; }
    }
    if (broken) refused++;
    assert.equal(budgetFor(request), broken ? null : budget, `${request.method} ${request.path} ${JSON.stringify(request.query)}`);
  }
  assert.ok(refused > 1000 && refused < 4000);
});

// Intent: the Real engine's goal - Real routes from eToro's documentation, each in its budget; the
// costs route has its own budget of 20 a minute, apart from orders.
test('Spec Real allow-list: each Real route builder produces a request the Real engine allows in its budget', () => {
  const real = routesFor('real');
  const built = [real.portfolio(), real.eligibility(), real.costs!(), real.open(), real.openLookup(13902598), real.cancel(13902598),
    real.close(3384520391), real.closeLookup(13904638), real.editPosition(3384520391), real.tradeHistory('2026-12-03', 1, 100)];
  assert.deepEqual(built.map(request => budgetFor(request, 'real')), ['data', 'trading', 'costs', 'trading', 'data', 'trading', 'trading', 'data', 'data', 'data']);
  assert.deepEqual(built.map(request => budgetFor(request, 'demo')), built.map(() => null));
});
