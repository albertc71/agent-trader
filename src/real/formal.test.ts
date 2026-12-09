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
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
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
import { HOLD_BEFORE_OWN_CLOSE_MS, ORDER_GAP_MS } from '../risk/brakes.ts';
import { openRiskStore } from '../risk/store.ts';
import { createRiskEngine } from '../risk/engine.ts';
import type { CheckInputs, Proposal } from '../risk/engine.ts';
import { inputs, random } from '../risk/test-inputs.ts';
import { DEFAULT_REAL_CONFIG_PATH, loadRealRiskConfig } from './config.ts';
import { openRealStore } from './store.ts';
import { boundApproval, createRealGuard } from './guard.ts';
import { EVERY_CHECK_DECISION } from '../loop/service.ts';
import { LONDON_OPEN, PENCE_RATE, VOD, journalOwned, openRealService, type StubState } from './test-service.ts';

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
  const methods = Object.keys(broker).filter(key => typeof (broker as unknown as Record<string, unknown>)[key] === 'function').sort();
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
    // A news exit is the app's own ordinary close, which the churn brakes hold for an hour after the
    // buy filled at the London open and an hour after the last order of the stock; the news runs start
    // an hour after the fills, and each close sent moves the clock past the hour before the next.
    const state: StubState = { nowMs: exit === 'news' ? LONDON_OPEN + HOLD_BEFORE_OWN_CLOSE_MS + 60_000 : LONDON_OPEN, positions: [], touched: [], cancelled: [], closes: [], units };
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
    // The account lists its holdings in any order, and an own position may already be gone, closed at
    // its buying price by a close the journal recorded, so the journal and the account agree.
    state.positions = [...owned.filter(() => next() < 0.85), ...foreign].sort(() => next() - 0.5);
    for (const [i, gone] of owned.filter(own => !state.positions.includes(own)).entries()) {
      await journal.submitClose({ close: async () => ({ orderId: 13_961_000 + i }) }, gone.positionId, VOD);
      await journal.reconcile({ lookupOpen: async () => ({ state: 'pending' }), closedPositions: async () => [], portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [] }),
        lookupClose: async () => ({ state: 'filled', positionId: gone.positionId, remainingUnits: 0,
          fill: { price: 68.2, units, at: new Date(LONDON_OPEN).toISOString(), conversionRate: PENCE_RATE, feesUsd: 0 } }) } as never);
    }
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
      let sentBefore = state.closes!.length;
      for (let tick = 0; tick < (exit === 'news' ? 8 : 4); tick++) {
        state.nowMs += exit === 'news' && state.closes!.length > sentBefore ? ORDER_GAP_MS + 60_000 : 60_000;
        sentBefore = state.closes!.length;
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

// Rule 3 at its edge: a book whose closed trades lost more than its US$250 stake is still valued,
// so the drawdown halt still closes the position it holds. Four earlier 90-share Vodafone trades
// bought at 68.2p closed at 1p, each losing about US$77; the fifth position is still open.
test('Formal verification (rule 3 at its edge): a book whose closed trades lost more than its stake still closes its last own position on the drawdown halt', { timeout: 60_000 }, async t => {
  const { dir, keep } = scratch(t, 'agent-trader-real-floor-');
  const owned = Array.from({ length: 5 }, (_, i) => ({ positionId: 3_384_530_000 + i, instrument: VOD }));
  const state: StubState = { nowMs: LONDON_OPEN, positions: [...owned], touched: [], cancelled: [], closes: [], units: 90 };
  const { journal, build } = openRealService(dir, keep, state);
  await journalOwned(journal, owned, 90);
  const service = build();
  try {
    await service.tick();
    assert.ok(service.getState().account.equityCents! > 24_000, 'the book starts near its stake');
    const lost = owned.slice(0, 4);
    for (const [i, item] of lost.entries()) await journal.submitClose({ close: async () => ({ orderId: 13_990_000 + i }) }, item.positionId, VOD);
    await journal.reconcile({ lookupOpen: async () => ({ state: 'pending' }), portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [] }), closedPositions: async () => [],
      lookupClose: async (orderId: number) => ({ state: 'filled', positionId: lost[orderId - 13_990_000].positionId, remainingUnits: 0,
        fill: { price: 1, units: 90, at: new Date(state.nowMs).toISOString(), conversionRate: PENCE_RATE, feesUsd: 0 } }) } as never);
    assert.ok(journal.realizedPnlCents()! < -25_000, `realized ${journal.realizedPnlCents()}`);
    state.positions = owned.slice(4);
    for (let tick = 0; tick < 3; tick++) {
      state.nowMs += 60_000;
      await service.tick();
      for (const request of service.getState().real!.approvals.filter(item => item.state === 'waiting')) service.decideApproval(request.id, request.token!, true, 'dashboard');
    }
    assert.equal(service.getState().account.drawdownHalted, true);
    assert.deepEqual(state.closes!.map(pairKey), [pairKey(owned[4])]);
  } finally {
    await service.stop();
  }
});

