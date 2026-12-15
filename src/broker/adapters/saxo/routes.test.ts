// Intent: Saxo OpenAPI strict route allowlist and SIM/LIVE URL pinning.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSaxoUrl, isOrderWrite, matchRoute, saxoRoutes } from './routes.ts';
import type { SaxoRequest } from './routes.ts';

function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('Spec allow-list: SIM and LIVE base URLs pin strictly to gateway.saxobank.com', () => {
  assert.equal(buildSaxoUrl('sim', '/trade/v2/orders').href, 'https://gateway.saxobank.com/sim/openapi/trade/v2/orders');
  assert.equal(buildSaxoUrl('live', '/trade/v2/orders').href, 'https://gateway.saxobank.com/openapi/trade/v2/orders');
  assert.throws(() => buildSaxoUrl('sim', '/trade/v2/orders', undefined, 'https://evil.example'), TypeError);
  assert.throws(() => buildSaxoUrl('sim', '/trade/v2/orders', undefined, 'http://192.168.1.50:3004'), TypeError);
  assert.equal(buildSaxoUrl('sim', '/trade/v2/orders', undefined, 'http://127.0.0.1:4555').href, 'http://127.0.0.1:4555/sim/openapi/trade/v2/orders');
});

test('Spec allow-list: every built Saxo route maps to its expected service group and write flag', () => {
  const cases: { req: SaxoRequest; group: string; orderWrite: boolean }[] = [
    { req: saxoRoutes.placeOrder(), group: 'trade', orderWrite: true },
    { req: saxoRoutes.editOrder(), group: 'trade', orderWrite: true },
    { req: saxoRoutes.cancelOrders([101, 102], 'acct-1'), group: 'trade', orderWrite: true },
    { req: saxoRoutes.precheckOrder(), group: 'trade', orderWrite: false },
    { req: saxoRoutes.infoPrices([211, 2568], 'acct-1'), group: 'trade', orderWrite: false },
    { req: saxoRoutes.clientsMe(), group: 'port', orderWrite: false },
    { req: saxoRoutes.accountsMe(), group: 'port', orderWrite: false },
    { req: saxoRoutes.balancesMe('acct-1'), group: 'port', orderWrite: false },
    { req: saxoRoutes.positionsMe('acct-1'), group: 'port', orderWrite: false },
    { req: saxoRoutes.ordersMe({ accountKey: 'acct-1' }), group: 'port', orderWrite: false },
    { req: saxoRoutes.closedPositionsMe('acct-1'), group: 'port', orderWrite: false },
    { req: saxoRoutes.searchInstruments('AAPL', { accountKey: 'acct-1' }), group: 'ref', orderWrite: false },
    { req: saxoRoutes.instrumentDetails([211], 'acct-1'), group: 'ref', orderWrite: false },
    { req: saxoRoutes.instrumentDetail(211, 'acct-1'), group: 'ref', orderWrite: false },
    { req: saxoRoutes.charts(211, 'FiveMinutes', 1200), group: 'chart', orderWrite: false },
    { req: saxoRoutes.disclaimers({ disclaimerTokens: ['tok-1', 'tok-2'], context: 'ctx-1', uic: 211, accountKey: 'acct-1' }), group: 'dm', orderWrite: false },
    { req: saxoRoutes.balancesMe('cf400|abc+1/2=='), group: 'port', orderWrite: false },
    { req: { method: 'GET', path: '/port/v1/accounts/cf400|abc==' }, group: 'port', orderWrite: false },
    { req: saxoRoutes.orderActivities({ accountKey: 'acct-1', orderId: 101 }), group: 'cs', orderWrite: false },
  ];
  for (const c of cases) {
    assert.deepEqual(matchRoute(c.req, 'sim'), { group: c.group, orderWrite: c.orderWrite }, `${c.req.method} ${c.req.path}`);
    assert.deepEqual(matchRoute(c.req, 'live'), { group: c.group, orderWrite: c.orderWrite }, `${c.req.method} ${c.req.path}`);
    assert.equal(isOrderWrite(c.req), c.orderWrite);
  }
});

