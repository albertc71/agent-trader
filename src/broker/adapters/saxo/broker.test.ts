// Intent: Saxo UK BrokerAdapter<number> - brackets, ManualOrder: false, tick rounding, precheck
// & PreTradeDisclaimers, DelayedByMinutes live buy rejection, non-integer id rejection,
// reconciliation via /port/v1/orders/me + /cs/v1/audit/orderactivities, and safe close.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSaxoBroker, parseSaxoIntId, roundSaxoPrice } from './broker.ts';
import { createSaxoStandIn } from './stand-in.ts';
import { createSaxoTransport } from './transport.ts';
import { saxoKey, saxoUic } from './venue.ts';
import { BrokerStatusError, BrokerUnconfirmedError, NotSentError } from '../../errors.ts';
import { openJournal } from '../../../orders/journal.ts';

const vault = {
  read: async () => ({ accessToken: 'sim-access-token' }),
  write: async () => ({ accessToken: 'sim-access-token' }),
};
const reqId = (n: number) => `9558c3ac-554e-4474-a30d-179c8131c3${String(n).padStart(2, '0')}`;

test('Spec saxo broker: keys, integer ID validation, and Decimals/TickSize/TickSizeScheme rounding', () => {
  assert.equal(saxoKey(211), 'saxo:211');
  assert.equal(saxoUic('saxo:211'), 211);
  assert.equal(saxoUic('etoro:211'), null);
  assert.equal(parseSaxoIntId('12345'), 12345);
  assert.equal(parseSaxoIntId(12345), 12345);
  assert.equal(parseSaxoIntId('12.5'), null);
  assert.equal(parseSaxoIntId(12.5), null);
  assert.equal(parseSaxoIntId(0), null);
  assert.equal(parseSaxoIntId(-1), null);
  assert.equal(parseSaxoIntId('abc'), null);

  assert.equal(roundSaxoPrice(123.456, { Decimals: 2, TickSize: 0.05 }, 'down'), 123.45);
  assert.equal(roundSaxoPrice(123.456, { Decimals: 2, TickSize: 0.05 }, 'up'), 123.5);
  const scheme = {
    Decimals: 2,
    TickSizeScheme: {
      DefaultTickSize: 0.5,
      Elements: [
        { HighPrice: 100, TickSize: 0.05 },
        { HighPrice: 500, TickSize: 0.1 },
      ],
    },
  };
  assert.equal(roundSaxoPrice(99.98, scheme, 'down'), 99.95);
  assert.equal(roundSaxoPrice(100.09, scheme, 'down'), 100.0);
  assert.equal(roundSaxoPrice(250.37, scheme, 'down'), 250.3);
  assert.equal(roundSaxoPrice(600.4, scheme, 'down'), 600.0);
});