// ---------------------------------------------------------------------------------------------
// Rule 4: a Real order whose outcome is unknown is never sent again; a second buy of the same stock,
// or a second close of the same position, is written only after eToro said the first was refused,
// rejected or cancelled with nothing filled.
//
// The spec of the rule extends the journal's written spec (src/orders/journal.test.ts) and its
// replays through the risk engine (src/risk/formal.test.ts) - two subjects, late answers, restarts,
// lookups - to the Real stack: a buy subject S and a close subject P. Each order written may be live
// from the moment it is written. It stops being live only when the process that wrote it hears eToro
// refuse it (a 400), or, for a buy, a lookup of its own order number says rejected or cancelled. An
// answer can arrive late, after later steps. A restart stops the old process: its waiting requests
// end with it, so an answer it was waiting for is never delivered, and it writes nothing more; the
// next process opens a new engine, journal and guard on the same files. A lookup answered pending
// (statuses 1, 2, 6, 11 and 12), malformed, 503 or failed settles nothing, and in this stack no
// close lookup answers. The replays after the property are the shortest orders that broke the rule
// with a safeguard removed, run on the Real broker, transport, journal, engine and guard.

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
// answered later. Each engine process gets its own request function, stamped with that process when
// it opens, so a write is put down to the process that actually sent it. A restart ends the old
// process: its held requests are destroyed with it, so an answer to one is never delivered.
function lateRequest(answer: (sent: Sent & { process: number }) => Answer | 'late') {
  const sent: (Sent & { process: number })[] = [];
  const held: { deliver: (reply: Answer) => void; process: number; destroy: () => void }[] = [];
  let process = 0;
  let delivered = 0;
  const requestFor = (sender: number) => ((url: URL, options: { method: string; headers: Record<string, string> }, callback: (res: unknown) => void) => {
    const req = new EventEmitter() as EventEmitter & { end(body?: string): void; destroy(): void; destroyed: boolean };
    req.destroyed = false;
    req.destroy = () => { req.destroyed = true; };
    req.end = (body?: string) => {
      const entry = { url, method: options.method, headers: options.headers, body: body ?? '', process: sender };
      sent.push(entry);
      const deliver = (reply: Answer) => setImmediate(() => {
        if (req.destroyed || reply === 'hang') return;
        delivered++;
        if (reply === 'network-error') { req.emit('error', new Error('ECONNRESET')); return; }
        const res = Object.assign(new PassThrough(), { statusCode: reply.status, headers: reply.headers ?? {} });
        callback(res);
        res.end(reply.body ?? '');
      });
      const reply = answer(entry);
      if (reply === 'late') held.push({ deliver, process: sender, destroy: () => req.destroy() }); else deliver(reply);
    };
    return req;
  }) as unknown as typeof import('node:https').request;
  return {
    requestFor, sent, held,
    restart: () => { for (const item of held) if (item.process === process) item.destroy(); process++; },
    get process() { return process; },
    get delivered() { return delivered; },
  };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

// S is the AAPL buy, P the close of a held NVDA position.
type Subject = 'S' | 'P';
const NVDA_POSITION = { positionId: 3_384_520_391, instrument: etoroKey(1137), symbol: 'NVDA', valueCents: 4_000 };
const CLOSE_PATH = `/api/v1/trading/execution/market-close-orders/positions/${NVDA_POSITION.positionId}`;

// The Real stack as an engine runs it, one process at a time - its risk engine and store, journal,
// approvals store, broker and guard - with the spec's state beside it.
function realStack(t: { after(fn: () => void): void }, run: number) {
  const clock = { now: new Date('2026-12-04T15:00:00Z') };
  const { dir, keep } = scratch(t, 'agent-trader-real-resend-');
  const { risk, real } = loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH);
  let orderSeq = 13_902_598 + run * 100;
  let lookupAnswer: LookupAnswer = 'status 1';
  const nextAnswer: Record<Subject, OpenAnswer | 'late'> = { S: '200', P: '200' };
  const late = lateRequest(entry => {
    if (entry.url.pathname === '/api/v2/trading/info/costs') return { status: 200, body: COSTS_OK };
    if (entry.url.pathname === ORDERS_PATH) return nextAnswer.S === 'late' ? 'late' : orderReply('S', nextAnswer.S);
    if (entry.url.pathname === CLOSE_PATH) return nextAnswer.P === 'late' ? 'late' : orderReply('P', nextAnswer.P);
    if (entry.url.pathname === '/api/v2/trading/info/orders:lookup') return lookupBody(lookupAnswer, Number(entry.url.searchParams.get('orderId')));
    // Close lookups and the portfolio answer 503: in this stack only a heard 400 ends a close.
    return { status: 503, body: '{}' };
  });
  function orderReply(subject: Subject, answer: OpenAnswer): Answer {
    if (answer === '200') return { status: 200, body: JSON.stringify(subject === 'S' ? { orderId: ++orderSeq } : { orderForClose: { orderID: ++orderSeq } }) };
    if (answer === 'network-error') return 'network-error';
    return { status: Number(answer), body: '{}' };
  }
  // One engine process. A restart closes every part of it and opens the next on the same files.
  const open = () => {
    const riskStore = openRiskStore(join(dir, 'risk.sqlite'));
    const engine = createRiskEngine({ config: risk, store: riskStore, haltFile: join(dir, 'HALT'), now: () => clock.now,
      real: { maxOrderCents: real.maxOrderCents, maxOpenCents: real.maxOpenCents, dayLossPauseCents: real.dayLossPauseCents, buyTaxBps: { uk: 50, us: 0 } } });
    const journal = openJournal(join(dir, 'orders.sqlite'), () => clock.now);
    const store = openRealStore(join(dir, 'real.sqlite'));
    const broker = createEtoroBroker({ send: createTransport({ request: late.requestFor(late.process), environment: 'real', realOrdersArmed: true }),
      vault: { read: async () => CREDENTIALS, write: async () => ({ app: 'example-public-key', user: 'example-write-private-key' }) }, environment: 'real' });
    const guard = createRealGuard({ limits: real, buyTaxBps: { uk: 50, us: 0 }, store, journal, broker, now: () => clock.now, ordersArmed: true });
    return { engine, journal, store, broker, guard, close: () => { journal.close(); store.close(); riskStore.close(); } };
  };
  let current = open();
  // Closed with the scratch folder's other files, before the folder is removed.
  keep({ close: () => current.close() });
  // The spec: for each subject, whether an order written may be live, and the order number its own
  // process heard for it.
  const spec: Record<Subject, { maybeLive: boolean; latestOrderId: number | null }> = { S: { maybeLive: false, latestOrderId: null }, P: { maybeLive: false, latestOrderId: null } };
  const pathOf = (subject: Subject) => subject === 'S' ? ORDERS_PATH : CLOSE_PATH;
  const writes = (subject: Subject) => late.sent.filter(item => item.url.pathname === pathOf(subject)).length;
  const heldOwner: Subject[] = [];

  function approve(subject: Subject) {
    const target = subject === 'S' ? { kind: 'buy' as const, instrument: etoroKey(1001) } : { kind: 'close' as const, positionId: NVDA_POSITION.positionId };
    if (current.store.openFor(clock.now, target)) return;
    const made = subject === 'S'
      ? current.store.request(clock.now, 600_000, { kind: 'buy', symbol: 'AAPL', instrument: etoroKey(1001), costCents: 5_000, units: 0.2, limitRate: 238.5, decision: 'every-check' })
      : current.store.request(clock.now, 600_000, { kind: 'close', symbol: 'NVDA', instrument: NVDA_POSITION.instrument, positionId: NVDA_POSITION.positionId, costCents: 4_000, units: null });
    if (made) current.store.decide(clock.now, made.approval.id, made.token, true, 'test');
  }

  async function order(subject: Subject, answer: OpenAnswer | 'late'): Promise<'sent' | 'held'> {
    nextAnswer[subject] = answer;
    approve(subject);
    const before = writes(subject);
    const { engine, journal, broker, guard } = current;
    let placing: Promise<unknown>;
    if (subject === 'S') {
      const input = inputs();
      input.stock.quote!.at = new Date(clock.now.getTime() - 5_000).toISOString();
      input.account.at = new Date(clock.now.getTime() - 20_000).toISOString();
      input.stock.chartScreenedAt = new Date(clock.now.getTime() - 180_000).toISOString();
      input.account.equityCents = 25_000;
      input.account.cashCents = 25_000;
      placing = engine.placeBuy(journal, broker, { ...AAPL_SMALL }, { account: input.account, stock: input.stock, plan: input.plan },
        (sent, costCents) => guard.beforeSend(sent, costCents, current.store.openFor(clock.now, { kind: 'buy', instrument: etoroKey(1001) })?.id));
    } else {
      placing = engine.placeClose(journal, broker, NVDA_POSITION, { instrument: NVDA_POSITION.instrument, exchangeOpen: true, currentlyTradable: true }, 'ordinary',
        () => guard.beforeClose(NVDA_POSITION));
    }
    placing = placing.catch(() => undefined);
    if (answer === 'late') {
      // Wait until the order is written and held, or the order has ended without writing.
      let ended = false;
      void placing.then(() => { ended = true; });
      for (let i = 0; i < 200 && !ended && writes(subject) === before; i++) await settle();
    } else {
      await placing;
    }
    const wrote = writes(subject) - before;
    assert.ok(wrote <= 1, `one order wrote ${wrote}`);
    // Past the churn brakes' one order of a stock an hour, so only the rule under test holds the next order.
    clock.now = new Date(clock.now.getTime() + ORDER_GAP_MS + 1_000);
    if (wrote === 0) return 'held';
    if (answer === 'late') { heldOwner.push(subject); spec[subject] = { maybeLive: true, latestOrderId: null }; return 'sent'; }
    // A 400 is eToro refusing the order before it is made; every other answer may have reached it.
    spec[subject] = { maybeLive: answer !== '400', latestOrderId: answer === '200' ? orderSeq : null };
    return 'sent';
  }

  // Answers the oldest held write. Only the process that wrote it can hear the answer; one whose
  // process has gone is never delivered.
  async function answerHeld(answer: OpenAnswer): Promise<boolean> {
    const item = late.held.shift();
    const subject = heldOwner.shift()!;
    if (!item) return false;
    const heard = item.process === late.process;
    const isLatest = !heldOwner.includes(subject);
    const deliveredBefore = late.delivered;
    item.deliver(orderReply(subject, answer));
    for (let i = 0; i < 20; i++) await settle();
    assert.equal(late.delivered - deliveredBefore, heard ? 1 : 0, 'an answer reached a stopped process');
    if (heard && isLatest) {
      if (answer === '400') spec[subject].maybeLive = false;
      if (answer === '200') spec[subject].latestOrderId = orderSeq;
    }
    return heard;
  }

  async function lookup(answer: LookupAnswer) {
    lookupAnswer = answer;
    const before = late.sent.length;
    await current.journal.reconcile(current.broker);
    // Only eToro's answer about the latest buy itself ends it; no lookup ends a close here.
    const askedLatest = spec.S.latestOrderId !== null && late.sent.slice(before).some(item => item.url.pathname === '/api/v2/trading/info/orders:lookup' && Number(item.url.searchParams.get('orderId')) === spec.S.latestOrderId);
    if (askedLatest && (answer === 'rejected' || answer === 'cancelled')) spec.S.maybeLive = false;
  }

  function restart() {
    current.close();
    late.restart();
    current = open();
  }

  return { order, answerHeld, lookup, restart, spec, held: () => late.held.length, sentBy: (process: number) => late.sent.filter(item => item.process === process).length, process: () => late.process };
}

