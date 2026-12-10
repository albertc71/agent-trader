// Intent: the approved adapter spec - keep practice-desk's spelling tolerance, status ids (pending
// 1,2,6,11; filled 3; partial 5; rejected 4; cancelled 7,8; terminal 9,10), closed-state-wins and both
// positionID spellings; opens are limitIOC buys, leverage 1, settlementType real, orderCurrency usd,
// with stopLossRate and takeProfitRate. Fixtures keep the shapes and ids of eToro's live Demo answers
// recorded by practice-desk on 5 Dec 2026 and of a BARC.L buy's lookups and the closed-trade history on
// 7 Dec 2026, or follow eToro's reference examples where no live answer was recorded; every price,
// rate and amount in them is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createEtoroBroker, parseCloseLookup, parseOpenLookup, parseTradeHistory } from './broker.ts';
import { documentedHistoryTrade } from './documented-history.ts';
import { recordedCloseLookup, recordedHistoryTrade, recordedLondonClosedLookup, recordedLondonOpenLookup, recordedOpenLookup } from './recorded-lookups.ts';
import { NotSentError } from '../../errors.ts';
import type { SendInput } from './transport.ts';
import type { InstrumentKey, OpenOrder, OpenState } from '../../adapter.ts';

const READ = { app: 'example-public-key', user: 'example-demo-read-key' };
const WRITE = { app: 'example-public-key', user: 'example-demo-write-key' };
const REQUEST_ID = '9558c3ac-554e-4474-a30d-179c8131c3a9';

function brokerAnswering(answer: (input: SendInput) => unknown, environment: 'demo' | 'real' = 'demo') {
  const calls: SendInput[] = [];
  const broker = createEtoroBroker({
    environment,
    vault: { read: async () => READ, write: async () => WRITE },
    send: async input => { calls.push(input); return answer(input); },
  });
  return { broker, calls };
}

// AAPL as the live Demo eligibility service answered it for a Demo Read key.
const liveAapl = { instrumentId: 1001, symbol: 'AAPL', minPositionExposure: 10, maxUnitsPerOrder: 5841, allowOpenPosition: true,
  allowClosePosition: true, allowEntryOrders: true, requiresW8Ben: true, unitsQuantityType: 'fractional', allowedOrderQuantityType: 'all',
  leverageConfigs: [{ settlementType: 'real', direction: 'long', leverageValues: [1], isPotential: false, minPositionAmount: 10 }] };

// The live Demo lookup of order 13902598, a filled 0.25-unit AAPL buy.
const liveFilledBuy = { orderId: 13902598, status: { id: 3, name: 'Filled', errorCode: 0 }, action: 'open', transaction: 'buy', type: 'limitIOC',
  asset: { symbol: 'AAPL', instrumentId: 1001, currency: 'usd', side: 'long', settlementType: 'REAL', leverage: 1 },
  positionExecutions: [{ positionId: 3384520391, state: 'open', remainingUnits: 0.25, openingData: { orderId: 13902598, units: 0.25 } }] };
const AAPL_OPEN: OpenOrder = { symbol: 'AAPL', instrument: 'etoro:1001', units: 0.25, limitRate: 238.5, stopLossRate: 233.73, takeProfitRate: 248.04 };
const AAPL_ORDER = { orderId: 13902598, instrument: 'etoro:1001' as const, symbol: 'AAPL' };

test('Spec opens: a buy is sent as a limitIOC buy at leverage 1, real settlement, USD, with stop and target, on the Write key', async () => {
  const { broker, calls } = brokerAnswering(() => ({ token: '7f1da128-f516-4710-8474-915566c4b22e', orderId: 13902598, referenceId: REQUEST_ID }));
  assert.deepEqual(await broker.open({ symbol: 'AAPL', instrument: 'etoro:1001', units: 0.25, limitRate: 238.5, stopLossRate: 233.73, takeProfitRate: 248.04 }, REQUEST_ID),
    { orderId: 13902598 });
  assert.equal(calls[0].path, '/api/v2/trading/execution/demo/orders');
  assert.equal(calls[0].requestId, REQUEST_ID);
  assert.deepEqual(calls[0].credentials, WRITE);
  assert.deepEqual(calls[0].body, { action: 'open', transaction: 'buy', instrumentId: 1001, settlementType: 'real', orderType: 'limitIOC', leverage: 1,
    units: 0.25, limitRate: 238.5, orderCurrency: 'usd', stopLossRate: 233.73, takeProfitRate: 248.04, stopLossType: 'fixed' });
});

test('Spec opens: a buy without a stop below and a target above its limit is refused before sending', async () => {
  const { broker, calls } = brokerAnswering(() => ({ orderId: 1 }));
  await assert.rejects(broker.open({ symbol: 'AAPL', instrument: 'etoro:1001', units: 0.25, limitRate: 238.5, stopLossRate: 239, takeProfitRate: 248.04 }, REQUEST_ID), NotSentError);
  await assert.rejects(broker.open({ symbol: 'AAPL', instrument: 'etoro:1001', units: 0.25, limitRate: 238.5, stopLossRate: 233.73, takeProfitRate: 0 }, REQUEST_ID), NotSentError);
  assert.equal(calls.length, 0);
});

