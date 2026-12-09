// Intent: the Real engine's goal names four rules to be checked by machine: no request crosses
// accounts; no Real order passes the caps (US$50 an order, US$250 open, 3 positions, London's 0.5%
// stamp duty counted); closes never touch positions the engine did not open; an unknown order is
// never resent. Each runs against the real code: the transport and route tables, the risk engine
// with the committed config/risk-real.json, the trading service, and the eToro broker, journal and
// Real guard. eToro answers are shaped as eToro's documentation shows them for the Real account.
// The review of this change asked that each check's inputs be the engine's own, that the cap check
// include buys sent but not yet settled, that the close check cover flatten, the drawdown halt and
// news exits apart, and that the resend check include late answers and restarts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { OpenOrder } from '../broker/adapter.ts';
import { createTransport } from '../broker/adapters/etoro/transport.ts';
import { createEtoroBroker } from '../broker/adapters/etoro/broker.ts';
import { routesFor, type Request } from '../broker/adapters/etoro/routes.ts';
import { etoroKey } from '../broker/adapters/etoro/venue.ts';
import { BrokerStatusError, NotSentError } from '../broker/errors.ts';
import { scriptedRequest, type Answer, type Sent } from '../broker/test-request.ts';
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
    // A Real engine started armed: unarmed, its transport refuses every order write as well.
    const send = createTransport({ request, environment, realOrdersArmed: environment === 'real' });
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


// Every broker call the Real engine makes goes through its own transport. Each method is called once
// with inputs of the shape the engine passes, over an armed Real transport answering 503, and the
// one request it writes is compared whole with the request eToro's documentation names for it.
const AAPL_ORDER: OpenOrder = { symbol: 'AAPL', instrument: etoroKey(1001), units: 0.1, limitRate: 238.5, stopLossRate: 220, takeProfitRate: 260 };
const REAL_BROKER_CALLS: { name: string; call: (broker: ReturnType<typeof createEtoroBroker>) => Promise<unknown>; request: string; body?: unknown }[] = [
  { name: 'portfolio', call: b => b.portfolio(), request: 'GET /api/v1/trading/info/real/pnl' },
  { name: 'eligibility', call: b => b.eligibility(['AAPL']), request: 'POST /api/v2/trading/info/eligibility', body: { symbols: ['AAPL'], currency: 'USD' } },
  { name: 'quoteCosts', call: b => b.quoteCosts!(AAPL_ORDER), request: 'POST /api/v2/trading/info/costs',
    body: { action: 'open', transaction: 'buy', instrumentId: 1001, settlementType: 'real', orderType: 'limitIOC', leverage: 1, units: 0.1, orderCurrency: 'usd', limitRate: 238.5, stopLossRate: 220, takeProfitRate: 260 } },
  { name: 'open', call: b => b.open(AAPL_ORDER, REQUEST_ID), request: 'POST /api/v2/trading/execution/orders',
    body: { action: 'open', transaction: 'buy', instrumentId: 1001, settlementType: 'real', orderType: 'limitIOC', leverage: 1, units: 0.1, limitRate: 238.5, orderCurrency: 'usd', stopLossRate: 220, takeProfitRate: 260, stopLossType: 'fixed' } },
  { name: 'lookupOpen', call: b => b.lookupOpen({ orderId: 13902598, instrument: etoroKey(1001), symbol: 'AAPL' }), request: 'GET /api/v2/trading/info/orders:lookup?orderId=13902598' },
  { name: 'cancel', call: b => b.cancel(13902598, REQUEST_ID), request: 'DELETE /api/v2/trading/execution/orders/13902598' },
  { name: 'close', call: b => b.close(3384520391, etoroKey(1001), REQUEST_ID), request: 'POST /api/v1/trading/execution/market-close-orders/positions/3384520391', body: { InstrumentId: 1001 } },
  { name: 'lookupClose', call: b => b.lookupClose(13904638), request: 'GET /api/v1/trading/info/real/close-orders/13904638' },
  { name: 'closedPositions', call: b => b.closedPositions('2026-12-01'), request: 'GET /api/v1/trading/info/trade/history?minDate=2026-12-01&page=1&pageSize=100' },
  { name: 'editStops', call: b => b.editStops(3384520391, { stopLossRate: 221 }, REQUEST_ID), request: 'PATCH /api/v2/trading/positions/3384520391', body: { stopLossRate: 221, stopLossType: 'fixed' } },
  { name: 'search', call: b => b.search('AAPL'),
    request: 'GET /api/v1/market-data/search?fields=instrumentId%2CinternalSymbolFull%2Cdisplayname%2CexchangeID%2CisCurrentlyTradable%2CcurrentRate&internalSymbolFull=AAPL' },
  { name: 'instruments', call: b => b.instruments([1001]), request: 'GET /api/v1/market-data/instruments?instrumentIds=1001' },
  { name: 'rates', call: b => b.rates([1001]), request: 'GET /api/v1/market-data/instruments/rates?instrumentIds=1001' },
  { name: 'candles', call: b => b.candles(1001, 'FiveMinutes', 300), request: 'GET /api/v1/market-data/instruments/1001/history/candles/desc/FiveMinutes/300' },
];