test('Spec allow-list: POST /dm/v2/disclaimers, >1200 chart count, non-Stock AssetType, and path traversal are refused', () => {
  assert.equal(matchRoute({ method: 'POST', path: '/dm/v2/disclaimers' }), null);
  assert.throws(() => saxoRoutes.charts(211, 'FiveMinutes', 1201), TypeError);
  assert.throws(() => saxoRoutes.charts(211, 'FiveMinutes', 0), TypeError);
  assert.equal(matchRoute({ method: 'GET', path: '/chart/v3/charts', query: { AssetType: 'Stock', Uic: '211', Horizon: '5', Count: '1201' } }), null);
  assert.equal(matchRoute({ method: 'GET', path: '/chart/v3/charts', query: { AssetType: 'FxSpot', Uic: '211', Horizon: '5', Count: '10' } }), null);
  assert.equal(matchRoute({ method: 'GET', path: '/trade/v1/infoprices/list', query: { AssetType: 'CfdOnStock', Uics: '211' } }), null);
  assert.equal(matchRoute({ method: 'DELETE', path: '/trade/v2/orders/12.5', query: { AccountKey: 'acct-1' } }), null);
  assert.equal(matchRoute({ method: 'GET', path: '/port/v1/clients/me/../orders/me' }), null);
  assert.equal(matchRoute({ method: 'GET', path: '/port/v1/clients%2Fme' }), null);
  assert.equal(matchRoute({ method: 'GET', path: '/port/v1/accounts/cf400|abc==' })?.group, 'port');
  assert.equal(matchRoute({ method: 'GET', path: '/port/v1/balances/me', query: { AccountKey: 'cf400|abc+1/2==' } })?.group, 'port');
  assert.equal(matchRoute({ method: 'PUT' as SaxoRequest['method'], path: '/trade/v2/orders' }), null);
});

const ALLOWED_SAMPLES: { req: SaxoRequest; group: string; orderWrite: boolean }[] = [
  { req: saxoRoutes.placeOrder(), group: 'trade', orderWrite: true },
  { req: saxoRoutes.editOrder(), group: 'trade', orderWrite: true },
  { req: saxoRoutes.cancelOrders([55], 'acct-1'), group: 'trade', orderWrite: true },
  { req: saxoRoutes.precheckOrder(), group: 'trade', orderWrite: false },
  { req: saxoRoutes.infoPrices([211], 'acct-1'), group: 'trade', orderWrite: false },
  { req: saxoRoutes.positionsMe('acct-1'), group: 'port', orderWrite: false },
  { req: saxoRoutes.ordersMe({ accountKey: 'acct-1' }), group: 'port', orderWrite: false },
  { req: saxoRoutes.instrumentDetail(211), group: 'ref', orderWrite: false },
  { req: saxoRoutes.charts(211, 'OneDay', 300), group: 'chart', orderWrite: false },
  { req: saxoRoutes.disclaimers({ disclaimerTokens: ['tok-211'], uic: 211 }), group: 'dm', orderWrite: false },
  { req: saxoRoutes.orderActivities({ accountKey: 'acct-1' }), group: 'cs', orderWrite: false },
];

test('Formal verification (property, seed 20261215, 2000 cases): only allowlisted Saxo routes pass', () => {
  const pick = random(20261215);
  let refused = 0;
  for (let i = 0; i < 2000; i++) {
    const sample = ALLOWED_SAMPLES[Math.floor(pick() * ALLOWED_SAMPLES.length)];
    let req: SaxoRequest = { ...sample.req, ...(sample.req.query ? { query: { ...sample.req.query } } : {}) };
    let expectAllow = true;
    if (pick() < 0.6) {
      expectAllow = false;
      const mode = Math.floor(pick() * 6);
      if (mode === 0) req = { ...req, path: `${req.path}/extra` };
      else if (mode === 1) req = { ...req, method: 'PUT' as SaxoRequest['method'] };
      else if (mode === 2) req = { ...req, path: req.path.replace(/\/v\d+\//, m => `${m}../`) };
      else if (mode === 3) req = { ...req, query: { ...(req.query ?? {}), unexpected: '1' } };
      else if (mode === 4) req = { ...req, path: '/dm/v2/disclaimers', method: 'POST' };
      else req = { method: 'GET', path: '/chart/v3/charts', query: { AssetType: 'Stock', Uic: '211', Horizon: '5', Count: '1201' } };
    }
    const res = matchRoute(req, pick() < 0.5 ? 'sim' : 'live');
    if (expectAllow) assert.deepEqual(res, { group: sample.group, orderWrite: sample.orderWrite });
    else { refused++; assert.equal(res, null); }
  }
  assert.ok(refused > 800);
});