test('Practice-desk lesson: a filled buy is confirmed whether its settlement is upper or lower case', async () => {
  const { broker } = brokerAnswering(() => liveFilledBuy);
  assert.deepEqual(await broker.lookupOpen(AAPL_ORDER), { state: 'filled', orderId: 13902598, positionId: 3384520391 });
});

test('Spec status ids: open lookup states by status id', async () => {
  // 12 is PendingTriggeredRate in eToro's Real order lookups.
  const cases: [number, string][] = [[1, 'pending'], [2, 'pending'], [6, 'pending'], [11, 'pending'], [12, 'pending'], [5, 'partial'], [4, 'rejected'], [7, 'cancelled'], [8, 'cancelled'], [99, 'unknown']];
  for (const [id, state] of cases) {
    const { broker } = brokerAnswering(() => ({ orderId: 13902598, status: { id }, positionExecutions: [] }));
    // Only status 11 (waiting for the market) says the exchange is closed, so only it marks a pending lookup.
    const answer = await broker.lookupOpen(AAPL_ORDER);
    assert.equal(answer.state, state, `status ${id}`);
    if (state === 'pending') assert.deepEqual(answer, { state, waitingForMarket: id === 11 }, `status ${id}`);
  }
  for (const id of [9, 10]) {
    const { broker } = brokerAnswering(() => ({ ...liveFilledBuy, status: { id } }));
    assert.deepEqual(await broker.lookupOpen(AAPL_ORDER), { state: 'partial-terminal', orderId: 13902598, positionId: 3384520391 }, `status ${id}`);
  }
});

test('Practice-desk lesson: an open lookup reads the position id spelled positionId or positionID', async () => {
  const { positionId, ...rest } = liveFilledBuy.positionExecutions[0];
  const { broker } = brokerAnswering(() => ({ ...liveFilledBuy, positionExecutions: [{ ...rest, positionID: positionId }] }));
  assert.deepEqual(await broker.lookupOpen(AAPL_ORDER), { state: 'filled', orderId: 13902598, positionId: 3384520391 });
  const { broker: closed } = brokerAnswering(() => ({ ...liveFilledBuy, positionExecutions: [{ ...rest, positionID: positionId, state: 'closed' }] }));
  assert.deepEqual(await closed.lookupOpen(AAPL_ORDER), { state: 'filled-closed', positionId: 3384520391 });
});

test('Practice-desk lesson: a closed execution wins over its remaining units', async () => {
  const { broker } = brokerAnswering(() => ({ ...liveFilledBuy, positionExecutions: [{ ...liveFilledBuy.positionExecutions[0], state: 'closed' }] }));
  assert.deepEqual(await broker.lookupOpen(AAPL_ORDER), { state: 'filled-closed', positionId: 3384520391 });
});

test('Spec lookups: an answer for another order or instrument is unknown', async () => {
  const { broker } = brokerAnswering(() => liveFilledBuy);
  assert.equal((await broker.lookupOpen({ ...AAPL_ORDER, orderId: 13902599 })).state, 'unknown');
  assert.equal((await broker.lookupOpen({ ...AAPL_ORDER, instrument: 'etoro:1002' })).state, 'unknown');
});

test('Spec lookups: an open is looked up by its order number', async () => {
  const { broker, calls } = brokerAnswering(() => liveFilledBuy);
  await broker.lookupOpen(AAPL_ORDER);
  assert.equal(calls[0].path, '/api/v2/trading/info/demo/orders:lookup');
  assert.deepEqual(calls[0].query, { orderId: '13902598' });
  assert.deepEqual(calls[0].credentials, READ);
});

test('Spec status ids: close lookup states by status id', async () => {
  const cases: [number, string][] = [[1, 'pending'], [11, 'pending'], [12, 'pending'], [5, 'partial'], [4, 'rejected'], [7, 'cancelled'], [8, 'cancelled'], [9, 'terminal-partial'], [10, 'terminal-partial'], [99, 'unknown']];
  for (const [statusID, state] of cases) {
    const { broker } = brokerAnswering(() => ({ orderID: 13904638, statusID, positions: [] }));
    assert.equal((await broker.lookupClose(13904638)).state, state, `status ${statusID}`);
  }
});

test('Practice-desk lesson: a filled close is confirmed only once its position has left the portfolio', async () => {
  let positions: unknown[] = [{ positionID: 3384520391, instrumentID: 1001 }];
  const { broker } = brokerAnswering(input => input.path.endsWith('/pnl')
    ? { clientPortfolio: { credit: 99930.14, ordersForOpen: [], orders: [], positions } }
    : { orderID: 13904638, statusID: 3, positions: [{ positionID: 3384520391, units: 0.25, rate: 240.7, occurred: '2026-12-05T15:07:54.088Z' }] });
  assert.deepEqual(await broker.lookupClose(13904638), { state: 'filled', positionId: 3384520391, remainingUnits: 1 });
  positions = [];
  assert.deepEqual(await broker.lookupClose(13904638), { state: 'filled', positionId: 3384520391, remainingUnits: 0 });
});