test('Formal verification (bounded, every method of the Real broker once over the armed Real transport): each Real broker call writes exactly its documented Real or market-data request', async () => {
  const { request, sent } = scriptedRequest(() => ({ status: 503, body: '{}' }));
  const broker = createEtoroBroker({ send: createTransport({ request, environment: 'real', realOrdersArmed: true }),
    vault: { read: async () => CREDENTIALS, write: async () => ({ app: 'example-public-key', user: 'example-write-private-key' }) }, environment: 'real' });
  const methods = Object.keys(broker).filter(key => typeof (broker as Record<string, unknown>)[key] === 'function').sort();
  // key and native turn eToro's ids into instrument keys and back, and write nothing.
  assert.deepEqual([...REAL_BROKER_CALLS.map(item => item.name), 'key', 'native'].sort(), methods, 'every method of the Real broker is called');
  assert.deepEqual([broker.key(1001), broker.native(etoroKey(1001)), sent.length], [etoroKey(1001), 1001, 0]);
  for (const item of REAL_BROKER_CALLS) {
    const before = sent.length;
    // The 503 is eToro's answer to a request that was written; any other failure means the call
    // never formed its request.
    await assert.rejects(item.call(broker), (error: unknown) => error instanceof BrokerStatusError && error.status === 503, item.name);
    const written = sent.slice(before);
    assert.deepEqual(written.map(entry => `${entry.method} ${entry.url.pathname}${entry.url.search}`), [item.request], item.name);
    assert.deepEqual(written[0].body === '' ? undefined : JSON.parse(written[0].body), item.body, `${item.name} body`);
    assert.ok(ownRoute('real', written[0].method, written[0].url.pathname) && !otherAccount('real', written[0].method, written[0].url.pathname), item.name);
  }
});

// ---------------------------------------------------------------------------------------------
// Rule 2: no Real order passes the caps - US$50 an order and US$250 open, London's 0.5% stamp duty
// included in both, and 3 positions - nor spends cash the account does not have after its unsettled
// orders and their stamp duty.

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