test(`Formal verification (property, seed ${SEED + 3}, 400 sequences of up to 10 buys and closes, late answers, lookups and restarts that stop the old process, on the Real broker, transport, journal, engine and guard): an unknown Real order is never resent`, { timeout: 300_000 }, async t => {
  const next = random(SEED + 3);
  const counts = { heldUnknown: { S: 0, P: 0 }, resentAfterNo: { S: 0, P: 0 }, lateHeard: 0, lateStopped: 0, restarts: 0 };
  for (let run = 0; run < 400; run++) {
    const stack = realStack(t, run);
    const trace: string[] = [];
    const steps = between(next, 1, 10);
    for (let step = 0; step < steps; step++) {
      const verb = pick(next, ['buy', 'buy', 'close', 'close', 'answer', 'lookup', 'restart'] as const);
      if (verb === 'restart') {
        const old = stack.process();
        const sentBefore = stack.sentBy(old);
        stack.restart();
        trace.push('restart');
        counts.restarts++;
        // The stopped process writes nothing more, whatever comes after.
        t.after(() => assert.equal(stack.sentBy(old), sentBefore, `run ${run}: a stopped process wrote: ${trace.join(' > ')}`));
        continue;
      }
      if (verb === 'answer') {
        if (stack.held() === 0) continue;
        const answer = pick(next, OPEN_ANSWERS);
        trace.push(`late answer ${answer}`);
        if (await stack.answerHeld(answer)) counts.lateHeard++; else counts.lateStopped++;
        continue;
      }
      if (verb === 'lookup') {
        const answer = pick(next, LOOKUP_ANSWERS);
        trace.push(`lookup ${answer}`);
        await stack.lookup(answer);
        continue;
      }
      const subject: Subject = verb === 'buy' ? 'S' : 'P';
      const answer = pick(next, [...OPEN_ANSWERS, 'late', 'late'] as const);
      const wasLive = stack.spec[subject].maybeLive;
      const outcome = await stack.order(subject, answer);
      trace.push(`${verb} ${answer} ${outcome}`);
      if (outcome === 'sent') {
        assert.ok(!wasLive, `run ${run}: a ${verb} was written while an earlier one may be live: ${trace.join(' > ')}`);
        if (trace.slice(0, -1).some(item => item.startsWith(`${verb} 400`) || item === 'late answer 400' || (subject === 'S' && /^lookup (rejected|cancelled)/.test(item)))) counts.resentAfterNo[subject]++;
      } else if (wasLive) {
        counts.heldUnknown[subject]++;
      }
    }
    // Answer whatever is still held, so no request outlives its run.
    while (stack.held() > 0) await stack.answerHeld('503');
  }
  assert.ok(counts.heldUnknown.S > 50 && counts.heldUnknown.P > 50 && counts.resentAfterNo.S > 5 && counts.resentAfterNo.P > 5
    && counts.lateHeard > 20 && counts.lateStopped > 5 && counts.restarts > 100, JSON.stringify(counts));
});