test('Spec saxo broker: open runs precheck (FieldGroups: [Costs]), sends 1 ManualOrder:false IOC bracket, reconciles via orders/me + audit', async t => {
  const standIn = createSaxoStandIn({
    instruments: [{
      uic: 2568, symbol: 'VOD.L', saxoSymbol: 'VOD:xlon', description: 'Vodafone', exchangeId: 'XLON', currency: 'GBX',
      format: { Decimals: 2, TickSize: 0.05 },
    }],
    quotes: { 2568: { ask: 70.12, bid: 70.05, lastTraded: 70.10, delayedByMinutes: 15 } },
  });
  const origin = await standIn.start();
  t.after(() => standIn.close());

  const broker = createSaxoBroker({
    send: createSaxoTransport({ standInOrigin: origin, environment: 'sim' }),
    vault,
    environment: 'sim',
  });

  // Whole shares only: fractional units rejected before network
  await assert.rejects(
    broker.open({ symbol: 'VOD.L', instrument: 'saxo:2568', units: 1.5, limitRate: 70.12, stopLossRate: 68.0, takeProfitRate: 73.0 }, reqId(1)),
    NotSentError,
  );

  // Valid whole-share buy
  const placed = await broker.open(
    { symbol: 'VOD.L', instrument: 'saxo:2568', units: 10, limitRate: 70.14, stopLossRate: 68.03, takeProfitRate: 73.01 },
    reqId(2),
  );
  assert.equal(Number.isSafeInteger(placed.orderId) && placed.orderId > 0, true);

  const precheckReq = standIn.state.requests.find(r => r.path === '/trade/v2/orders/precheck');
  assert.ok(precheckReq);
  assert.deepEqual((precheckReq.body as Record<string, unknown>).FieldGroups, ['Costs']);
  assert.equal((precheckReq.body as Record<string, unknown>).ManualOrder, false);

  const orderReq = standIn.state.requests.find(r => r.method === 'POST' && r.path === '/trade/v2/orders')!;
  const body = orderReq.body as Record<string, any>;
  assert.equal(orderReq.headers['x-request-id'], reqId(2));
  assert.equal(body.ExternalReference, reqId(2));
  assert.ok(body.ExternalReference.length <= 50);
  assert.equal(body.AssetType, 'Stock');
  assert.equal(body.BuySell, 'Buy');
  assert.equal(body.OrderType, 'Limit');
  assert.equal(body.OrderDuration.DurationType, 'ImmediateOrCancel');
  assert.equal(body.Amount, 10);
  assert.equal(body.OrderPrice, 70.1);
  assert.equal(body.ManualOrder, false);
  assert.equal(body.Orders.length, 2);
  assert.equal(body.Orders[0].OrderType, 'Stop');
  assert.equal(body.Orders[0].OrderDuration.DurationType, 'GoodTillCancel');
  assert.equal(body.Orders[0].ManualOrder, false);
  assert.equal(body.Orders[0].OrderPrice, 68);
  assert.equal(body.Orders[1].OrderType, 'Limit');
  assert.equal(body.Orders[1].OrderDuration.DurationType, 'GoodTillCancel');
  assert.equal(body.Orders[1].ManualOrder, false);
  assert.equal(body.Orders[1].OrderPrice, 73.05);

  const lookup = await broker.lookupOpen({ orderId: placed.orderId, instrument: 'saxo:2568', symbol: 'VOD.L' });
  assert.equal(lookup.state, 'filled');
  if (lookup.state === 'filled') {
    assert.equal(lookup.fill?.units, 10);
    assert.equal(lookup.fill?.price, 70.1);
  }
});