const recordedOpen = recordedOpenLookup;
const recordedClose = recordedCloseLookup;

// Intent: the Phase 0 telemetry goal - keep the fill eToro reports instead of discarding it.
test('Spec fills: the recorded Demo lookups give the open fill at US$236.44 and the close fill at US$235.69', () => {
  assert.deepEqual(parseOpenLookup(recordedOpen, { orderId: 398209780, instrumentId: 1001, symbol: 'AAPL' }), { state: 'filled-closed', positionId: 3653860078,
    fill: { price: 236.44, units: 0.25, at: '2026-12-04T02:05:06.983Z', conversionRate: 1, feesUsd: 0 } });
  assert.deepEqual(parseCloseLookup(recordedClose, 398282540), { state: 'filled', positionId: 3653860078, remainingUnits: 0,
    fill: { price: 235.69, units: 0.25, at: '2026-12-04T02:21:02.947Z', conversionRate: 1, feesUsd: 0 } });
});

test('Spec fills: an open lookup without a readable average price still settles its state, with no fill', () => {
  const execution = recordedOpen.positionExecutions[0];
  const { avgPrice, ...opening } = execution.openingData;
  assert.equal(avgPrice, 236.44);
  assert.deepEqual(parseOpenLookup({ ...recordedOpen, positionExecutions: [{ ...execution, openingData: opening }] }, { orderId: 398209780, instrumentId: 1001 }),
    { state: 'filled-closed', positionId: 3653860078 });
});

// Intent: a filled London buy's open lookup, which eToro quotes in GBX, settles as a US buy does
// (the follow-up from the live Demo proof of 7 Dec 2026), while an answer that is not the app's buy -
// another order, instrument, symbol, action, side, settlement, leverage or a second execution, as
// the approved adapter spec reads them - still settles nothing.
const LONDON_FILL = { price: 287.4, units: 2.3, at: '2026-12-07T14:38:48Z', conversionRate: 0.0127, feesUsd: 0 };
const LIVE_LOOKUPS: [string, Record<string, any>, { orderId: number; instrumentId: number; symbol: string }, OpenState][] = [
  ['AAPL closed', recordedOpenLookup, { orderId: 398209780, instrumentId: 1001, symbol: 'AAPL' },
    { state: 'filled-closed', positionId: 3653860078, fill: { price: 236.44, units: 0.25, at: '2026-12-04T02:05:06.983Z', conversionRate: 1, feesUsd: 0 } }],
  ['BARC.L open', recordedLondonOpenLookup, { orderId: 398864599, instrumentId: 2013, symbol: 'BARC.L' },
    { state: 'filled', orderId: 398864599, positionId: 3654565959, fill: LONDON_FILL }],
  ['BARC.L closed', recordedLondonClosedLookup, { orderId: 398864599, instrumentId: 2013, symbol: 'BARC.L' },
    { state: 'filled-closed', positionId: 3654565959, fill: LONDON_FILL }],
];
const QUOTE_CURRENCIES = ['USD', 'usd', 'GBX', 'gbx', 'GBp', 'GBP', 'EUR', '', null, undefined];
const NOT_THE_BUY: [string, (answer: Record<string, any>) => void][] = [
  ['another order', answer => { answer.orderId += 1; }],
  ['another instrument', answer => { answer.asset.instrumentId += 1; }],
  ['another symbol', answer => { answer.asset.symbol = 'VOD.L'; }],
  ['a close', answer => { answer.action = 'close'; }],
  ['a sell', answer => { answer.transaction = 'sell'; }],
  ['a short', answer => { answer.asset.side = 'short'; }],
  ['a CFD', answer => { answer.asset.settlementType = 'CFD'; }],
  ['leverage 2', answer => { answer.asset.leverage = 2; }],
  ['two executions', answer => { answer.positionExecutions.push(structuredClone(answer.positionExecutions[0])); }],
];

test('Formal verification (bounded, 3 live lookups x 10 quote currencies x 10 identity cases): the quote currency never changes what a lookup settles, and an answer that is not the buy settles nothing', () => {
  let cases = 0;
  for (const [name, live, expected, reading] of LIVE_LOOKUPS) {
    for (const currency of QUOTE_CURRENCIES) {
      for (const [mismatch, change] of [['the buy', () => {}], ...NOT_THE_BUY] as [string, (answer: Record<string, any>) => void][]) {
        const answer = structuredClone(live);
        if (currency === undefined) delete answer.asset.currency; else answer.asset.currency = currency;
        change(answer);
        assert.deepEqual(parseOpenLookup(answer, expected), mismatch === 'the buy' ? reading : { state: 'unknown' }, `${name}, currency ${currency}, ${mismatch}`);
        cases++;
      }
    }
  }
  assert.equal(cases, 300);
});