// The spec's shortest orders, replayed on the Real stack. "sent" or "held" is the spec's answer for
// that order.
const REAL_REPLAYS: [string, string[]][] = [
  ['a 5xx answer keeps the stock locked', ['buy 503 sent', 'buy 200 held']],
  ['a buy still awaiting its answer keeps the stock locked', ['buy late sent', 'buy 200 held']],
  ['a late answer to a stopped process is never delivered, and the stock stays locked after the restart', ['buy late sent', 'restart', 'answer 200', 'buy 200 held', 'lookup rejected', 'buy 200 held']],
  ['a late refusal heard by its own process frees the stock', ['buy late sent', 'answer 400', 'buy 200 sent']],
  ['a late order number heard by its own process lets a lookup settle it', ['buy late sent', 'answer 200', 'lookup cancelled', 'buy 200 sent']],
  ['a restart after a lost answer keeps the stock locked', ['buy network-error sent', 'restart', 'lookup rejected', 'buy 200 held']],
  ['an order eToro reports pending as status 12 keeps the stock locked', ['buy 200 sent', 'lookup status 12', 'buy 200 held', 'lookup rejected', 'buy 200 sent']],
  ['a close awaiting its answer keeps its position locked, across a restart that stops it', ['close late sent', 'close 200 held', 'restart', 'answer 200', 'close 200 held']],
  ['a refused close frees its position, while a lost one keeps it locked', ['close 400 sent', 'close network-error sent', 'close 200 held']],
  ['a close in doubt does not lock a buy of another stock', ['close 503 sent', 'buy 200 sent', 'close 200 held']],
];