test('Spec saxo broker: safe close guards DELETE with beforeWrite, leaves foreign Sells untouched, confirms terminal fills before Sell, and flags post-cancel failure as unprotected', async t => {
  let simTime = Date.parse('2026-12-15T10:00:00.000Z');
  const clock = {
    now: () => simTime,
    sleep: async (ms: number) => { simTime += ms; },
  };
  const standIn = createSaxoStandIn({ now: () => simTime });
  const origin = await standIn.start();
  t.after(() => standIn.close());

  const broker = createSaxoBroker({
    send: createSaxoTransport({ standInOrigin: origin, environment: 'sim', clock }),
    vault,
    environment: 'sim',
    now: () => simTime,
  });

  const opened = await broker.open({ symbol: 'AAPL', instrument: 'saxo:211', units: 2, limitRate: 40, stopLossRate: 38, takeProfitRate: 42 }, reqId(10));
  const state = await broker.lookupOpen({ orderId: opened.orderId, instrument: 'saxo:211' });
  assert.equal(state.state, 'filled');
  if (state.state !== 'filled') return;

  // Standalone foreign working Sell order on same Uic must NOT be cancelled by close().
  standIn.state.openOrders.push({
    OrderId: 99_777,
    OpenOrderType: 'Limit',
    OrderType: 'Limit',
    OrderPrice: 45,
    Amount: 1,
    Uic: 211,
    BuySell: 'Sell',
    ManualOrder: true,
    OrderDuration: { DurationType: 'DayOrder' },
    Status: 'Working',
  });
  assert.equal(standIn.state.openOrders.length, 3);

  // If HALT triggers before DELETE, beforeWrite aborts BEFORE cancel and leaves resting stops intact.
  await assert.rejects(
    broker.close(state.positionId, 'saxo:211', reqId(11), () => { throw new NotSentError('HALT active'); }),
    NotSentError,
  );
  assert.equal(standIn.state.openOrders.length, 3);

  const closed = await broker.close(state.positionId, 'saxo:211', reqId(11), () => undefined);
  assert.ok(Number.isSafeInteger(closed.orderId));

  const deleteReq = standIn.state.requests.find(r => r.method === 'DELETE');
  const sellReq = standIn.state.requests.find(r => r.method === 'POST' && r.path === '/trade/v2/orders' && (r.body as any).BuySell === 'Sell');
  assert.ok(deleteReq && sellReq);
  assert.ok(sellReq.receivedAt - deleteReq.receivedAt >= 1_000, 'Sell waited at least 1 s after DELETE cancel');
  assert.equal((sellReq.body as any).ManualOrder, false);
  assert.equal((sellReq.body as any).Amount, 2);
  // Only the 2 position-linked stops were cancelled; foreign order 99_777 stays working.
  assert.deepEqual(standIn.state.openOrders.map(o => o.OrderId), [99_777]);

  const closeLookup = await broker.lookupClose(closed.orderId);
  assert.equal(closeLookup.state, 'filled');
  if (closeLookup.state === 'filled') assert.equal(closeLookup.remainingUnits, 0);

  // If beforeWrite blocks AFTER DELETE cancelled protection, close() throws BrokerUnconfirmedError (never NotSentError).
  simTime += 2_000;
  const opened2 = await broker.open({ symbol: 'AAPL', instrument: 'saxo:211', units: 2, limitRate: 40, stopLossRate: 38, takeProfitRate: 42 }, reqId(12));
  const state2 = await broker.lookupOpen({ orderId: opened2.orderId, instrument: 'saxo:211' });
  assert.equal(state2.state, 'filled');
  if (state2.state !== 'filled') return;
  let guardCalls = 0;
  await assert.rejects(
    broker.close(state2.positionId, 'saxo:211', reqId(13), () => {
      if (++guardCalls >= 2) throw new NotSentError('Kill switch after cancel');
    }),
    error => error instanceof BrokerUnconfirmedError && /protection cancelled/i.test(error.message),
  );
});

// Intent: once close() has cancelled a position's protection, a refused Sell leaves it unprotected and must say so.
test('Spec saxo broker: a Sell Saxo refuses after the protection cancel is reported as unprotected, not as a plain refusal', async t => {
  let simTime = Date.parse('2026-12-15T10:00:00.000Z');
  const clock = { now: () => simTime, sleep: async (ms: number) => { simTime += ms; } };
  const standIn = createSaxoStandIn({
    now: () => simTime,
    onRequest: req => (req.method === 'POST' && req.path === '/trade/v2/orders' && (req.body as any).BuySell === 'Sell'
      ? { status: 400, body: { ErrorInfo: { ErrorCode: 'OrderRejected', Message: 'rejected' } } } : null),
  });
  const origin = await standIn.start();
  t.after(() => standIn.close());
  const broker = createSaxoBroker({ send: createSaxoTransport({ standInOrigin: origin, environment: 'sim', clock }), vault, environment: 'sim', now: () => simTime });
  const opened = await broker.open({ symbol: 'AAPL', instrument: 'saxo:211', units: 2, limitRate: 40, stopLossRate: 38, takeProfitRate: 42 }, reqId(14));
  const state = await broker.lookupOpen({ orderId: opened.orderId, instrument: 'saxo:211' });
  assert.equal(state.state, 'filled');
  if (state.state !== 'filled') return;

  await assert.rejects(
    broker.close(state.positionId, 'saxo:211', reqId(15)),
    error => error instanceof BrokerUnconfirmedError && !(error instanceof NotSentError) && /protection cancelled .* and Sell refused/i.test(error.message),
  );
  assert.deepEqual(standIn.state.openOrders, []);
});

