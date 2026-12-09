// Intent: the Real engine's goal names four rules to be checked by machine: no request crosses
// accounts; no Real order passes the caps (US$50 an order, US$250 open, 3 positions, London's 0.5%
// stamp duty counted); closes never touch positions the engine did not open; an unknown order is
// never resent. Each runs against the real code: the transport and route tables, the risk engine
// with the committed config/risk-real.json, the trading service, and the eToro broker, journal and
// Real guard. eToro answers are shaped as eToro's documentation shows them for the Real account.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OpenOrder } from '../broker/adapter.ts';
import { createTransport } from '../broker/adapters/etoro/transport.ts';
import { createEtoroBroker } from '../broker/adapters/etoro/broker.ts';
import { routesFor, type Request } from '../broker/adapters/etoro/routes.ts';
import { etoroKey } from '../broker/adapters/etoro/venue.ts';
import { NotSentError } from '../broker/errors.ts';
import { scriptedRequest, type Answer } from '../broker/test-request.ts';
import { ENVIRONMENTS, type Environment } from '../environment.ts';
import { openJournal } from '../orders/journal.ts';
import { openRiskStore } from '../risk/store.ts';
import { createRiskEngine } from '../risk/engine.ts';
import type { CheckInputs, Proposal } from '../risk/engine.ts';
import { inputs, random } from '../risk/test-inputs.ts';
import { DEFAULT_REAL_CONFIG_PATH, loadRealRiskConfig } from './config.ts';
import { openRealStore } from './store.ts';
import { createRealGuard } from './guard.ts';
import { LONDON_OPEN, VOD, journalOwned, openRealService, type StubState } from './test-service.ts';

const SEED = 20261209;
const pick = <T>(next: () => number, items: readonly T[]) => items[Math.floor(next() * items.length)];
const between = (next: () => number, low: number, high: number) => low + Math.floor(next() * (high - low + 1));