test('Spec closes: a close is sent on the v1 Demo route with its instrument and returns the close order number', async () => {
  const { broker, calls } = brokerAnswering(() => ({ token: '7f1da128-f516-4710-8474-915566c4b22e', orderForClose: { orderID: 13904638, statusID: 1 } }));
  assert.deepEqual(await broker.close(3384520391, 'etoro:1001', REQUEST_ID), { orderId: 13904638 });
  assert.equal(calls[0].path, '/api/v1/trading/execution/demo/market-close-orders/positions/3384520391');
  assert.deepEqual(calls[0].body, { InstrumentID: 1001 });
  assert.deepEqual(calls[0].credentials, WRITE);
});

test('Spec cancel and stop edits: both go on the Write key to their v2 Demo routes', async () => {
  const { broker, calls } = brokerAnswering(input => input.method === 'DELETE' ? { token: '7f1da128-f516-4710-8474-915566c4b22e' }
    : { operationId: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890', positionId: 3384520391, referenceId: REQUEST_ID });
  await broker.cancel(13902598, REQUEST_ID);
  await broker.editStops(3384520391, { stopLossRate: 233.73, takeProfitRate: 248.04 }, REQUEST_ID);
  assert.deepEqual(calls.map(call => [call.method, call.path]), [['DELETE', '/api/v2/trading/execution/demo/orders/13902598'], ['PATCH', '/api/v2/trading/demo/positions/3384520391']]);
  assert.deepEqual(calls[1].body, { stopLossRate: 233.73, stopLossType: 'fixed', takeProfitRate: 248.04 });
  assert.ok(calls.every(call => call.credentials === WRITE));
});

test('Practice-desk lesson: the portfolio reads positionID or positionId and subtracts cash set aside for orders', async () => {
  const { broker } = brokerAnswering(() => ({ clientPortfolio: { credit: 99930.14, ordersForOpen: [{ mirrorId: 0, amount: 60.35 }, { mirrorId: 7, amount: 500 }],
    orders: [{ amount: 10.005 }], positions: [{ positionID: 3384520391, instrumentID: 1001, units: 0.25, openRate: 241.4, stopLossRate: 0, takeProfitRate: 0 },
      { positionId: 3384520392, instrumentId: 1002 }] } }));
  const portfolio = await broker.portfolio();
  assert.equal(portfolio.cashCents, 9993014 - 6035 - 1001);
  assert.deepEqual(portfolio.positions.map(position => position.positionId), [3384520391, 3384520392]);
  assert.equal(portfolio.positions[0].instrument, 'etoro:1001');
});

test('Practice-desk lesson: eligibility accepts both the documented and the live spellings', async () => {
  const documented = { ...liveAapl, symbol: 'MSFT', instrumentId: 1004, unitsQuantityType: 'FractionalUnits', allowedOrderQuantityType: 'Both',
    leverageConfigs: [{ settlementType: 'REAL', direction: 'LONG', leverageValues: [1], isPotential: false, minPositionAmount: 10 }] };
  const { broker, calls } = brokerAnswering(() => ({ currency: 'usd', eligibilities: [liveAapl, documented] }));
  const [aapl, msft, vod] = await broker.eligibility(['AAPL', 'MSFT', 'VOD.L']);
  assert.deepEqual(calls[0].body, { symbols: ['AAPL', 'MSFT', 'VOD.L'], currency: 'USD' });
  assert.deepEqual(aapl, { symbol: 'AAPL', instrument: 'etoro:1001', canOpen: true, canClose: true, allowOpenPosition: true, allowEntryOrders: true,
    fractionalUnits: true, maxUnits: 5841, minimumCents: 1000, allowedOrderQuantityType: 'all', unitsQuantityType: 'fractional' });
  assert.equal(msft.canOpen, true);
  assert.equal(msft.fractionalUnits, true);
  assert.equal(vod.canOpen, false);
  assert.equal(vod.instrument, null);
});

test('Spec eligibility: a stock that takes no limit orders cannot be opened and says why', async () => {
  const { broker } = brokerAnswering(() => ({ currency: 'usd', eligibilities: [{ ...liveAapl, allowEntryOrders: false }] }));
  const [aapl] = await broker.eligibility(['AAPL']);
  assert.equal(aapl.canOpen, false);
  assert.equal(aapl.allowOpenPosition, true);
  assert.equal(aapl.allowEntryOrders, false);
});

// Intent: a Real engine buys only in the regular session, and allowEntryOrders is eToro's flag for
// sending an open order while the market is closed, so a Real engine does not require it.
test('Spec eligibility: on the Real account a stock open in its session can be bought with allowEntryOrders false', async () => {
  const { broker } = brokerAnswering(() => ({ currency: 'usd', eligibilities: [{ ...liveAapl, allowEntryOrders: false }] }), 'real');
  const [aapl] = await broker.eligibility(['AAPL']);
  assert.deepEqual([aapl.canOpen, aapl.allowEntryOrders], [true, false]);
  const { broker: closedToOpens } = brokerAnswering(() => ({ currency: 'usd', eligibilities: [{ ...liveAapl, allowEntryOrders: false, allowOpenPosition: false }] }), 'real');
  assert.equal((await closedToOpens.eligibility(['AAPL']))[0].canOpen, false);
});

test('Practice-desk lesson: two eligible leverage configurations leave the stock closed to new orders', async () => {
  const config = liveAapl.leverageConfigs[0];
  const { broker } = brokerAnswering(() => ({ currency: 'usd', eligibilities: [{ ...liveAapl, leverageConfigs: [config, { ...config, minPositionAmount: 100 }] }] }));
  assert.equal((await broker.eligibility(['AAPL']))[0].canOpen, false);
});

test('Spec market data: search keeps exact symbol matches, rates and candles keep their prices', async () => {
  const { broker, calls } = brokerAnswering(input => {
    if (input.path.endsWith('/search')) return { page: 1, pageSize: 2, totalItems: 2, items: [
      { instrumentId: 2045, internalSymbolFull: 'VOD.L', displayname: 'Vodafone Group', exchangeID: 7, isCurrentlyTradable: true, currentRate: 67.75 },
      { instrumentId: 9999, internalSymbolFull: 'VOD.L.X', displayname: 'Other', exchangeID: 7, isCurrentlyTradable: true, currentRate: 1 }] };
    if (input.path.endsWith('/rates')) return { rates: [{ instrumentID: 2045, ask: 67.8, bid: 67.75, lastExecution: 67.75, date: '2026-12-05T11:59:58Z', priceRateID: 1 }] };
    return { interval: 'OneDay', candles: [{ instrumentId: 2045, candles: [{ instrumentID: 2045, fromDate: '2026-12-04T00:00:00Z', open: 68.8, high: 68.85, low: 67.55, close: 67.75, volume: 10652773 }] }] };
  });
  assert.deepEqual(await broker.search('VOD.L'), [{ instrumentId: 2045, symbol: 'VOD.L', displayName: 'Vodafone Group', exchangeId: 7, isCurrentlyTradable: true, currentRate: 67.75 }]);
  assert.deepEqual(await broker.rates([2045]), [{ instrumentId: 2045, ask: 67.8, bid: 67.75, lastExecution: 67.75, date: '2026-12-05T11:59:58Z' }]);
  const candles = await broker.candles(2045, 'OneDay', 5);
  assert.deepEqual(candles, { bars: [{ fromDate: '2026-12-04T00:00:00Z', open: 68.8, high: 68.85, low: 67.55, close: 67.75, volume: 10652773 }], rejected: 0 });
  assert.deepEqual(calls[0].query, { fields: 'instrumentId,internalSymbolFull,displayname,exchangeID,isCurrentlyTradable,currentRate', internalSymbolFull: 'VOD.L' });
  assert.deepEqual(calls.map(call => call.path), ['/api/v1/market-data/search', '/api/v1/market-data/instruments/rates', '/api/v1/market-data/instruments/2045/history/candles/desc/OneDay/5']);
  assert.ok(calls.every(call => call.credentials === READ));
});

test('Spec market data: a candle whose date cannot be read is dropped, and the other bars are kept', async () => {
  const good = { instrumentID: 2045, fromDate: '2026-12-04T00:00:00Z', open: 68.8, high: 68.85, low: 67.55, close: 67.75, volume: 10652773 };
  const { broker } = brokerAnswering(() => ({ interval: 'OneDay', candles: [{ instrumentId: 2045, candles: [{ ...good, fromDate: 'not a date' }, good] }] }));
  const candles = await broker.candles(2045, 'OneDay', 5);
  // The answer says one bar was dropped, so the poller and the probe can report it as incomplete.
  assert.deepEqual(candles, { bars: [{ fromDate: '2026-12-04T00:00:00Z', open: 68.8, high: 68.85, low: 67.55, close: 67.75, volume: 10652773 }], rejected: 1 });
});

test('Spec market data: instrument metadata keeps its id, symbol, exchange and price source', async () => {
  // Shape and field spelling from eToro's instrument display data reference.
  const { broker, calls } = brokerAnswering(() => ({ instrumentDisplayDatas: [
    { instrumentID: 1001, instrumentDisplayName: 'Apple', instrumentTypeID: 5, exchangeID: 4, symbolFull: 'AAPL', stocksIndustryId: 8, priceSource: 'Nasdaq', hasExpirationDate: false, isInternalInstrument: false, images: [] },
    { instrumentDisplayName: 'No id' }] }));
  assert.deepEqual(await broker.instruments([1001]), [{ instrumentId: 1001, symbol: 'AAPL', displayName: 'Apple', exchangeId: 4, instrumentTypeId: 5, priceSource: 'Nasdaq' }]);
  assert.equal(calls[0].path, '/api/v1/market-data/instruments');
  assert.deepEqual(calls[0].query, { instrumentIds: '1001' });
  assert.equal(calls[0].credentials, READ);
});

test('Spec keys: a missing Write key stops an order before it is sent', async () => {
  const calls: SendInput[] = [];
  const broker = createEtoroBroker({ vault: { read: async () => READ, write: async () => { throw new Error('missing'); } }, send: async input => { calls.push(input); return {}; } });
  await assert.rejects(broker.cancel(13902598, REQUEST_ID), NotSentError);
  assert.equal(calls.length, 0);
});

// The risk engine takes from cash only the part of an unsettled order's cost eToro has not already
// held for it, so the portfolio names each held order with the amount held.
test('Spec portfolio: the holds taken out of cash are listed by order number and amount, copy-trading holds left out', async () => {
  const { broker } = brokerAnswering(() => ({ clientPortfolio: { credit: 99930.14,
    ordersForOpen: [{ mirrorId: 0, amount: 60.35, orderID: 13902598 }, { mirrorId: 7, amount: 500, orderID: 13902601 }],
    orders: [{ amount: 10.005, orderId: 13902599 }, { amount: 5 }], positions: [] } }));
  const portfolio = await broker.portfolio();
  // US$10.005 held is rounded up to 1,001 cents, as cash is rounded down.
  assert.deepEqual(portfolio.heldOrders, [{ orderId: 13902598, cents: 6035 }, { orderId: 13902599, cents: 1001 }]);
  assert.equal(portfolio.cashCents, 9993014 - 6035 - 1001 - 500);
});

test('Spec orders: an open and a close hand their last check to the transport with the write', async () => {
  const { broker, calls } = brokerAnswering(input => input.method === 'POST' && input.path.endsWith('/orders') ? { orderId: 13902598 }
    : { token: '7f1da128-f516-4710-8474-915566c4b22e', orderForClose: { orderID: 13904638, statusID: 1 } });
  const guard = () => {};
  await broker.open({ symbol: 'AAPL', instrument: 'etoro:1001', units: 0.25, limitRate: 238.5, stopLossRate: 233.73, takeProfitRate: 248.04 }, REQUEST_ID, guard);
  await broker.close(3384520391, 'etoro:1001', REQUEST_ID, guard);
  assert.deepEqual(calls.map(call => call.beforeWrite), [guard, guard]);
});

// Instruments of other venues, and eToro spellings that name no eToro instrument, in the shapes
// those venues use.
const NOT_ETORO: InstrumentKey[] = ['alpaca:AAPL', 'alpaca:1001', 'ibkr:265598', 'etoro-x:1001', 'etoro:AAPL', 'etoro:01001', 'etoro:1001.5'];

test('Formal verification (bounded, 7 keys x open, close and open lookup): the eToro adapter sends nothing and reads no key for an instrument of another venue', async () => {
  for (const key of NOT_ETORO) {
    const keysRead: string[] = [];
    const calls: SendInput[] = [];
    const broker = createEtoroBroker({
      vault: { read: async () => { keysRead.push('read'); return READ; }, write: async () => { keysRead.push('write'); return WRITE; } },
      send: async input => { calls.push(input); return {}; },
    });
    await assert.rejects(broker.open({ ...AAPL_OPEN, instrument: key }, REQUEST_ID), NotSentError, `open ${key}`);
    await assert.rejects(broker.close(3384520391, key, REQUEST_ID), NotSentError, `close ${key}`);
    assert.deepEqual(await broker.lookupOpen({ ...AAPL_ORDER, instrument: key }), { state: 'unknown' }, `lookup ${key}`);
    assert.deepEqual(calls, [], key);
    assert.deepEqual(keysRead, [], key);
  }
});

test('Spec keys: the eToro adapter names its instruments etoro: and its own ids, and reads back only those', async () => {
  const { broker } = brokerAnswering(() => ({}));
  assert.equal(broker.venue, 'etoro');
  assert.equal(broker.key(1001), 'etoro:1001');
  assert.equal(broker.native('etoro:1001'), 1001);
  for (const key of [...NOT_ETORO, null]) assert.equal(broker.native(key), null, String(key));
});

// Intent: record the closes eToro makes itself at a position's stop loss or take profit, with the
// close rate, time, exit reason and realized US dollar P&L. eToro's history names no reason, so a
// long trade closed at or under its stop is a stop-loss exit, at or over its target a take-profit
// exit, and anywhere between another close.
test('Spec venue closes: a closed trade is read with its close rate, time, net profit and the exit its close rate shows', () => {
  const stops = { stopLossRate: 231.73, takeProfitRate: 245.53 };
  const { trades, rows } = parseTradeHistory([
    documentedHistoryTrade({ positionId: 3653860078, closeRate: 231.73, closeTimestamp: '2026-12-04T14:31:05.112Z', ...stops }),
    documentedHistoryTrade({ positionId: 3653860079, closeRate: 229.95, closeTimestamp: '2026-12-04T14:31:05.112Z', ...stops }),
    documentedHistoryTrade({ positionId: 3653860080, closeRate: 245.53, closeTimestamp: '2026-12-04T15:02:41.530Z', ...stops }),
    documentedHistoryTrade({ positionId: 3653860081, closeRate: 247.1, closeTimestamp: '2026-12-04T15:02:41.530Z', ...stops }),
    documentedHistoryTrade({ positionId: 3653860082, closeRate: 235.69, closeTimestamp: '2026-12-04T02:21:02.947Z', ...stops }),
  ]);
  assert.equal(rows, 5);
  // At the stop, gapped under it, at the target, over it, and between the two.
  assert.deepEqual(trades.map(trade => [trade.positionId, trade.exit]), [[3653860078, 'stop-loss'], [3653860079, 'stop-loss'],
    [3653860080, 'take-profit'], [3653860081, 'take-profit'], [3653860082, 'other']]);
  // 0.25 x (231.73 - 236.44) = -US$1.1775.
  assert.deepEqual(trades[0], { positionId: 3653860078, instrument: 'etoro:1001', units: 0.25, closeRate: 231.73,
    closedAt: '2026-12-04T14:31:05.112Z', stopLossRate: 231.73, takeProfitRate: 245.53, exit: 'stop-loss', netProfitUsd: -1.1775, feesUsd: 0 });
});

// Intent (review finding): eToro's live history writes a trade's stop as 0.0001 and its target as 0
// where it holds neither; the trade reads with no stop and no target, as another close.
test("Spec venue closes: eToro's live row with its placeholders for no stop and no target reads with neither, as another close", () => {
  assert.deepEqual(parseTradeHistory([recordedHistoryTrade]), { rows: 1, trades: [{ positionId: 3653860078, instrument: 'etoro:1001', units: 0.25,
    closeRate: 235.69, closedAt: '2026-12-04T02:21:02.947Z', stopLossRate: null, takeProfitRate: null, exit: 'other', netProfitUsd: -0.19, feesUsd: 0 }] });
});

// Intent: only long, unleveraged trades are this app's, the only kind its buys open.
test('Spec venue closes: a short, leveraged or unreadable trade is left out but still counted as a row', () => {
  const trade = documentedHistoryTrade({ positionId: 3653860078, closeRate: 231.73, closeTimestamp: '2026-12-04T14:31:05.112Z', stopLossRate: 231.73, takeProfitRate: 245.53 });
  const { trades, rows } = parseTradeHistory([{ ...trade, isBuy: false }, { ...trade, leverage: 2 }, { ...trade, closeRate: null },
    { ...trade, closeTimestamp: 'not a time' }, { ...trade, netProfit: '1.2' }, null, trade]);
  assert.equal(rows, 7);
  assert.deepEqual(trades.map(item => item.positionId), [3653860078]);
  assert.throws(() => parseTradeHistory({ trades: [trade] }), /Incomplete trade history/);
});

// Intent (review finding): a trade is read on the fields the journal records, so a row without its
// open rate, which nothing records, is still read rather than leaving its position waiting.
test('Spec venue closes: a trade without its open rate is still read', () => {
  const trade = documentedHistoryTrade({ positionId: 3653860078, closeRate: 231.73, closeTimestamp: '2026-12-04T14:31:05.112Z', stopLossRate: 231.73, takeProfitRate: 245.53 });
  assert.deepEqual(parseTradeHistory([{ ...trade, openRate: undefined }]).trades.map(item => [item.positionId, item.exit, item.netProfitUsd]),
    [[3653860078, 'stop-loss', -1.1775]]);
});

// Intent: the history read stays inside eToro's shared 60-a-minute budget: pages of 100, read on
// only while a page comes back full, and at most 10 pages a read.
test('Spec venue closes: the Demo history is read on the Read key from minDate, a page of 100 at a time, until a page is not full', async () => {
  const page = (first: number, count: number) => Array.from({ length: count }, (_, index) =>
    documentedHistoryTrade({ positionId: first + index, closeRate: 235.69, closeTimestamp: '2026-12-04T02:21:02.947Z', stopLossRate: 231.73, takeProfitRate: 245.53 }));
  const { broker, calls } = brokerAnswering(input => input.query!.page === '1' ? page(3653860000, 100) : page(3653870000, 37));
  const trades = await broker.closedPositions('2026-12-03');
  assert.equal(trades.length, 137);
  assert.deepEqual(calls.map(call => [call.method, call.path, call.query]), [
    ['GET', '/api/v1/trading/info/trade/demo/history', { minDate: '2026-12-03', page: '1', pageSize: '100' }],
    ['GET', '/api/v1/trading/info/trade/demo/history', { minDate: '2026-12-03', page: '2', pageSize: '100' }]]);
  for (const call of calls) assert.deepEqual(call.credentials, READ);

  const { broker: long, calls: longCalls } = brokerAnswering(input => page(3653860000 + 100 * Number(input.query!.page), 100));
  assert.equal((await long.closedPositions('2026-12-03')).length, 1000);
  assert.equal(longCalls.length, 10);
});

// Intent: the Real engine's goal - fix the close lookup inside eToro's 10-second portfolio cache. A
// position closed moments ago can still be listed; that reads as the close still pending, and only
// a position listed well after the close's execution has units left.
test('Spec close lookup: a filled close whose position is still listed reads pending within the portfolio cache, then units left', async () => {
  const occurred = '2026-12-05T15:07:54.088Z';
  let nowMs = Date.parse(occurred) + 9_000;
  const calls: SendInput[] = [];
  const broker = createEtoroBroker({ vault: { read: async () => READ, write: async () => WRITE }, now: () => nowMs,
    send: async input => { calls.push(input); return input.path.endsWith('/pnl')
      ? { clientPortfolio: { credit: 99930.14, ordersForOpen: [], orders: [], positions: [{ positionID: 3384520391, instrumentID: 1001 }] } }
      : { orderID: 13904638, statusID: 3, positions: [{ positionID: 3384520391, units: 0.25, rate: 240.7, occurred }] }; } });
  assert.deepEqual(await broker.lookupClose(13904638), { state: 'pending' });
  nowMs = Date.parse(occurred) + 16_000;
  assert.deepEqual(await broker.lookupClose(13904638), { state: 'filled', positionId: 3384520391, remainingUnits: 1 });
});

// Intent: the Real engine's goal - Real routes from eToro's documentation; the Real close body
// spells InstrumentId where Demo's spells InstrumentID.
test('Spec Real routes: a Real broker opens, closes and looks up on the Real routes, with the Real close body', async () => {
  const calls: SendInput[] = [];
  const broker = createEtoroBroker({ vault: { read: async () => READ, write: async () => WRITE }, environment: 'real',
    send: async input => { calls.push(input); return input.path.includes('market-close-orders') ? { orderForClose: { orderID: 13904638 } } : { orderId: 13902598 }; } });
  await broker.open(AAPL_OPEN, REQUEST_ID);
  await broker.close(3384520391, 'etoro:1001', REQUEST_ID);
  await broker.lookupOpen(AAPL_ORDER);
  assert.deepEqual(calls.map(call => `${call.method} ${call.path}`), ['POST /api/v2/trading/execution/orders',
    'POST /api/v1/trading/execution/market-close-orders/positions/3384520391', 'GET /api/v2/trading/info/orders:lookup']);
  assert.deepEqual(calls[1].body, { InstrumentId: 1001 });
  assert.equal(broker.capabilities.account, 'real');
});

// Intent: the Real engine's goal - ask eToro's costs endpoint before each buy. Its answer lists each
// charge as money in a currency, as eToro's documentation shows.
test('Spec costs: a Real broker asks the costs route for the buy it would send and reads each charge as money', async () => {
  const calls: SendInput[] = [];
  const broker = createEtoroBroker({ vault: { read: async () => READ, write: async () => WRITE }, environment: 'real',
    send: async input => { calls.push(input); return { instrumentId: 1001, costs: [{ costType: 'marketSpread', value: 0.09, currency: 'USD' }, { costType: 'markup', value: 0, currency: 'USD' }] }; } });
  assert.deepEqual(await broker.quoteCosts!(AAPL_OPEN), { charges: [{ kind: 'marketSpread', amount: 0.09, currency: 'USD' }, { kind: 'markup', amount: 0, currency: 'USD' }] });
  assert.equal(calls[0].path, '/api/v2/trading/info/costs');
  assert.deepEqual(calls[0].credentials, READ);
  assert.deepEqual(calls[0].body, { action: 'open', transaction: 'buy', instrumentId: 1001, settlementType: 'real', orderType: 'limitIOC', leverage: 1,
    units: 0.25, orderCurrency: 'usd', limitRate: 238.5, stopLossRate: 233.73, takeProfitRate: 248.04 });
  // A Demo broker asks no costs: eToro lists no Demo costs route.
  assert.equal(createEtoroBroker({ vault: { read: async () => READ, write: async () => WRITE }, send: async () => ({}) }).quoteCosts, undefined);
});

// Intent: the Real engine's goal - read both mirrorId spellings, and a holding the Real engine cannot
// read never stops it.
test('Spec Real portfolio: copy-trading holds spelled mirrorID or mirrorId are left out of cash, and an unreadable holding is skipped', async () => {
  const answer = { clientPortfolio: { credit: 250.5, orders: [], ordersForOpen: [{ mirrorID: 0, amount: 40, orderID: 13902598 }, { mirrorID: 7, amount: 500 }, { mirrorId: 9, amount: 300 }],
    positions: [{ positionID: 3384520391, instrumentID: 1001, units: 0.2 }, { instrumentID: 1004, units: 1 }] } };
  const real = createEtoroBroker({ vault: { read: async () => READ, write: async () => WRITE }, environment: 'real', send: async () => answer });
  const read = await real.portfolio();
  assert.equal(read.cashCents, 21_050);
  assert.deepEqual(read.positions.map(position => position.positionId), [3384520391]);
  // A Demo read still refuses the unreadable holding, as it did before.
  const demo = createEtoroBroker({ vault: { read: async () => READ, write: async () => WRITE }, send: async () => answer });
  await assert.rejects(demo.portfolio(), /Incomplete position/);
});