test('Spec saxo broker: PreTradeDisclaimers (DisclaimerContext/DisclaimerTokens) blocks order, fetches GET /dm/v2/disclaimers, never auto-accepts, and blocks unattended buys', async t => {
  const standIn = createSaxoStandIn({
    disclaimers: {
      211: [{ DisclaimerToken: 'tok-us-401', Title: 'US Market Notice', Body: 'Terms text' }],
      2568: [{ DisclaimerToken: 'tok-uk-402', Title: 'UK Risk Notice', Body: 'Every order notice' }],
    },
    precheckDisclaimers: { 2568: ['tok-uk-402'] },
    placeDisclaimers: { 211: ['tok-us-401'] },
  });
  const origin = await standIn.start();
  t.after(() => standIn.close());

  const broker = createSaxoBroker({
    send: createSaxoTransport({ standInOrigin: origin, environment: 'sim' }),
    vault,
    environment: 'sim',
  });

  await assert.rejects(
    broker.open({ symbol: 'VOD.L', instrument: 'saxo:2568', units: 2, limitRate: 40, stopLossRate: 38, takeProfitRate: 42 }, reqId(20)),
    error => error instanceof NotSentError && /PreTradeDisclaimers/.test(error.message),
  );
  // Precheck blocked before any POST /trade/v2/orders and queried DisclaimerTokens!
  assert.equal(standIn.state.requests.filter(r => r.path === '/trade/v2/orders').length, 0);
  const dmReqs = standIn.state.requests.filter(r => r.path === '/dm/v2/disclaimers' && r.method === 'GET');
  assert.equal(dmReqs.length, 1);
  assert.equal(dmReqs[0].query.DisclaimerTokens, 'tok-uk-402');
  assert.equal(standIn.state.requests.filter(r => r.path === '/dm/v2/disclaimers' && r.method === 'POST').length, 0);

  // Even if tokens clear on stand-in, unattended buys stay blocked without operator acceptance!
  standIn.state.precheckDisclaimers.clear();
  await assert.rejects(
    broker.open({ symbol: 'VOD.L', instrument: 'saxo:2568', units: 2, limitRate: 40, stopLossRate: 38, takeProfitRate: 42 }, reqId(21)),
    error => error instanceof NotSentError && /PreTradeDisclaimers/i.test(error.message),
  );

  // Placement disclaimer also blocks and fetches GET /dm/v2/disclaimers?DisclaimerTokens=...
  await assert.rejects(
    broker.open({ symbol: 'AAPL', instrument: 'saxo:211', units: 2, limitRate: 40, stopLossRate: 38, takeProfitRate: 42 }, reqId(22)),
    error => error instanceof NotSentError && /PreTradeDisclaimers/.test(error.message),
  );
  const allDmReqs = standIn.state.requests.filter(r => r.path === '/dm/v2/disclaimers' && r.method === 'GET');
  assert.equal(allDmReqs.length, 2);
  assert.equal(allDmReqs[1].query.DisclaimerTokens, 'tok-us-401');
  assert.equal(standIn.state.requests.filter(r => r.path === '/dm/v2/disclaimers' && r.method === 'POST').length, 0);
});