for (const [name, steps] of REAL_REPLAYS) {
  test(`Formal verification replay (spec, on the Real broker, transport, journal, engine and guard): ${name}`, { timeout: 30_000 }, async t => {
    const stack = realStack(t, 0);
    for (const step of steps) {
      const [verb, a, b] = step.split(' ');
      if (verb === 'buy' || verb === 'close') assert.equal(await stack.order(verb === 'buy' ? 'S' : 'P', a as OpenAnswer | 'late'), b, step);
      else if (verb === 'answer') await stack.answerHeld(a as OpenAnswer);
      else if (verb === 'lookup') await stack.lookup(step.slice('lookup '.length) as LookupAnswer);
      else {
        const old = stack.process();
        const sentBefore = stack.sentBy(old);
        stack.restart();
        t.after(() => assert.equal(stack.sentBy(old), sentBefore, 'the stopped process wrote'));
      }
    }
    while (stack.held() > 0) await stack.answerHeld('503');
  });
}

const AAPL_SMALL: Proposal = { side: 'buy', symbol: 'AAPL', instrument: etoroKey(1001), notionalCents: 4_000, limitRate: 238.5 };

// ---------------------------------------------------------------------------------------------
// Rule 5: the Real guard lets a buy through on a person's approval only for the decision that asked for it, on the
// terms the person approved and inside the approval's ten minutes, whatever order a restart, a change
// of schedule, the tenth established order and the approval's expiry come in. Once ten orders are
// established, a buy with no approval of its own goes without one. Checked here at the guard and the
// approvals store, the layer that decides; the trading service's own ordering, with its writes
// observed at the eToro transport, has its replay in real.test.ts.