function scratch(t: { after(fn: () => void): void }, prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const open: { close(): void }[] = [];
  t.after(() => {
    for (const item of open.reverse()) { try { item.close(); } catch { /* already closed */ } }
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const keep = <T extends { close(): void }>(item: T) => { open.push(item); return item; };
  return { dir, keep };
}

// ---------------------------------------------------------------------------------------------
// Rule 1: every request an engine's transport lets reach the network is a route of its own account
// or a market-data route both accounts share.

// Each account's routes as eToro's documentation lists them (read 8 Dec 2026), typed here apart
// from routes.ts. Ids are written {id}.
const ACCOUNT_ROUTES: Record<Environment, readonly string[]> = {
  demo: [
    'GET /api/v1/trading/info/demo/pnl',
    'POST /api/v2/trading/info/demo/eligibility',
    'POST /api/v2/trading/execution/demo/orders',
    'GET /api/v2/trading/info/demo/orders:lookup',
    'DELETE /api/v2/trading/execution/demo/orders/{id}',
    'POST /api/v1/trading/execution/demo/market-close-orders/positions/{id}',
    'GET /api/v1/trading/info/demo/close-orders/{id}',
    'PATCH /api/v2/trading/demo/positions/{id}',
    'GET /api/v1/trading/info/trade/demo/history',
  ],
  real: [
    'GET /api/v1/trading/info/real/pnl',
    'POST /api/v2/trading/info/eligibility',
    'POST /api/v2/trading/info/costs',
    'POST /api/v2/trading/execution/orders',
    'GET /api/v2/trading/info/orders:lookup',
    'DELETE /api/v2/trading/execution/orders/{id}',
    'POST /api/v1/trading/execution/market-close-orders/positions/{id}',
    'GET /api/v1/trading/info/real/close-orders/{id}',
    'PATCH /api/v2/trading/positions/{id}',
    'GET /api/v1/trading/info/trade/history',
  ],
};
const isMarketData = (method: string, path: string) => method === 'GET' && path.startsWith('/api/v1/market-data/');
const routeOf = (method: string, path: string) => `${method} ${path.replace(/\/[1-9]\d*$/, '/{id}')}`;
const ownRoute = (environment: Environment, method: string, path: string) => isMarketData(method, path) || ACCOUNT_ROUTES[environment].includes(routeOf(method, path));
const otherAccount = (environment: Environment, method: string, path: string) =>
  ENVIRONMENTS.some(other => other !== environment && ACCOUNT_ROUTES[other].includes(routeOf(method, path)));

// Every request either route table builds, with the ids, dates and symbols an engine sends.
function builtRequests(): Request[] {
  const out: Request[] = [];
  for (const environment of ENVIRONMENTS) {
    const r = routesFor(environment);
    out.push(r.portfolio(), r.eligibility(), r.open(), r.openLookup(13902598), r.cancel(13902598), r.close(3384520391),
      r.closeLookup(13904638), r.editPosition(3384520391), r.tradeHistory('2026-12-01', 1, 50));
    if (r.costs) out.push(r.costs());
    out.push(r.search('AAPL', ['instrumentId']), r.instruments([1001, 7078]), r.rates([1001]), r.candles(1001, 'FiveMinutes', 300));
  }
  return out;
}

// Each path with one account segment put in at every place, and each account segment taken out:
// the near misses a wrong route would be.
function variants(path: string): string[] {
  const parts = path.split('/');
  const out = new Set([path]);
  for (let i = 1; i <= parts.length; i++) for (const word of ['demo', 'real']) out.add([...parts.slice(0, i), word, ...parts.slice(i)].join('/'));
  for (let i = 1; i < parts.length; i++) if (parts[i] === 'demo' || parts[i] === 'real') out.add([...parts.slice(0, i), ...parts.slice(i + 1)].join('/'));
  return [...out];
}

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
const CREDENTIALS = { app: 'example-public-key', user: 'example-private-key' };
const REQUEST_ID = '9558c3ac-554e-4474-a30d-179c8131c3a9';

test('Formal verification (bounded, every built route of both accounts with each of 5 methods and every one-segment account variant of its path, sent on each engine): no request crosses accounts', async () => {
  let cases = 0, sentOwn = 0, refusedOther = 0;
  for (const environment of ENVIRONMENTS) {
    const { request, sent } = scriptedRequest(() => ({ status: 200, body: '{}' }));
    const send = createTransport({ request, environment });
    for (const built of builtRequests()) {
      for (const path of variants(built.path)) {
        for (const method of METHODS) {
          cases++;
          const before = sent.length;
          let refused = false;
          try {
            await send({ method: method as Request['method'], path, query: built.query, credentials: CREDENTIALS, requestId: REQUEST_ID, body: method === 'GET' || method === 'DELETE' ? undefined : {} });
          } catch (error) {
            assert.ok(error instanceof NotSentError, `${environment} ${method} ${path}: ${error}`);
            refused = true;
          }
          const reached = sent.length > before;
          assert.equal(reached, !refused, `${environment} ${method} ${path}`);
          if (reached) {
            assert.ok(ownRoute(environment, method, path), `${environment} engine sent ${method} ${path}`);
            assert.ok(!otherAccount(environment, method, path), `${environment} engine sent the other account's ${method} ${path}`);
            sentOwn++;
          } else if (otherAccount(environment, method, path)) {
            refusedOther++;
          }
        }
      }
    }
    // The rule is not met by refusing everything: each engine sends every route its own table builds.
    const r = routesFor(environment);
    for (const own of [r.portfolio(), r.eligibility(), r.open(), r.openLookup(13902598), r.cancel(13902598), r.close(3384520391), r.closeLookup(13904638), r.editPosition(3384520391), r.tradeHistory('2026-12-01', 1, 50)]) {
      const before = sent.length;
      await send({ ...own, credentials: CREDENTIALS, requestId: REQUEST_ID, body: own.method === 'GET' || own.method === 'DELETE' ? undefined : {} });
      assert.equal(sent.length, before + 1, `${environment} engine sends its own ${own.method} ${own.path}`);
    }
  }
  assert.ok(cases > 3000 && sentOwn > 30 && refusedOther >= 2 * 9, `cases ${cases}, sent ${sentOwn}, other account refused ${refusedOther}`);
});

// Every broker call the Real engine makes goes through its own transport; each request it writes is
// a Real or market-data route.
test('Formal verification (bounded, every method of the Real broker once over the Real transport): no Real broker call reaches a Demo route', async () => {
  const { request, sent } = scriptedRequest(() => ({ status: 503, body: '{}' }));
  const broker = createEtoroBroker({ send: createTransport({ request, environment: 'real' }), vault: { read: async () => CREDENTIALS, write: async () => ({ app: 'example-public-key', user: 'example-write-private-key' }) }, environment: 'real' });
  const aapl = etoroKey(1001);
  const order: OpenOrder = { symbol: 'AAPL', instrument: aapl, units: 0.1, limitRate: 238.5, stopLossRate: 220, takeProfitRate: 260 };
  const calls: (() => Promise<unknown>)[] = [
    () => broker.portfolio(), () => broker.eligibility(['AAPL']), () => broker.quoteCosts!(order), () => broker.open(order, REQUEST_ID),
    () => broker.lookupOpen({ orderId: 13902598, instrument: aapl, symbol: 'AAPL' }), () => broker.cancel(13902598, REQUEST_ID),
    () => broker.close(3384520391, aapl, REQUEST_ID), () => broker.lookupClose({ orderId: 13904638, positionId: 3384520391, instrument: aapl } as never),
    () => broker.closedPositions('2026-12-01T00:00:00Z'), () => broker.editStops(3384520391, { stopLossRate: 221 }, REQUEST_ID),
    () => broker.search('AAPL'), () => broker.instruments([1001]), () => broker.rates([1001]), () => broker.candles(1001, 'FiveMinutes', 300),
  ];
  for (const call of calls) await call().catch(() => undefined);
  assert.ok(sent.length >= 12, `requests written ${sent.length}`);
  for (const item of sent) {
    assert.ok(ownRoute('real', item.method, item.url.pathname), `Real broker wrote ${item.method} ${item.url.pathname}`);
    assert.ok(!otherAccount('real', item.method, item.url.pathname), `Real broker wrote Demo's ${item.method} ${item.url.pathname}`);
  }
  // The close body is spelled as the Real route's documentation spells it.
  const close = sent.find(item => item.url.pathname.includes('market-close-orders'))!;
  assert.deepEqual(JSON.parse(close.body), { InstrumentId: 1001 });
});

// ---------------------------------------------------------------------------------------------
// Rule 2: no Real order passes the caps - US$50 an order and US$250 open, London's 0.5% stamp duty
// included in both, and 3 positions.

const UK_TAX_BPS = 50n;
// What an order costs in US cents from its own units, limit and dollar rate: units have 6 decimal
// places, prices 4 and rates 10, so the product is cents x 10^18, rounded up.
function costCeil(order: { units: number; limitRate: number }, usdPerQuoteUnit: number): bigint {
  const product = BigInt(Math.round(order.units * 1e6)) * BigInt(Math.round(order.limitRate * 1e4)) * BigInt(Math.round(usdPerQuoteUnit * 1e10));
  const scale = 10n ** 18n;
  return (product + scale - 1n) / scale;
}

function realEngine(t: { after(fn: () => void): void }, clock: { now: Date }) {
  const { dir, keep } = scratch(t, 'agent-trader-real-caps-');
  const { risk, real } = loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH);
  const store = keep(openRiskStore(join(dir, 'risk.sqlite')));
  const engine = createRiskEngine({ config: risk, store, haltFile: join(dir, 'HALT'), now: () => clock.now,
    real: { maxOrderCents: real.maxOrderCents, maxOpenCents: real.maxOpenCents, dayLossPauseCents: real.dayLossPauseCents, buyTaxBps: { uk: 50, us: 0 } } });
  return { engine, risk, real, dir, keep };
}

test(`Formal verification (property, seed ${SEED}, 1500 runs of up to 6 buys): no Real order passes the caps`, t => {
  const next = random(SEED);
  const clock = { now: new Date('2026-12-04T15:00:00Z') };
  const { engine, real, risk } = realEngine(t, clock);
  // The committed config is the one under test; its caps are the goal's numbers.
  assert.deepEqual([real.maxOrderCents, real.maxOpenCents, risk.maxPositions], [5000, 25000, 3]);
  let approved = 0, ukApproved = 0, atOrderCap = 0, atOpenCap = 0, atCount = 0;
  for (let run = 0; run < 1500; run++) {
    const now = new Date(Date.parse('2026-12-04T15:00:00Z') + run * 86_400_000);
    const input: CheckInputs = inputs();
    input.plan!.date = now.toISOString().slice(0, 10);
    input.account.at = new Date(now.getTime() - 20_000).toISOString();
    input.stock.chartScreenedAt = new Date(now.getTime() - 120_000).toISOString();
    // The Real book's equity: its US$250 plus or minus what it made, and cash on the account from none to plenty.
    input.account.equityCents = between(next, 22_600, 30_000);
    input.account.cashCents = pick(next, [0, 2_000, between(next, 0, 30_000), 10_000_000]);
    input.account.positions = Array.from({ length: pick(next, [0, 1, 1, 2, 2, 3]) }, (_, i) => ({ positionId: 900 + i, instrument: etoroKey(2000 + i), symbol: `H${i}`, valueCents: between(next, 0, 13_000) }));
    input.pending = [];
    clock.now = new Date(now.getTime() - 30_000);
    engine.restart(input.account.equityCents);
    clock.now = now;
    for (let step = 0; step < 6; step++) {
      const uk = next() < 0.4;
      const id = between(next, 1001, 1012);
      const instrument = etoroKey(id);
      const symbol = uk ? `S${id}.L` : `S${id}`;
      // London stocks are quoted in pence, a pound at US$1.05 to US$1.45; US prices up to US$4,500.
      const usd = uk ? Number((0.0105 + next() * 0.004).toFixed(6)) : 1;
      const limitRate = Number((pick(next, [1.2, 18, 72.4, 238.5, 410, 1200, 4500]) * (0.6 + next())).toFixed(between(next, 0, 4))) || 1;
      input.plan!.market = uk ? 'uk' : 'us';
      input.plan!.ratings[symbol] = 'Buy';
      input.stock = { ...input.stock, symbol, instrument, usdPerQuoteUnit: usd,
        quote: { instrument, ask: Number((limitRate * (0.995 + next() * 0.01)).toFixed(4)), bid: limitRate * 0.99, at: new Date(now.getTime() - 5_000).toISOString() },
        eligibility: { instrument, minimumCents: pick(next, [0, 1000]), maxUnits: pick(next, [1, 10_000]), fractionalUnits: next() < 0.8 } };
      const proposal: Proposal = { side: 'buy', symbol, instrument, limitRate, notionalCents: pick(next, [1, 1000, 4975, 4976, 5000, 5001, between(next, 1, 1_000_000)]) };
      const held = [...input.account.positions.map(p => BigInt(p.valueCents)), ...input.pending.map(p => BigInt(p.notionalCents))];
      const count = input.account.positions.length + input.pending.length;
      const verdict = engine.check(proposal, input);
      if (!verdict.approved) {
        if (/Real cap of|an order/.test(verdict.reason)) atOrderCap++;
        if (/open cap/.test(verdict.reason)) atOpenCap++;
        if (/positions/.test(verdict.reason)) atCount++;
        continue;
      }
      approved++;
      if (uk) ukApproved++;
      const clamps = JSON.stringify(verdict.clamps);
      if (clamps.includes('a Real order')) atOrderCap++;
      if (clamps.includes('Real book open cap')) atOpenCap++;
      const label = `run ${run} step ${step}: ${JSON.stringify({ proposal, order: verdict.order, input })}`;
      const cost = costCeil(verdict.order, usd);
      const tax = uk ? UK_TAX_BPS : 0n;
      // Order cap with tax: cost x (1 + tax) <= US$50.
      assert.ok(cost * (10_000n + tax) <= BigInt(real.maxOrderCents) * 10_000n, `order cap: ${label}`);
      // Open cap: what is held, each at London's tax as the dearer case, plus this buy with its own tax.
      const heldTaxed = held.reduce((sum, value) => sum + value * (10_000n + UK_TAX_BPS), 0n);
      assert.ok(heldTaxed + cost * (10_000n + tax) <= BigInt(real.maxOpenCents) * 10_000n, `open cap: ${label}`);
      assert.ok(count + 1 <= 3, `positions: ${label}`);
      input.account.positions.push({ positionId: 10_000 + step, instrument, symbol, valueCents: Number(cost) });
      input.account.cashCents -= Number(cost);
    }
  }
  assert.ok(approved > 1000 && ukApproved > 300, `approved ${approved}, London ${ukApproved}`);
  // Many buys were cut to the order cap and many refused at three positions. The open cap is met less:
  // the shared gross cap of 100% of the book's equity usually stops a buy first.
  assert.ok(atOrderCap > 300 && atOpenCap > 20 && atCount > 100, `order cap ${atOrderCap}, open cap ${atOpenCap}, position count ${atCount}`);
});

// ---------------------------------------------------------------------------------------------
// Rule 3: a Real engine's closes, cancels and stop edits touch only positions its own journaled
// orders opened, whatever else the account holds.

test(`Formal verification (property, seed ${SEED + 2}, 60 accounts of up to 8 holdings, flatten and early exits on every one): a Real engine closes only positions it opened`, { timeout: 120_000 }, async t => {
  const next = random(SEED + 2);
  let ownClosed = 0, foreignListed = 0;
  for (let run = 0; run < 60; run++) {
    const { dir, keep } = scratch(t, 'agent-trader-real-book-');
    const state: StubState = { nowMs: LONDON_OPEN, positions: [], touched: [], cancelled: [] };
    const { journal, loopStore, build } = openRealService(dir, keep, state);
    // The engine's own Vodafone positions, one to three.
    const owned = Array.from({ length: between(next, 1, 3) }, (_, i) => ({ positionId: 3_384_520_000 + run * 10 + i, instrument: VOD }));
    await journalOwned(journal, owned);
    // Holdings it did not open: other numbers on the same stock, its own numbers on another
    // instrument, other stocks, and holdings with no readable instrument.
    const foreign = Array.from({ length: between(next, 0, 5) }, (_, i) => {
      const kind = pick(next, ['same-stock', 'own-number-other-stock', 'other-stock', 'no-instrument'] as const);
      if (kind === 'own-number-other-stock') return { positionId: owned[0].positionId + 5 + i, instrument: etoroKey(1001) };
      return { positionId: 4_000_000_000 + run * 10 + i, instrument: kind === 'same-stock' ? VOD : kind === 'other-stock' ? etoroKey(between(next, 1001, 1010)) : null };
    });
    // The account lists its holdings in any order, and an own position may already be gone.
    state.positions = [...owned.filter(() => next() < 0.85), ...foreign].sort(() => next() - 0.5);
    foreignListed += foreign.length;
    for (const item of state.positions) loopStore.addPendingEarlyExit('2026-12-07', 'VOD.L', item.positionId, new Date(state.nowMs).toISOString());
    const service = build();
    try {
      service.setFlatten(true, 'test');
      for (let tick = 0; tick < 2; tick++) { await service.tick(); state.nowMs += 60_000; }
    } finally {
      await service.stop();
    }
    const ownIds = new Set(owned.map(item => item.positionId));
    for (const id of state.touched) assert.ok(ownIds.has(id), `run ${run}: touched position ${id}; own ${[...ownIds]}, listed ${JSON.stringify(state.positions)}`);
    // Flatten closed each own position still listed, so the rule does not hold by closing nothing.
    const listedOwn = state.positions.filter(item => ownIds.has(item.positionId) && item.instrument === VOD).map(item => item.positionId);
    for (const id of listedOwn) assert.ok(state.touched.includes(id), `run ${run}: own position ${id} not closed`);
    ownClosed += listedOwn.length;
  }
  assert.ok(ownClosed > 60 && foreignListed > 100, `own closed ${ownClosed}, foreign listed ${foreignListed}`);
});

// ---------------------------------------------------------------------------------------------
// Rule 4: a Real buy whose outcome is unknown is never sent again; a second buy of the same stock
// is written only after eToro said the first was refused, rejected or cancelled with nothing filled.

const COSTS_OK = JSON.stringify({ instrumentId: 1001, costs: [{ costType: 'marketSpread', value: 0.02, currency: 'USD' }] });
type OpenAnswer = '200' | '503' | 'network-error' | '400';
type LookupAnswer = 'status 1' | 'status 2' | 'status 6' | 'status 11' | 'status 12' | 'rejected' | 'cancelled' | 'malformed' | '503' | 'network-error';
const OPEN_ANSWERS: OpenAnswer[] = ['200', '503', 'network-error', '400'];
const LOOKUP_ANSWERS: LookupAnswer[] = ['status 1', 'status 2', 'status 6', 'status 11', 'status 12', 'rejected', 'cancelled', 'malformed', '503', 'network-error'];

function lookupBody(answer: LookupAnswer, orderId: number): Answer {
  if (answer === '503') return { status: 503, body: '{}' };
  if (answer === 'network-error') return 'network-error';
  if (answer === 'malformed') return { status: 200, body: '{"orderId":' + orderId + '}' };
  const id = answer === 'rejected' ? 4 : answer === 'cancelled' ? 7 : Number(answer.split(' ')[1]);
  return { status: 200, body: JSON.stringify({ orderId, status: { id }, positionExecutions: [] }) };
}

test(`Formal verification (property, seed ${SEED + 3}, 400 sequences of up to 10 buys, lookups and restarts on the Real broker, transport, journal and guard): an unknown Real order is never resent`, { timeout: 120_000 }, async t => {
  const next = random(SEED + 3);
  let resentAfterNo = 0, heldUnknown = 0;
  for (let run = 0; run < 400; run++) {
    const clock = { now: new Date('2026-12-04T15:00:00Z') };
    const { engine, real, dir, keep } = realEngine(t, clock);
    const store = keep(openRealStore(join(dir, 'real.sqlite')));
    const path = join(dir, 'orders.sqlite');
    let journal = keep(openJournal(path, () => clock.now));
    let orderSeq = 13_902_598 + run * 100;
    let openAnswer: OpenAnswer = '200';
    let lookupAnswer: LookupAnswer = 'status 1';
    const { request, sent } = scriptedRequest(sentItem => {
      if (sentItem.url.pathname === '/api/v2/trading/info/costs') return { status: 200, body: COSTS_OK };
      if (sentItem.url.pathname === '/api/v2/trading/execution/orders') {
        if (openAnswer === '200') return { status: 200, body: JSON.stringify({ orderId: ++orderSeq }) };
        if (openAnswer === 'network-error') return 'network-error';
        return { status: Number(openAnswer), body: '{}' };
      }
      if (sentItem.url.pathname === '/api/v2/trading/info/orders:lookup') return lookupBody(lookupAnswer, Number(sentItem.url.searchParams.get('orderId')));
      return { status: 503, body: '{}' };
    });
    const broker = createEtoroBroker({ send: createTransport({ request, environment: 'real' }), vault: { read: async () => CREDENTIALS, write: async () => ({ app: 'example-public-key', user: 'example-write-private-key' }) }, environment: 'real' });
    const guard = createRealGuard({ limits: real, buyTaxBps: { uk: 50, us: 0 }, store, journal: { opensSince: (...args) => journal.opensSince(...args) }, broker, now: () => clock.now });
    // The spec's own state: whether the latest buy sent may have reached eToro with no answer that
    // it was refused or ended unfilled.
    let maybeLive = false;
    let latestOrderId: number | null = null;
    const steps = between(next, 1, 10);
    const trace: string[] = [];
    for (let step = 0; step < steps; step++) {
      const verb = pick(next, ['buy', 'buy', 'lookup', 'restart'] as const);
      if (verb === 'restart') { journal = keep(openJournal(path, () => clock.now)); trace.push('restart'); continue; }
      if (verb === 'lookup') {
        lookupAnswer = pick(next, LOOKUP_ANSWERS);
        trace.push(`lookup ${lookupAnswer}`);
        const before = sent.length;
        await journal.reconcile(broker);
        // Only eToro's answer about the latest order itself ends it.
        const askedLatest = latestOrderId !== null && sent.slice(before).some(item => item.url.pathname === '/api/v2/trading/info/orders:lookup' && Number(item.url.searchParams.get('orderId')) === latestOrderId);
        if (askedLatest && (lookupAnswer === 'rejected' || lookupAnswer === 'cancelled')) maybeLive = false;
        continue;
      }
      openAnswer = pick(next, OPEN_ANSWERS);
      trace.push(`buy answered ${openAnswer}`);
      const approval = store.openFor(clock.now, etoroKey(1001));
      if (!approval) {
        const made = store.request(clock.now, 600_000, { symbol: 'AAPL', instrument: etoroKey(1001), costCents: 5_000, units: 0.2, limitRate: 238.5 });
        if (made) store.decide(clock.now, made.approval.id, made.token, true, 'test');
      }
      const input = inputs();
      input.stock.quote!.at = new Date(clock.now.getTime() - 5_000).toISOString();
      input.account.at = new Date(clock.now.getTime() - 20_000).toISOString();
      input.account.equityCents = 25_000;
      input.account.cashCents = 25_000;
      const before = sent.filter(item => item.url.pathname === '/api/v2/trading/execution/orders').length;
      await engine.placeBuy(journal, broker, { ...AAPL_SMALL }, { account: input.account, stock: input.stock, plan: input.plan }, guard.beforeSend).catch(() => undefined);
      const wrote = sent.filter(item => item.url.pathname === '/api/v2/trading/execution/orders').length - before;
      assert.ok(wrote <= 1, `run ${run}: one buy wrote ${wrote} orders`);
      if (wrote === 1) {
        assert.ok(!maybeLive, `run ${run}: a buy was written while an earlier one may be live: ${trace.join(' > ')}`);
        if (trace.some(item => item.startsWith('lookup rejected') || item.startsWith('lookup cancelled'))) resentAfterNo++;
        // A 400 is eToro refusing the order before it is made; every other answer may have reached it.
        maybeLive = openAnswer !== '400';
        latestOrderId = openAnswer === '200' ? orderSeq : null;
      } else if (maybeLive) {
        heldUnknown++;
      }
      clock.now = new Date(clock.now.getTime() + 61_000);
    }
  }
  assert.ok(heldUnknown > 100, `buys held while an order was unknown ${heldUnknown}, sent again after a no ${resentAfterNo}`);
});

const AAPL_SMALL: Proposal = { side: 'buy', symbol: 'AAPL', instrument: etoroKey(1001), notionalCents: 4_000, limitRate: 238.5 };