test(`Formal verification (property, seed ${SEED}, 600 runs of up to 6 buys sent through placeBuy, each sent buy left unsettled in the journal and unlisted by the account): no Real order passes the caps or the cash`, { timeout: 300_000 }, async t => {
  const next = random(SEED);
  const clock = { now: new Date('2026-12-04T15:00:00Z') };
  const { engine, real, risk, dir, keep } = realEngine(t, clock);
  // The committed config is the one under test; its caps are the goal's numbers.
  assert.deepEqual([real.maxOrderCents, real.maxOpenCents, risk.maxPositions], [5000, 25000, 3]);
  let orderSeq = 13_902_598;
  const broker = { open: async (_order: OpenOrder, _requestId: string, guard?: () => void) => { guard?.(); return { orderId: ++orderSeq }; } };
  let approved = 0, ukApproved = 0, afterUnsettled = 0, atOrderCap = 0, atOpenCap = 0, atCount = 0, atCash = 0;
  for (let run = 0; run < 600; run++) {
    const now = new Date(Date.parse('2026-12-04T15:00:00Z') + run * 86_400_000);
    const journal = keep(openJournal(join(dir, `orders-${run}.sqlite`), () => clock.now));
    const input: CheckInputs = inputs();
    input.plan!.date = now.toISOString().slice(0, 10);
    input.account.at = new Date(now.getTime() - 20_000).toISOString();
    input.stock.chartScreenedAt = new Date(now.getTime() - 120_000).toISOString();
    // The Real book's equity: its US$250 plus or minus what it made, and cash on the account from none to plenty.
    input.account.equityCents = between(next, 22_600, 30_000);
    input.account.cashCents = pick(next, [0, 2_000, between(next, 0, 30_000), 10_000_000]);
    input.account.positions = Array.from({ length: pick(next, [0, 1, 1, 2]) }, (_, i) => ({ positionId: 900 + i, instrument: etoroKey(2000 + i), symbol: `H${i}`, valueCents: between(next, 0, 13_000) }));
    clock.now = new Date(now.getTime() - 30_000);
    engine.restart(input.account.equityCents);
    clock.now = now;
    // The buys this run sent: unsettled in the journal, absent from the account snapshot.
    const unsettled: bigint[] = [];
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
      const listed = input.account.positions.map(p => BigInt(p.valueCents));
      const count = input.account.positions.length + unsettled.length;
      const placed = await engine.placeBuy(journal, broker, proposal, { account: input.account, stock: input.stock, plan: input.plan });
      if (!placed.verdict.approved) {
        if (/Real cap of|an order/.test(placed.verdict.reason)) atOrderCap++;
        if (/open cap/.test(placed.verdict.reason)) atOpenCap++;
        if (/positions/.test(placed.verdict.reason)) atCount++;
        if (/cash/.test(placed.verdict.reason)) atCash++;
        continue;
      }
      assert.equal(placed.intent?.state, 'accepted', `run ${run} step ${step}: the approved buy was sent`);
      approved++;
      if (uk) ukApproved++;
      if (unsettled.length > 0) afterUnsettled++;
      const clamps = JSON.stringify(placed.verdict.clamps);
      if (clamps.includes('a Real order')) atOrderCap++;
      if (clamps.includes('Real book open cap')) atOpenCap++;
      if (clamps.includes('cash left')) atCash++;
      const label = `run ${run} step ${step}: ${JSON.stringify({ proposal, order: placed.verdict.order, input, unsettled: unsettled.map(String) })}`;
      const cost = costCeil(placed.verdict.order, usd);
      const tax = uk ? UK_TAX_BPS : 0n;
      // Order cap with tax: cost x (1 + tax) <= US$50.
      assert.ok(cost * (10_000n + tax) <= BigInt(real.maxOrderCents) * 10_000n, `order cap: ${label}`);
      // Open cap: what is listed and what is unsettled, each at London's tax as the dearer case, plus
      // this buy with its own tax.
      const heldTaxed = [...listed, ...unsettled].reduce((sum, value) => sum + value * (10_000n + UK_TAX_BPS), 0n);
      assert.ok(heldTaxed + cost * (10_000n + tax) <= BigInt(real.maxOpenCents) * 10_000n, `open cap: ${label}`);
      assert.ok(count + 1 <= 3, `positions: ${label}`);
      // Cash: the unsettled buys and this one, each with its stamp duty, fit in the cash read.
      const unsettledTaxed = unsettled.reduce((sum, value) => sum + value * (10_000n + UK_TAX_BPS), 0n);
      assert.ok(unsettledTaxed + cost * (10_000n + tax) <= BigInt(input.account.cashCents) * 10_000n, `cash: ${label}`);
      unsettled.push(cost);
    }
  }
  assert.ok(approved > 400 && ukApproved > 120 && afterUnsettled > 150, `approved ${approved}, London ${ukApproved}, with unsettled buys before ${afterUnsettled}`);
  // Many buys were cut to the order cap or the cash, and many refused at three positions. The open
  // cap is met less: the shared gross cap of 100% of the book's equity usually stops a buy first.
  assert.ok(atOrderCap > 100 && atOpenCap > 5 && atCount > 40 && atCash > 40, `order cap ${atOrderCap}, open cap ${atOpenCap}, position count ${atCount}, cash ${atCash}`);
});