const APPROVED_DECISION = '2026-12-07T16:00:00.000Z';
const OTHER_FIRE = '2026-12-07T20:00:00.000Z';
type ApprovalEvent = 'approve' | 'tenth' | 'expire' | 'restart';
type Outcome = 'allowed on its approval' | 'allowed, ten done' | 'refused' | 'asks';

// Every ordering of every subset of the events.
function orderings(events: readonly ApprovalEvent[]): ApprovalEvent[][] {
  const out: ApprovalEvent[][] = [[]];
  for (const [index, event] of events.entries()) {
    for (const rest of orderings([...events.slice(0, index), ...events.slice(index + 1)])) out.push([event, ...rest]);
  }
  return out;
}

// The rule written from the plan, apart from the code: the approval stands from approve until an
// expire after it; the decision it was asked for sends on it only on the approved terms; any other
// buy goes only once ten orders are established, and asks while they are not.
function expectedOutcome(sequence: readonly ApprovalEvent[], decision: string, larger: boolean): Outcome {
  const approvedAt = sequence.indexOf('approve');
  const live = approvedAt >= 0 && !sequence.slice(approvedAt + 1).includes('expire');
  if (decision === APPROVED_DECISION && live) return larger ? 'refused' : 'allowed on its approval';
  return sequence.includes('tenth') ? 'allowed, ten done' : 'asks';
}

