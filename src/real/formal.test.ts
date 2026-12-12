// Intent: the Real engine's goal names four rules to be checked by machine: no request crosses
// accounts; no Real order passes the caps (US$50 an order, US$250 open, 3 positions, London's 0.5%
// stamp duty counted); closes never touch positions the engine did not open; an unknown order is
// never resent. Each runs against the real code: the transport and route tables, the risk engine
// with the committed config/risk-real.json, the trading service, and the eToro broker, journal and
// Real guard. eToro answers are shaped as eToro's documentation shows them for the Real account.
// The review of this change asked that each check's inputs be the engine's own, that the cap check
// include buys sent but not yet settled, that the close check cover flatten, the drawdown halt and
// news exits apart, and that the resend check include late answers and restarts.
// Rules 2, 3 and 4 are checked in formal-caps.test.ts, formal-positions.test.ts and
// formal-resend.test.ts, respectively.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { OpenOrder } from '../broker/adapter.ts';
import { createTransport } from '../broker/adapters/etoro/transport.ts';
import { createEtoroBroker } from '../broker/adapters/etoro/broker.ts';
import { routesFor, type Request } from '../broker/adapters/etoro/routes.ts';
import { etoroKey } from '../broker/adapters/etoro/venue.ts';
import { BrokerStatusError, NotSentError } from '../broker/errors.ts';
import { scriptedRequest } from '../broker/test-request.ts';
import { ENVIRONMENTS, type Environment } from '../environment.ts';
import { openJournal } from '../orders/journal.ts';
import { DEFAULT_REAL_CONFIG_PATH, loadRealRiskConfig } from './config.ts';
import { openRealStore } from './store.ts';
import { boundApproval, createRealGuard } from './guard.ts';
import { EVERY_CHECK_DECISION } from '../loop/service.ts';
import { CREDENTIALS, scratch } from './test-formal.ts';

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