// ---------------------------------------------------------------------------------------------
// Rule 3: a Real engine values, limits and closes only positions its own journaled orders opened,
// whatever else the account holds; flatten, the drawdown halt and news exits each close only those.

const EXITS = ['flatten', 'drawdown', 'news'] as const;
const pairKey = (item: { positionId: number; instrument: string | null }) => `${item.positionId}@${item.instrument}`;

test(`Formal verification (property, seed ${SEED + 2}, 90 accounts of up to 8 holdings, 30 each closed by flatten, the drawdown halt and news exits, each close approved on the dashboard): a Real engine values and closes only positions it opened`, { timeout: 300_000 }, async t => {
  const next = random(SEED + 2);
  const counts = { ownClosed: { flatten: 0, drawdown: 0, news: 0 }, foreignListed: 0, ownNumberOtherStock: 0, valued: 0 };
  for (let run = 0; run < 90; run++) {
    const exit = EXITS[run % EXITS.length];
    const { dir, keep } = scratch(t, 'agent-trader-real-book-');
    // The drawdown runs hold 90 shares a position, US$77.96 each at 68.2p, so Vodafone falling to 20p
    // takes more than 10% of the book's US$250; the others hold 10.
    const units = exit === 'drawdown' ? 90 : 10;
    const state: StubState = { nowMs: LONDON_OPEN, positions: [], touched: [], cancelled: [], closes: [], units };
    const { journal, loopStore, build } = openRealService(dir, keep, state);
    // The engine's own Vodafone positions, one to three, filled at 68.2p.
    const owned = Array.from({ length: between(next, 1, 3) }, (_, i) => ({ positionId: 3_384_520_000 + run * 10 + i, instrument: VOD }));
    await journalOwned(journal, owned, units);
    // Holdings it did not open: other numbers on the same stock, one of its own numbers on another
    // instrument, other stocks, and holdings with no readable instrument.
    const foreign = Array.from({ length: between(next, 0, 5) }, (_, i) => {
      const kind = pick(next, ['same-stock', 'own-number-other-stock', 'other-stock', 'no-instrument'] as const);
      if (kind === 'own-number-other-stock') { counts.ownNumberOtherStock++; return { positionId: pick(next, owned).positionId, instrument: etoroKey(1001) }; }
      return { positionId: 4_000_000_000 + run * 10 + i, instrument: kind === 'same-stock' ? VOD : kind === 'other-stock' ? etoroKey(between(next, 1001, 1010)) : null };
    });
    // The account lists its holdings in any order, and an own position may already be gone.
    state.positions = [...owned.filter(() => next() < 0.85), ...foreign].sort(() => next() - 0.5);
    counts.foreignListed += foreign.length;
    const listedOwn = state.positions.filter(item => item.instrument === VOD && owned.some(own => own.positionId === item.positionId)).map(pairKey).sort();
    if (exit === 'news') for (const item of state.positions) loopStore.addPendingEarlyExit('2026-12-07', 'VOD.L', item.positionId, new Date(state.nowMs).toISOString());
    const service = build();
    try {
      await service.tick();
      // Valuation: the book the engine values is exactly its own listed positions.
      const valued = service.getState().account.positions.map(pairKey).sort();
      assert.deepEqual(valued, listedOwn, `run ${run}: valued ${valued}; own listed ${listedOwn}; listed ${JSON.stringify(state.positions)}`);
      counts.valued += valued.length;
      if (exit === 'flatten') service.setFlatten(true, 'test');
      if (exit === 'drawdown') state.price = 20;
      for (let tick = 0; tick < 4; tick++) {
        state.nowMs += 60_000;
        await service.tick();
        // A person approves each close the engine asks for; the next tick sends it.
        for (const request of service.getState().real!.approvals.filter(item => item.state === 'waiting')) {
          assert.equal(request.kind, 'close', `run ${run}: only closes are asked for`);
          assert.deepEqual(service.decideApproval(request.id, request.token!, true, 'dashboard'), { ok: true });
        }
      }
      // With no own position listed there is nothing to fall.
      if (exit === 'drawdown') assert.equal(service.getState().account.drawdownHalted, listedOwn.length > 0, `run ${run}: the fall halted the book`);
    } finally {
      await service.stop();
    }
    // Every close request named an own position with its own instrument.
    const ownPairs = new Set(owned.map(pairKey));
    for (const close of state.closes!) assert.ok(ownPairs.has(pairKey(close)), `run ${run} (${exit}): closed ${pairKey(close)}; own ${[...ownPairs]}, listed ${JSON.stringify(state.positions)}`);
    // Each own position still listed was closed, so the rule does not hold by closing nothing.
    assert.deepEqual([...new Set(state.closes!.map(pairKey))].sort(), listedOwn, `run ${run} (${exit}): closes`);
    counts.ownClosed[exit] += listedOwn.length;
  }
  assert.ok(counts.ownClosed.flatten > 25 && counts.ownClosed.drawdown > 25 && counts.ownClosed.news > 25 && counts.foreignListed > 120 && counts.ownNumberOtherStock > 25,
    JSON.stringify(counts));
});