test('Formal verification (bounded, at the Real guard and approvals store: every ordering of every subset of approve, tenth order, expiry and restart, each followed by a buy from the approved fire, a later fire or an every-check tick, on the approved terms or larger): the guard lets a Real buy through on an approval only for its own decision, its terms and its ten minutes', { timeout: 300_000 }, async t => {
  const { dir } = scratch(t, 'agent-trader-formal-approval-');
  const { real } = loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH);
  const instrument = etoroKey(1001);
  const approved = { units: 0.1677, limitRate: 238.5, costCents: 4_000 };
  const sequences = orderings(['approve', 'tenth', 'expire', 'restart']);
  let cases = 0;
  for (const sequence of sequences) {
    for (const decision of [APPROVED_DECISION, OTHER_FIRE, EVERY_CHECK_DECISION]) {
      for (const larger of [false, true]) {
        const folder = join(dir, String(cases++));
        mkdirSync(folder);
        let now = new Date('2026-12-07T16:05:00.000Z');
        const open = () => {
          const store = openRealStore(join(folder, 'real.sqlite'));
          const journal = openJournal(join(folder, 'orders.sqlite'), () => now);
          const guard = createRealGuard({ limits: real, buyTaxBps: { uk: 50, us: 0 }, store, journal, now: () => now, ordersArmed: true,
            broker: { quoteCosts: async () => ({ charges: [{ kind: 'marketSpread', amount: 0.08, currency: 'USD' }] }) } });
          return { store, journal, guard, close: () => { store.close(); journal.close(); } };
        };
        let stack = open();
        try {
          // Nine orders eToro answered before the case starts.
          for (let i = 0; i < 9; i++) {
            await stack.journal.submitOpen({ open: async () => ({ orderId: 13_980_000 + i }) }, { symbol: 'VOD.L', instrument: etoroKey(7200 + i), units: 10, limitRate: 68.2, stopLossRate: 64, takeProfitRate: 74 });
          }
          for (const event of sequence) {
            if (event === 'approve') {
              const made = stack.store.request(now, real.approvalExpiryMinutes * 60_000, { kind: 'buy', symbol: 'AAPL', instrument, ...approved, decision: APPROVED_DECISION })!;
              stack.store.decide(now, made.approval.id, made.token, true, 'dashboard');
            } else if (event === 'tenth') {
              await stack.journal.submitOpen({ open: async () => ({ orderId: 13_990_000 }) }, { symbol: 'VOD.L', instrument: etoroKey(7300), units: 10, limitRate: 68.2, stopLossRate: 64, takeProfitRate: 74 });
            } else if (event === 'expire') {
              now = new Date(now.getTime() + (real.approvalExpiryMinutes + 1) * 60_000);
            } else {
              stack.close();
              stack = open();
            }
          }
          // The buy as the trading service picks its approval: the open request only if its decision asked for it.
          const bound = boundApproval(stack.store.openFor(now, { kind: 'buy', instrument }), decision);
          const selected = bound?.state === 'approved' ? bound.id : undefined;
          const order: OpenOrder = { symbol: 'AAPL', instrument, units: approved.units, limitRate: approved.limitRate, stopLossRate: 220, takeProfitRate: 260 };
          let outcome: Outcome;
          if (selected === undefined && stack.guard.approvalsNeeded()) outcome = 'asks';
          else {
            const check = await stack.guard.beforeSend(order, larger ? approved.costCents + 100 : approved.costCents, selected);
            outcome = typeof check === 'string' ? 'refused' : check === null ? 'allowed, ten done' : now.getTime() < check.approvedUntil ? 'allowed on its approval' : 'refused';
          }
          const label = `${sequence.join(' > ') || 'nothing'}, then a buy from ${decision}${larger ? ', larger' : ''}`;
          assert.equal(outcome, expectedOutcome(sequence, decision, larger), label);
          if (outcome === 'allowed on its approval') assert.equal(stack.store.get(bound!.id)?.state, 'used', label);
        } finally {
          stack.close();
        }
      }
    }
  }
  assert.equal(sequences.length, 65);
  assert.equal(cases, 65 * 3 * 2);
});