test('Spec saxo broker: rejects DelayedByMinutes > 0 for LIVE buys/rates, edits both stops with full body + distinct x-request-id, searches VOD.L without XLON filter, fails closed on multi-account', async t => {
  const standIn = createSaxoStandIn({
    quotes: { 211: { ask: 40, bid: 39.95, lastTraded: 40, delayedByMinutes: 15 } },
  });
  const origin = await standIn.start();
  t.after(() => standIn.close());

  const simBroker = createSaxoBroker({ send: createSaxoTransport({ standInOrigin: origin, environment: 'sim' }), vault, environment: 'sim' });
  assert.equal((await simBroker.rates([211])).length, 1);

  // Search VOD.L resolves against LSE_SETS ExchangeId without XLON ExchangeId query parameter
  const vod = await simBroker.search('VOD.L');
  assert.equal(vod.length, 1);
  assert.equal(vod[0].instrumentId, 2568);
  const searchReq = standIn.state.requests.find(r => r.path === '/ref/v1/instruments')!;
  assert.equal(searchReq.query.ExchangeId, undefined);

  const liveBroker = createSaxoBroker({
    send: createSaxoTransport({ standInOrigin: origin, environment: 'live', liveOrdersArmed: true }),
    vault,
    environment: 'live',
  });
  assert.equal((await liveBroker.rates([211])).length, 0);
  await assert.rejects(
    liveBroker.open({ symbol: 'AAPL', instrument: 'saxo:211', units: 1, limitRate: 40, stopLossRate: 38, takeProfitRate: 42 }, reqId(30)),
    error => error instanceof NotSentError && /delayed/i.test(error.message),
  );

  // Enable live real-time quote (DelayedByMinutes: 0), buy succeeds and editStops sends full body + distinct x-request-id
  standIn.state.quotes.set(211, { ask: 40, bid: 39.95, lastTraded: 40, delayedByMinutes: 0 });
  const opened = await liveBroker.open({ symbol: 'AAPL', instrument: 'saxo:211', units: 1, limitRate: 40, stopLossRate: 38, takeProfitRate: 42 }, reqId(31));
  const lookup = await liveBroker.lookupOpen({ orderId: opened.orderId, instrument: 'saxo:211' });
  assert.equal(lookup.state, 'filled');
  if (lookup.state !== 'filled') return;

  await liveBroker.editStops(lookup.positionId, { stopLossRate: 39, takeProfitRate: 43 }, reqId(32));
  const patchReqs = standIn.state.requests.filter(r => r.method === 'PATCH' && r.path === '/trade/v2/orders');
  assert.equal(patchReqs.length, 2);
  assert.notEqual(patchReqs[0].headers['x-request-id'], patchReqs[1].headers['x-request-id']);
  for (const p of patchReqs) {
    const b = p.body as Record<string, any>;
    assert.equal(b.ManualOrder, false);
    assert.equal(b.AssetType, 'Stock');
    assert.equal(b.Uic, 211);
    assert.equal(b.Amount, 1);
    assert.equal(b.BuySell, 'Sell');
    assert.ok(b.OrderType === 'Stop' || b.OrderType === 'Limit');
    assert.equal(b.OrderDuration?.DurationType, 'GoodTillCancel');
  }
  assert.equal((patchReqs[0].body as any).OrderPrice, 39);
  assert.equal((patchReqs[1].body as any).OrderPrice, 43);

  // Multiple active accounts with none IsDefault fail closed
  const multiStandIn = createSaxoStandIn({
    onRequest: req => req.path === '/port/v1/accounts/me'
      ? { status: 200, body: { Data: [{ AccountKey: 'a1', Active: true, IsDefault: false }, { AccountKey: 'a2', Active: true, IsDefault: false }] } }
      : null,
  });
  const multiOrigin = await multiStandIn.start();
  t.after(() => multiStandIn.close());
  const multiBroker = createSaxoBroker({ send: createSaxoTransport({ standInOrigin: multiOrigin, environment: 'sim' }), vault, environment: 'sim' });
  await assert.rejects(
    multiBroker.open({ symbol: 'AAPL', instrument: 'saxo:211', units: 1, limitRate: 40, stopLossRate: 38, takeProfitRate: 42 }, reqId(33)),
    NotSentError,
  );

  // Reject non-integer position id in portfolio
  standIn.state.positions.push({ PositionId: 12.5, PositionBase: { Uic: 211, Amount: 1 } });
  await assert.rejects(liveBroker.portfolio(), /Non-integer Saxo position id/);
});