// ---------------------------------------------------------------------------------------------
// Rule 4: a Real buy whose outcome is unknown is never sent again; a second buy of the same stock is
// written only after eToro said the first was refused, rejected or cancelled with nothing filled.
//
// The spec of the rule, kept apart from the code: each buy written may be live from the moment it is
// written. It stops being live only when the process that wrote it hears eToro refuse it (a 400), or a
// lookup of its own order number says rejected or cancelled. An answer can arrive late, after later
// steps; a restart closes the old process first, and an answer the old process was waiting for is
// then never heard. A lookup answered pending (statuses 1, 2, 6, 11 and 12), malformed, 503 or failed
// settles nothing. The replays after the property are the shortest orders that broke the rule with a
// safeguard removed, run on the Real broker, transport, journal, engine and guard.

const COSTS_OK = JSON.stringify({ instrumentId: 1001, costs: [{ costType: 'marketSpread', value: 0.02, currency: 'USD' }] });
type OpenAnswer = '200' | '503' | 'network-error' | '400';
type LookupAnswer = 'status 1' | 'status 2' | 'status 6' | 'status 11' | 'status 12' | 'rejected' | 'cancelled' | 'malformed' | '503' | 'network-error';
const OPEN_ANSWERS: OpenAnswer[] = ['200', '503', 'network-error', '400'];
const LOOKUP_ANSWERS: LookupAnswer[] = ['status 1', 'status 2', 'status 6', 'status 11', 'status 12', 'rejected', 'cancelled', 'malformed', '503', 'network-error'];
const ORDERS_PATH = '/api/v2/trading/execution/orders';

function lookupBody(answer: LookupAnswer, orderId: number): Answer {
  if (answer === '503') return { status: 503, body: '{}' };
  if (answer === 'network-error') return 'network-error';
  if (answer === 'malformed') return { status: 200, body: '{"orderId":' + orderId + '}' };
  const id = answer === 'rejected' ? 4 : answer === 'cancelled' ? 7 : Number(answer.split(' ')[1]);
  return { status: 200, body: JSON.stringify({ orderId, status: { id }, positionExecutions: [] }) };
}

// A stand-in for https.request like scriptedRequest, except that an order write may be held and
// answered later, or never when its process has gone.
function lateRequest(answer: (sent: Sent) => Answer | 'late') {
  const sent: Sent[] = [];
  const held: { deliver: (reply: Answer) => void; process: number }[] = [];
  let process = 0;
  const request = ((url: URL, options: { method: string; headers: Record<string, string> }, callback: (res: unknown) => void) => {
    const req = new EventEmitter() as EventEmitter & { end(body?: string): void; destroy(): void; destroyed: boolean };
    req.destroyed = false;
    req.destroy = () => { req.destroyed = true; };
    req.end = (body?: string) => {
      const entry = { url, method: options.method, headers: options.headers, body: body ?? '' };
      sent.push(entry);
      const deliver = (reply: Answer) => setImmediate(() => {
        if (req.destroyed || reply === 'hang') return;
        if (reply === 'network-error') { req.emit('error', new Error('ECONNRESET')); return; }
        const res = Object.assign(new PassThrough(), { statusCode: reply.status, headers: reply.headers ?? {} });
        callback(res);
        res.end(reply.body ?? '');
      });
      const reply = answer(entry);
      if (reply === 'late') held.push({ deliver, process }); else deliver(reply);
    };
    return req;
  }) as unknown as typeof import('node:https').request;
  return { request, sent, held, restart: () => { process++; }, get process() { return process; } };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

// The Real stack as an engine runs it, one process at a time, with the spec's state beside it.
function realStack(t: { after(fn: () => void): void }, run: number) {
  const clock = { now: new Date('2026-12-04T15:00:00Z') };
  const { engine, real, dir, keep } = realEngine(t, clock);
  const path = join(dir, 'orders.sqlite');
  let orderSeq = 13_902_598 + run * 100;
  let lookupAnswer: LookupAnswer = 'status 1';
  let nextAnswer: OpenAnswer | 'late' = '200';
  const late = lateRequest(entry => {
    if (entry.url.pathname === '/api/v2/trading/info/costs') return { status: 200, body: COSTS_OK };
    if (entry.url.pathname === ORDERS_PATH) return nextAnswer === 'late' ? 'late' : openReply(nextAnswer);
    if (entry.url.pathname === '/api/v2/trading/info/orders:lookup') return lookupBody(lookupAnswer, Number(entry.url.searchParams.get('orderId')));
    return { status: 503, body: '{}' };
  });
  function openReply(answer: OpenAnswer): Answer {
    if (answer === '200') return { status: 200, body: JSON.stringify({ orderId: ++orderSeq }) };
    if (answer === 'network-error') return 'network-error';
    return { status: Number(answer), body: '{}' };
  }
  // One engine process: its journal, store, broker and guard. A restart closes it and opens the next.
  const open = () => {
    const journal = openJournal(path, () => clock.now);
    const store = openRealStore(join(dir, 'real.sqlite'));
    const broker = createEtoroBroker({ send: createTransport({ request: late.request, environment: 'real', realOrdersArmed: true }),
      vault: { read: async () => CREDENTIALS, write: async () => ({ app: 'example-public-key', user: 'example-write-private-key' }) }, environment: 'real' });
    const guard = createRealGuard({ limits: real, buyTaxBps: { uk: 50, us: 0 }, store, journal, broker, now: () => clock.now, ordersArmed: true });
    return { journal, store, broker, guard, close: () => { journal.close(); store.close(); } };
  };
  let current = open();
  // Closed with the scratch folder's other files, before the folder is removed.
  keep({ close: () => current.close() });
  // The spec: whether a buy written may be live, and the order number its own process heard for it.
  const spec = { maybeLive: false, latestOrderId: null as number | null };
  const writes = () => late.sent.filter(item => item.url.pathname === ORDERS_PATH).length;

  async function buy(answer: OpenAnswer | 'late'): Promise<'sent' | 'held'> {
    nextAnswer = answer;
    const approval = current.store.openFor(clock.now, { kind: 'buy', instrument: etoroKey(1001) });
    if (!approval) {
      const made = current.store.request(clock.now, 600_000, { kind: 'buy', symbol: 'AAPL', instrument: etoroKey(1001), costCents: 5_000, units: 0.2, limitRate: 238.5 });
      if (made) current.store.decide(clock.now, made.approval.id, made.token, true, 'test');
    }
    const input = inputs();
    input.stock.quote!.at = new Date(clock.now.getTime() - 5_000).toISOString();
    input.account.at = new Date(clock.now.getTime() - 20_000).toISOString();
    input.account.equityCents = 25_000;
    input.account.cashCents = 25_000;
    const before = writes();
    const placing = engine.placeBuy(current.journal, current.broker, { ...AAPL_SMALL }, { account: input.account, stock: input.stock, plan: input.plan }, current.guard.beforeSend).catch(() => undefined);
    if (answer === 'late') {
      // Wait until the order is written and held, or the buy has ended without writing.
      let ended = false;
      void placing.then(() => { ended = true; });
      for (let i = 0; i < 200 && !ended && writes() === before; i++) await settle();
    } else {
      await placing;
    }
    const wrote = writes() - before;
    assert.ok(wrote <= 1, `one buy wrote ${wrote} orders`);
    clock.now = new Date(clock.now.getTime() + 61_000);
    if (wrote === 0) return 'held';
    if (answer === 'late') { spec.maybeLive = true; spec.latestOrderId = null; return 'sent'; }
    // A 400 is eToro refusing the order before it is made; every other answer may have reached it.
    spec.maybeLive = answer !== '400';
    spec.latestOrderId = answer === '200' ? orderSeq : null;
    return 'sent';
  }

  // Answers the oldest held write. Only the process that wrote it can hear the answer.
  async function answerHeld(answer: OpenAnswer): Promise<boolean> {
    const item = late.held.shift();
    if (!item) return false;
    const heard = item.process === late.process;
    const isLatest = late.held.length === 0;
    item.deliver(openReply(answer));
    for (let i = 0; i < 20; i++) await settle();
    if (heard && isLatest) {
      if (answer === '400') spec.maybeLive = false;
      if (answer === '200') spec.latestOrderId = orderSeq;
    }
    return heard;
  }

  async function lookup(answer: LookupAnswer) {
    lookupAnswer = answer;
    const before = late.sent.length;
    await current.journal.reconcile(current.broker);
    // Only eToro's answer about the latest order itself ends it.
    const askedLatest = spec.latestOrderId !== null && late.sent.slice(before).some(item => item.url.pathname === '/api/v2/trading/info/orders:lookup' && Number(item.url.searchParams.get('orderId')) === spec.latestOrderId);
    if (askedLatest && (answer === 'rejected' || answer === 'cancelled')) spec.maybeLive = false;
  }

  function restart() {
    current.close();
    late.restart();
    current = open();
  }

  return { buy, answerHeld, lookup, restart, spec, held: () => late.held.length };
}

test(`Formal verification (property, seed ${SEED + 3}, 400 sequences of up to 10 buys, late answers, lookups and restarts that close the old process, on the Real broker, transport, journal and guard): an unknown Real order is never resent`, { timeout: 300_000 }, async t => {
  const next = random(SEED + 3);
  let heldUnknown = 0, resentAfterNo = 0, lateHeard = 0, lateOrphaned = 0;
  for (let run = 0; run < 400; run++) {
    const stack = realStack(t, run);
    const trace: string[] = [];
    const steps = between(next, 1, 10);
    for (let step = 0; step < steps; step++) {
      const verb = pick(next, ['buy', 'buy', 'answer', 'lookup', 'restart'] as const);
      if (verb === 'restart') { stack.restart(); trace.push('restart'); continue; }
      if (verb === 'answer') {
        if (stack.held() === 0) continue;
        const answer = pick(next, OPEN_ANSWERS);
        trace.push(`late answer ${answer}`);
        if (await stack.answerHeld(answer)) lateHeard++; else lateOrphaned++;
        continue;
      }
      if (verb === 'lookup') {
        const answer = pick(next, LOOKUP_ANSWERS);
        trace.push(`lookup ${answer}`);
        await stack.lookup(answer);
        continue;
      }
      const answer = pick(next, [...OPEN_ANSWERS, 'late', 'late'] as const);
      const wasLive = stack.spec.maybeLive;
      const outcome = await stack.buy(answer);
      trace.push(`buy ${answer} ${outcome}`);
      if (outcome === 'sent') {
        assert.ok(!wasLive, `run ${run}: a buy was written while an earlier one may be live: ${trace.join(' > ')}`);
        if (trace.some(item => item.startsWith('lookup rejected') || item.startsWith('lookup cancelled') || item === 'late answer 400')) resentAfterNo++;
      } else if (wasLive) {
        heldUnknown++;
      }
    }
    // Answer whatever is still held, so no request outlives its run.
    while (stack.held() > 0) await stack.answerHeld('503');
  }
  assert.ok(heldUnknown > 100 && resentAfterNo > 5 && lateHeard > 20 && lateOrphaned > 5,
    `buys held while an order was unknown ${heldUnknown}, sent again after a no ${resentAfterNo}, late answers heard ${lateHeard}, late answers to a closed process ${lateOrphaned}`);
});

// The spec's shortest orders, replayed on the Real stack. "sent" or "held" is the spec's answer for
// that buy.
const REAL_REPLAYS: [string, string[]][] = [
  ['a 5xx answer keeps the stock locked', ['buy 503 sent', 'buy 200 held']],
  ['a buy still awaiting its answer keeps the stock locked', ['buy late sent', 'buy 200 held']],
  ['a late answer to a closed process is never heard, and the stock stays locked after the restart', ['buy late sent', 'restart', 'answer 200', 'buy 200 held', 'lookup rejected', 'buy 200 held']],
  ['a late refusal heard by its own process frees the stock', ['buy late sent', 'answer 400', 'buy 200 sent']],
  ['a late order number heard by its own process lets a lookup settle it', ['buy late sent', 'answer 200', 'lookup cancelled', 'buy 200 sent']],
  ['a restart after a lost answer keeps the stock locked', ['buy network-error sent', 'restart', 'lookup rejected', 'buy 200 held']],
  ['an order eToro reports pending as status 12 keeps the stock locked', ['buy 200 sent', 'lookup status 12', 'buy 200 held', 'lookup rejected', 'buy 200 sent']],
];

for (const [name, steps] of REAL_REPLAYS) {
  test(`Formal verification replay (spec, on the Real broker, transport, journal and guard): ${name}`, { timeout: 30_000 }, async t => {
    const stack = realStack(t, 0);
    for (const step of steps) {
      const [verb, a, b] = step.split(' ');
      if (verb === 'buy') assert.equal(await stack.buy(a as OpenAnswer | 'late'), b, step);
      else if (verb === 'answer') await stack.answerHeld(a as OpenAnswer);
      else if (verb === 'lookup') await stack.lookup(step.slice('lookup '.length) as LookupAnswer);
      else stack.restart();
    }
    while (stack.held() > 0) await stack.answerHeld('503');
  });
}

const AAPL_SMALL: Proposal = { side: 'buy', symbol: 'AAPL', instrument: etoroKey(1001), notionalCents: 4_000, limitRate: 238.5 };