test('Spec saxo broker: pre-write failures throw NotSentError, while 409/408/5xx/timeout reconcile via journal.reconcile', async t => {
  let failPrecheck = true;
  let inject409 = true;
  const standIn = createSaxoStandIn({
    onRequest: req => {
      if (req.path === '/trade/v2/orders/precheck' && failPrecheck) {
        failPrecheck = false;
        return { status: 503, body: { ErrorInfo: { ErrorCode: 'Unavailable' } } };
      }
      if (req.method === 'POST' && req.path === '/trade/v2/orders' && inject409) {
        inject409 = false;
        return { status: 409, body: { ErrorInfo: { ErrorCode: 'DuplicateOrder' } } };
      }
      return null;
    },
  });
  const origin = await standIn.start();
  t.after(() => standIn.close());

  const broker = createSaxoBroker({
    send: createSaxoTransport({ standInOrigin: origin, environment: 'sim' }),
    vault,
    environment: 'sim',
  });

  // Pre-write read failure (precheck 503) becomes NotSentError so journal does not stick
  await assert.rejects(
    broker.open({ symbol: 'AAPL', instrument: 'saxo:211', units: 1, limitRate: 40, stopLossRate: 38, takeProfitRate: 42 }, reqId(39)),
    NotSentError,
  );

  const err = await broker.open({ symbol: 'AAPL', instrument: 'saxo:211', units: 1, limitRate: 40, stopLossRate: 38, takeProfitRate: 42 }, reqId(40)).catch(e => e);
  assert.ok(err instanceof BrokerStatusError && err.status === 409);

  // Before activity exists, lookupOpenByRequestId stays unknown
  const unknownState = await broker.lookupOpenByRequestId(reqId(40), { instrument: 'saxo:211' });
  assert.equal(unknownState.state, 'unknown');

  // When Saxo audit records the fill under ExternalReference, journal/broker lookup settles it!
  standIn.state.positions.push({ PositionId: 91001, PositionBase: { Uic: 211, Amount: 1, OpenPrice: 40, SourceOrderId: 61001 } });
  standIn.state.auditActivities.push({
    OrderId: 61001, ExternalReference: reqId(40), Uic: 211, BuySell: 'Buy', Status: 'FinalFill',
    FilledAmount: 1, ExecutionPrice: 40, ActivityTime: '2026-12-15T10:05:00.000Z', PositionId: 91001,
  });
  const settled = await broker.lookupOpenByRequestId(reqId(40), { instrument: 'saxo:211' });
  assert.equal(settled.state, 'filled');

  // Same path driven end-to-end through openJournal -> unknown open -> journal.reconcile(broker)
  const dir = mkdtempSync(join(tmpdir(), 'saxo-journal-extref-'));
  const journal = openJournal(join(dir, 'orders.sqlite'), () => new Date('2026-12-15T10:06:00.000Z'), { owner: 'saxo-sim', recoverOwnBook: true });
  try {
    inject409 = true;
    const saved = await journal.submitOpen(broker, { symbol: 'AAPL', instrument: 'saxo:211', units: 1, limitRate: 40, stopLossRate: 38, takeProfitRate: 42 });
    assert.equal(saved.state, 'unknown');
    assert.equal(saved.orderId, null);

    standIn.state.positions.push({ PositionId: 91002, PositionBase: { Uic: 211, Amount: 1, OpenPrice: 40, SourceOrderId: 61002 } });
    standIn.state.auditActivities.push({
      OrderId: 61002, ExternalReference: saved.id, Uic: 211, BuySell: 'Buy', Status: 'FinalFill',
      FilledAmount: 1, ExecutionPrice: 40, ActivityTime: '2026-12-15T10:06:05.000Z', PositionId: 91002,
    });
    await journal.reconcile(broker);
    const reconciled = journal.get(saved.id)!;
    assert.equal(reconciled.state, 'filled');
    assert.equal(reconciled.orderId, 61002);
    assert.equal(reconciled.positionId, 91002);
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // Non-integer OrderId in response leaves order unconfirmed
  const badIdStandIn = createSaxoStandIn({
    onRequest: req => req.method === 'POST' && req.path === '/trade/v2/orders' ? { status: 201, body: { OrderId: '12.34' } } : null,
  });
  const badOrigin = await badIdStandIn.start();
  t.after(() => badIdStandIn.close());
  const badBroker = createSaxoBroker({ send: createSaxoTransport({ standInOrigin: badOrigin, environment: 'sim' }), vault, environment: 'sim' });
  await assert.rejects(
    badBroker.open({ symbol: 'AAPL', instrument: 'saxo:211', units: 1, limitRate: 40, stopLossRate: 38, takeProfitRate: 42 }, reqId(41)),
    BrokerUnconfirmedError,
  );
});

// Intent: Saxo session guard - a refusal of the second stop-edit PATCH after the first was accepted
// leaves the edit half done, so the journal must be told the outcome is unconfirmed, not "not sent".
for (const refusal of ['not-sent', 'status'] as const) test(`Spec saxo broker: a ${refusal} refusal of the second stop-edit PATCH after an accepted first is unconfirmed`, async t => {
  const standIn = createSaxoStandIn();
  const origin = await standIn.start();
  t.after(() => standIn.close());
  const transport = createSaxoTransport({ standInOrigin: origin, environment: 'sim' });
  let patches = 0;
  const broker = createSaxoBroker({
    send: input => {
      if (input.method === 'PATCH' && ++patches === 2) throw (refusal === 'status' ? new BrokerStatusError(401, null, 'Saxo') : new NotSentError('session paused'));
      return transport(input);
    },
    vault,
    environment: 'sim',
  });
  const opened = await broker.open({ symbol: 'AAPL', instrument: 'saxo:211', units: 1, limitRate: 40, stopLossRate: 38, takeProfitRate: 42 }, reqId(40));
  const lookup = await broker.lookupOpen({ orderId: opened.orderId, instrument: 'saxo:211' });
  assert.equal(lookup.state, 'filled');
  if (lookup.state !== 'filled') return;
  await assert.rejects(broker.editStops(lookup.positionId, { stopLossRate: 39, takeProfitRate: 43 }, reqId(41)), BrokerUnconfirmedError);
  assert.equal(patches, 2);
  assert.equal(standIn.state.requests.filter(r => r.method === 'PATCH').length, 1);
});

// Intent: Saxo session pause on a delayed LIVE quote must also fire when polling rates, not only on a buy.
test('Spec saxo broker: a delayed LIVE quote seen by rates reports once per quote and SIM stays silent', async t => {
  const standIn = createSaxoStandIn({ quotes: { 211: { ask: 40, bid: 39.95, lastTraded: 40, delayedByMinutes: 15 } } });
  const origin = await standIn.start();
  t.after(() => standIn.close());
  const seen: { env: string; uic: number; minutes: number | null }[] = [];
  for (const environment of ['sim', 'live'] as const) {
    const broker = createSaxoBroker({
      send: createSaxoTransport({ standInOrigin: origin, environment }),
      vault,
      environment,
      onDelayedQuote: (uic, minutes) => seen.push({ env: environment, uic, minutes }),
    });
    await broker.rates([211]);
  }
  assert.deepEqual(seen, [{ env: 'live', uic: 211, minutes: 15 }]);
});

// Intent: a delayed LIVE quote reports even when its bid or ask is unusable.
test('Spec saxo broker: a delayed LIVE quote with a zero bid still reports the delay', async t => {
  const standIn = createSaxoStandIn({ quotes: { 211: { ask: 40, bid: 0, lastTraded: 40, delayedByMinutes: 15 } } });
  const origin = await standIn.start();
  t.after(() => standIn.close());
  const seen: number[] = [];
  const broker = createSaxoBroker({ send: createSaxoTransport({ standInOrigin: origin, environment: 'live' }), vault, environment: 'live', onDelayedQuote: uic => seen.push(uic) });
  assert.deepEqual(await broker.rates([211]), []);
  assert.deepEqual(seen, [211]);
});

// Intent: a delay stated on the item reaches the pause even without a Quote, and a list answer without Data is not empty.
test('Spec saxo broker: rates reports a delayed LIVE item that has no quote, and a malformed list is a failed lookup', async t => {
  const standIn = createSaxoStandIn();
  const origin = await standIn.start();
  t.after(() => standIn.close());
  const transport = createSaxoTransport({ standInOrigin: origin, environment: 'live' });
  const seen: number[] = [];
  const broker = createSaxoBroker({
    send: input => input.path.includes('infoprices') ? Promise.resolve({ Data: [{ Uic: 211, DelayedByMinutes: 15 }] })
      : input.path.includes('positions') ? Promise.resolve({}) : transport(input),
    vault, environment: 'live', onDelayedQuote: uic => seen.push(uic),
  });
  assert.deepEqual(await broker.rates([211]), []);
  assert.deepEqual(seen, [211]);
  await assert.rejects(broker.portfolio(), /Incomplete Saxo list/);
});

// Intent: absence from a list concludes a close, so a row that cannot be identified is a failed lookup; and
// an edit that never sent a PATCH is refused, not left unknown.
test('Spec saxo broker: an unidentifiable position row is not a closed position, and a malformed orders answer before any edit sends nothing', async t => {
  const standIn = createSaxoStandIn();
  const origin = await standIn.start();
  t.after(() => standIn.close());
  const transport = createSaxoTransport({ standInOrigin: origin, environment: 'sim' });
  const answers: Record<string, unknown> = {
    '/port/v1/orders/me': { Data: [] },
    '/cs/v1/audit/orderactivities': { Data: [{ OrderId: 7, Status: 'FinalFill', PositionId: 9, FilledAmount: 1, ExecutionPrice: 10 }] },
  };
  const broker = createSaxoBroker({ send: input => input.path in answers ? Promise.resolve(answers[input.path]) : transport(input), vault, environment: 'sim' });
  for (const rows of [[null], [{}]]) {
    answers['/port/v1/positions/me'] = { Data: rows };
    await assert.rejects(broker.lookupClose(7), /usable PositionId/);
  }
  answers['/port/v1/positions/me'] = { Data: [] };
  assert.equal((await broker.lookupClose(7)).state, 'filled');
  // The close history concludes too, nested or flat.
  for (const rows of [[null], [{}], [{ ClosedPosition: { Uic: 211 } }], [{ ClosedPosition: { ClosedPositionId: 9, Uic: 211 } }]]) {
    answers['/port/v1/closedpositions/me'] = { Data: rows };
    await assert.rejects(broker.lookupOpen({ orderId: 7, instrument: 'saxo:211' }), /usable identity/);
    await assert.rejects(broker.closedPositions('2026-12-01'), /usable identity/);
  }
  for (const rows of [[{ ClosedPosition: { OpeningPositionId: 9 } }], [{ PositionId: 9 }]]) {
    answers['/port/v1/closedpositions/me'] = { Data: rows };
    assert.equal((await broker.lookupOpen({ orderId: 7, instrument: 'saxo:211' })).state, 'filled-closed');
  }
  // A row is the position it opened as; the id of its closing names no open position.
  for (const [opening, closing, state] of [[9, 31, 'filled-closed'], [8, 9, 'filled']] as const) {
    // The order named on the row does not outweigh the position it opened.
    answers['/port/v1/closedpositions/me'] = { Data: [{ ClosedPosition: { OpeningPositionId: opening, ClosedPositionId: closing, SourceOrderId: 7 } }] };
    assert.equal((await broker.lookupOpen({ orderId: 7, instrument: 'saxo:211' })).state, state);
  }
  answers['/port/v1/orders/me'] = { Data: [{}] };
  await assert.rejects(broker.editStops(9, { stopLossRate: 39 }, reqId(50)), NotSentError);
});
