// Intent: the approved adapter spec - the SQLite journal saves each intent before send; an unknown
// outcome is looked up by order number, never resent; reconcile every minute.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inspect } from 'node:util';
import { claimStore } from '../environment.ts';
import { openJournal, startReconciler, RECONCILE_INTERVAL_MS, UNRESOLVED, stuckReason } from './journal.ts';
import type { Intent, Journal, Lookups } from './journal.ts';
import { createEtoroBroker, parseCloseLookup, parseOpenLookup, parseTradeHistory } from '../broker/adapters/etoro/broker.ts';
import { documentedHistoryTrade } from '../broker/adapters/etoro/documented-history.ts';
import { RECORDED_CLOSE_ORDER_ID, RECORDED_LONDON_ORDER, RECORDED_LONDON_POSITION_ID, RECORDED_OPEN_ORDER, RECORDED_POSITION_ID, recordedCloseLookup,
  recordedHistoryTrade, recordedLondonClosedLookup, recordedLondonHistoryTrade, recordedLondonOpenLookup, recordedOpenLookup } from '../broker/adapters/etoro/recorded-lookups.ts';
import type { InstrumentKey, OpenOrder, OpenState } from '../broker/adapter.ts';
import { createTransport } from '../broker/adapters/etoro/transport.ts';
import { BrokerStatusError, BrokerUnconfirmedError } from '../broker/errors.ts';
import { scriptedRequest } from '../broker/test-request.ts';
import type { Answer, Sent } from '../broker/test-request.ts';

const AAPL: OpenOrder = { symbol: 'AAPL', instrument: 'etoro:1001', units: 0.25, limitRate: 238.5, stopLossRate: 233.73, takeProfitRate: 248.04 };
const MSFT: OpenOrder = { symbol: 'MSFT', instrument: 'etoro:1004', units: 0.5, limitRate: 410.2, stopLossRate: 401.99, takeProfitRate: 426.6 };
const keys = { read: async () => ({ app: 'example-public-key', user: 'example-demo-read-key' }), write: async () => ({ app: 'example-public-key', user: 'example-demo-write-key' }) };
// The live Demo lookup of order 13902598, a filled 0.25-unit AAPL buy.
const liveFilledBuy = { orderId: 13902598, status: { id: 3, name: 'Filled', errorCode: 0 }, action: 'open', transaction: 'buy', type: 'limitIOC',
  asset: { symbol: 'AAPL', instrumentId: 1001, currency: 'usd', side: 'long', settlementType: 'REAL', leverage: 1 },
  positionExecutions: [{ positionId: 3384520391, state: 'open', remainingUnits: 0.25, openingData: { orderId: 13902598, units: 0.25 } }] };

function tempDir(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-journal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Spec journal journey: lost answers, a restart and reconciliation never send an order twice', async t => {
  const path = join(tempDir(t), 'journal.sqlite');
  const creates = (sent: Sent[]) => sent.filter(entry => entry.method === 'POST' && entry.url.pathname === '/api/v2/trading/execution/demo/orders');
  let savedBeforeSend = 0;
  const answer = (entry: Sent): Answer => {
    if (entry.method === 'POST') {
      // The intent must already be in SQLite when the order leaves.
      const id = entry.headers['x-request-id'];
      const reader = new DatabaseSync(path);
      if (reader.prepare('SELECT 1 FROM intents WHERE id = ?').get(id)) savedBeforeSend++;
      reader.close();
      const body = JSON.parse(entry.body);
      return body.instrumentId === 1001 ? { status: 200, body: '{"token":"7f1da128-f516-4710-8474-915566c4b22e","orderId":13902598}' } : 'network-error';
    }
    if (entry.url.pathname.endsWith('orders:lookup')) return { status: 200, body: JSON.stringify(liveFilledBuy) };
    return { status: 500 };
  };
  const { request, sent } = scriptedRequest(answer);
  const broker = createEtoroBroker({ send: createTransport({ request }), vault: keys });

  let journal = openJournal(path);
  const aapl = await journal.submitOpen(broker, AAPL);
  const msft = await journal.submitOpen(broker, MSFT);
  assert.equal(aapl.state, 'accepted');
  assert.equal(aapl.orderId, 13902598);
  assert.equal(msft.state, 'unknown');
  assert.equal(msft.orderId, null);
  await assert.rejects(journal.submitOpen(broker, MSFT), /unresolved intent already covers instrument:etoro:1004/);
  journal.close();

  journal = openJournal(path);
  const open = await journal.reconcile(broker);
  assert.equal(journal.get(aapl.id)!.state, 'filled');
  assert.equal(journal.get(aapl.id)!.positionId, 3384520391);
  assert.deepEqual(open.map(intent => intent.id), [msft.id]);
  await journal.reconcile(broker);
  assert.equal(creates(sent).length, 2);
  assert.equal(savedBeforeSend, 2);
  assert.equal(sent.filter(entry => entry.url.pathname.endsWith('orders:lookup')).length, 1);
  assert.deepEqual(sent.filter(entry => entry.url.pathname.endsWith('orders:lookup')).map(entry => entry.url.searchParams.get('orderId')), ['13902598']);
  journal.close();
});

// Intent: the Phase 0 telemetry goal - each fill keeps its price, units and time, the buy its
// slippage against its limit and its attribution, and the close its exit reason and realized P&L.
test('Spec fills: a buy and its close looked up from the recorded Demo answers keep slippage, attribution, exit reason and realized P&L', async t => {
  const journal = openJournal(join(tempDir(t), 'journal.sqlite'));
  const lookups: Lookups = {
    lookupOpen: async expected => parseOpenLookup(recordedOpenLookup, { ...expected, instrumentId: RECORDED_OPEN_ORDER.instrumentId }),
    lookupClose: async orderId => parseCloseLookup(recordedCloseLookup, orderId),
    portfolio: async () => ({ cashCents: 10_001_762, heldOrders: [], positions: [] }),
    closedPositions: async () => [],
  };
  const buy = await journal.submitOpen({ open: async () => ({ orderId: RECORDED_OPEN_ORDER.orderId }) },
    { symbol: 'AAPL', instrument: 'etoro:1001', units: 0.25, limitRate: RECORDED_OPEN_ORDER.limitRate, stopLossRate: 231.73, takeProfitRate: 245.53 });
  journal.recordAttribution(buy.id, { strategyId: 'plan:claude-api', planSeq: 3, entryCondition: 'breakout_above_prior_high', conviction: 0.8,
    gitHead: '5719688d1f6bb3d0e1b5c0f8f1e0c2a4b6d8e0f2', riskConfigSha256: 'a'.repeat(64) });
  await journal.reconcile(lookups);
  assert.equal(journal.get(buy.id)!.state, 'filled-closed');

  const close = await journal.submitClose({ close: async () => ({ orderId: RECORDED_CLOSE_ORDER_ID }) }, RECORDED_POSITION_ID, 'etoro:1001');
  journal.recordAttribution(close.id, { exitReason: 'news-early-exit' });
  await journal.reconcile(lookups);
  assert.equal(journal.get(close.id)!.state, 'closed');

  const [closeFill, openFill] = journal.fills();
  // (236.44 - 245) / 245 = -3.4939%, so -349.39 bps: the buy filled under its limit.
  assert.deepEqual(openFill, { ...openFill, kind: 'open', symbol: 'AAPL', instrument: 'etoro:1001', price: 236.44, units: 0.25,
    executedAt: '2026-12-04T02:05:06.983Z', slippageBps: -349.39, realizedPnlCents: null, strategyId: 'plan:claude-api', planSeq: 3,
    entryCondition: 'breakout_above_prior_high', conviction: 0.8, gitHead: '5719688d1f6bb3d0e1b5c0f8f1e0c2a4b6d8e0f2', riskConfigSha256: 'a'.repeat(64) });
  // 0.25 x (235.69 - 236.44) = -US$0.1875, which rounds to -19 cents.
  assert.equal(closeFill.kind, 'close');
  assert.equal(closeFill.symbol, 'AAPL');
  assert.equal(closeFill.instrument, 'etoro:1001');
  assert.equal(closeFill.price, 235.69);
  assert.equal(closeFill.executedAt, '2026-12-04T02:21:02.947Z');
  assert.equal(closeFill.realizedPnlCents, -19);
  assert.equal(closeFill.exitReason, 'news-early-exit');
  assert.equal(closeFill.slippageBps, null);

  // Another lookup round of the same orders records nothing new.
  await journal.reconcile(lookups);
  assert.equal(journal.fills().length, 2);
  journal.close();
});

// Intent: the Phase 0 telemetry goal - the dashboard lists each fill by its stock. A buy whose lookup
// carried no openingData keeps no fill, so its close's row names the stock from the buy itself and
// has no realized P&L.
test('Spec fills: a close of a buy that kept no fill still names its stock and has no realized P&L', async t => {
  const journal = openJournal(join(tempDir(t), 'journal.sqlite'));
  const openNoFill = structuredClone(recordedOpenLookup);
  (openNoFill.positionExecutions[0] as Record<string, unknown>).openingData = { orderId: RECORDED_OPEN_ORDER.orderId };
  const lookups: Lookups = {
    lookupOpen: async expected => parseOpenLookup(openNoFill, { ...expected, instrumentId: RECORDED_OPEN_ORDER.instrumentId }),
    lookupClose: async orderId => parseCloseLookup(recordedCloseLookup, orderId),
    portfolio: async () => ({ cashCents: 10_001_762, heldOrders: [], positions: [] }),
    closedPositions: async () => [],
  };
  await journal.submitOpen({ open: async () => ({ orderId: RECORDED_OPEN_ORDER.orderId }) },
    { symbol: 'AAPL', instrument: 'etoro:1001', units: 0.25, limitRate: RECORDED_OPEN_ORDER.limitRate, stopLossRate: 231.73, takeProfitRate: 245.53 });
  await journal.reconcile(lookups);
  await journal.submitClose({ close: async () => ({ orderId: RECORDED_CLOSE_ORDER_ID }) }, RECORDED_POSITION_ID, 'etoro:1001');
  await journal.reconcile(lookups);

  const rows = journal.fills();
  assert.deepEqual(rows.map(row => [row.kind, row.symbol, row.price, row.realizedPnlCents]), [['close', 'AAPL', 235.69, null]]);
  journal.close();
});

// Intent: a filled London buy's open lookup, which eToro quotes in GBX, settles in the order journal
// as filled with its position and fill, as a US buy does, so its stock is no longer locked and the
// close eToro later makes is recorded (the follow-up from the live Demo proof of 7 Dec 2026).
test("Spec fills: a London buy settles from eToro's live lookups with its fill in pence, and eToro's close of it is then recorded", async t => {
  const journal = openJournal(join(tempDir(t), 'journal.sqlite'));
  const { orderId, instrumentId, symbol, ...sent } = RECORDED_LONDON_ORDER;
  let lookup: Record<string, any> = recordedLondonOpenLookup;
  let positions = [{ positionId: RECORDED_LONDON_POSITION_ID, instrument: 'etoro:2013' as InstrumentKey, units: 2.3, openRate: 287.4, stopLossRate: 286.25, takeProfitRate: 288.95 }];
  let history: unknown[] = [];
  const lookups: Lookups = {
    lookupOpen: async expected => parseOpenLookup(lookup, { ...expected, instrumentId }),
    lookupClose: async () => ({ state: 'unknown' }),
    portfolio: async () => ({ cashCents: 9_998_767, heldOrders: [], positions }),
    closedPositions: async () => parseTradeHistory(history).trades,
  };
  const buy = await journal.submitOpen({ open: async () => ({ orderId }) }, { symbol, instrument: 'etoro:2013', ...sent });

  assert.deepEqual(await journal.reconcile(lookups), []);
  assert.equal(journal.get(buy.id)!.state, 'filled');
  assert.equal(journal.get(buy.id)!.positionId, 3654565959);
  const [openFill] = journal.fills();
  // (287.40 - 288.20) / 288.20 = -0.27759%, so -27.76 bps: the buy filled under its limit, both in pence.
  assert.deepEqual(openFill, { ...openFill, intentId: buy.id, kind: 'open', symbol: 'BARC.L', instrument: 'etoro:2013', orderId: 398864599, positionId: 3654565959,
    price: 287.4, units: 2.3, conversionRate: 0.0127, feesUsd: 0, executedAt: '2026-12-07T14:38:48Z', slippageBps: -27.76, realizedPnlCents: null });

  // eToro closed the position at its target: the lookup reads closed, the portfolio no longer lists
  // it and the closed-trade history does.
  lookup = recordedLondonClosedLookup;
  positions = [];
  history = [recordedLondonHistoryTrade];
  await journal.reconcile(lookups);
  assert.equal(journal.get(buy.id)!.state, 'filled-closed');
  const [closeFill] = journal.fills();
  assert.deepEqual(closeFill, { ...closeFill, intentId: null, kind: 'close', symbol: 'BARC.L', positionId: 3654565959, price: 288.97, units: 2.3,
    executedAt: '2026-12-07T14:46:04.673Z', exitReason: 'venue-take-profit', realizedPnlCents: 5 });
  assert.equal(journal.fills().length, 2);
  assert.deepEqual(journal.awaitingCloseRecord(), []);
  journal.close();
});

// Intent: the approved Real loss limits measure the bot's own book from verified fill cost, and a
// hold on an unknown cost clears once eToro supplies it; Demo, which has no such hold, keeps its
// reads as they were (review of the Real engine). eToro's first answer for a listed London buy
// carries no conversion rate; a later one carries it.
test("Spec fills: on Real, a listed buy whose first answer had no conversion rate is looked up again until its fill is recorded, then no more; Demo does not look it up again", async t => {
  const dir = tempDir(t);
  const journal = openJournal(join(dir, 'journal.sqlite'), undefined, { recoverOwnBook: true });
  const { orderId, instrumentId, symbol, ...sent } = RECORDED_LONDON_ORDER;
  const complete = recordedLondonOpenLookup as Record<string, any>;
  const [execution] = complete.positionExecutions;
  const { avgConversionRate, ...openingWithoutRate } = execution.openingData;
  let lookup: Record<string, any> = { ...complete, positionExecutions: [{ ...execution, openingData: openingWithoutRate }] };
  let asked = 0;
  const lookups: Lookups = {
    lookupOpen: async expected => { asked += 1; return parseOpenLookup(lookup, { ...expected, instrumentId }); },
    lookupClose: async () => ({ state: 'unknown' }),
    portfolio: async () => ({ cashCents: 9_998_767, heldOrders: [], positions: [{ positionId: RECORDED_LONDON_POSITION_ID, instrument: 'etoro:2013' as InstrumentKey,
      units: 2.3, openRate: 287.4, stopLossRate: 286.25, takeProfitRate: 288.95 }] }),
    closedPositions: async () => [],
  };
  const buy = await journal.submitOpen({ open: async () => ({ orderId }) }, { symbol, instrument: 'etoro:2013', ...sent });

  await journal.reconcile(lookups);
  assert.equal(journal.get(buy.id)!.state, 'filled');
  assert.deepEqual(journal.fills(), []);
  assert.deepEqual([...journal.heldUnits()], [[RECORDED_LONDON_POSITION_ID, null]]);

  let before = asked;
  await journal.reconcile(lookups);
  assert.equal(asked - before, 1, 'the listed position is looked up again while its fill is missing');
  assert.deepEqual(journal.fills(), []);

  lookup = complete;
  await journal.reconcile(lookups);
  assert.deepEqual(journal.fills().map(row => [row.kind, row.price, row.units, row.conversionRate]), [['open', 287.4, 2.3, 0.0127]]);
  assert.deepEqual([...journal.heldUnits()], [[RECORDED_LONDON_POSITION_ID, 2.3]]);
  assert.equal(journal.get(buy.id)!.state, 'filled');

  before = asked;
  await journal.reconcile(lookups);
  assert.equal(asked - before, 0, 'once the fill is recorded, a listed position is not looked up again');
  journal.close();

  const demo = openJournal(join(dir, 'demo.sqlite'));
  lookup = { ...complete, positionExecutions: [{ ...execution, openingData: openingWithoutRate }] };
  await demo.submitOpen({ open: async () => ({ orderId }) }, { symbol, instrument: 'etoro:2013', ...sent });
  await demo.reconcile(lookups);
  lookup = complete;
  before = asked;
  await demo.reconcile(lookups);
  assert.equal(asked - before, 0, 'Demo does not look a listed position up again');
  assert.deepEqual(demo.fills(), []);
  demo.close();
});

// Intent: the approved Real loss limits count each own close's known result exactly once (review of
// the Real engine). eToro's first answer for the AAPL buy carried no conversion rate, the bot's close
// filled before a later answer carried it, and the close is then valued from both fills.
test("Spec fills: on Real, a full close recorded before its buy's cost was readable is valued once that cost arrives, and counted once, also after a stop between the two writes", async t => {
  const path = join(tempDir(t), 'journal.sqlite');
  const journal = openJournal(path, undefined, { recoverOwnBook: true });
  const withoutRate = structuredClone(recordedOpenLookup) as Record<string, any>;
  delete withoutRate.positionExecutions[0].openingData.avgConversionRate;
  let lookup: Record<string, any> = withoutRate;
  let asked = 0;
  const lookups: Lookups = {
    lookupOpen: async expected => { asked += 1; return parseOpenLookup(lookup, { ...expected, instrumentId: RECORDED_OPEN_ORDER.instrumentId }); },
    lookupClose: async orderId => parseCloseLookup(recordedCloseLookup, orderId),
    portfolio: async () => ({ cashCents: 10_001_762, heldOrders: [], positions: [] }),
    closedPositions: async () => [],
  };
  const buy = await journal.submitOpen({ open: async () => ({ orderId: RECORDED_OPEN_ORDER.orderId }) },
    { symbol: 'AAPL', instrument: 'etoro:1001', units: 0.25, limitRate: RECORDED_OPEN_ORDER.limitRate, stopLossRate: 231.73, takeProfitRate: 245.53 });
  await journal.reconcile(lookups);
  const close = await journal.submitClose({ close: async () => ({ orderId: RECORDED_CLOSE_ORDER_ID }) }, RECORDED_POSITION_ID, 'etoro:1001');
  await journal.reconcile(lookups);
  assert.equal(journal.get(buy.id)!.state, 'filled-closed');
  assert.equal(journal.get(close.id)!.state, 'closed');
  assert.deepEqual(journal.fills().map(row => [row.kind, row.realizedPnlCents]), [['close', null]]);
  assert.equal(journal.realizedPnlCents(), null);

  lookup = recordedOpenLookup;
  await journal.reconcile(lookups);
  // 0.25 x (235.69 - 236.44) = -US$0.1875, which rounds to -19 cents, as the recorded close of this buy.
  assert.deepEqual(journal.fills().map(row => [row.kind, row.realizedPnlCents]), [['close', -19], ['open', null]]);
  assert.equal(journal.realizedPnlCents(), -19);

  const before = asked;
  await journal.reconcile(lookups);
  assert.equal(asked - before, 0, "once the buy's fill is recorded it is not looked up again");
  assert.equal(journal.realizedPnlCents(), -19);
  assert.equal(journal.fills().length, 2);
  journal.close();

  // A stop after the buy's fill was saved and before the close was valued leaves the same rows on
  // disk; the Real engine's next round after reopening values the close from them, Demo's does not.
  const db = new DatabaseSync(path);
  db.exec("UPDATE fills SET realized_pnl_cents = NULL WHERE kind = 'close'");
  db.close();
  const demo = openJournal(path);
  await demo.reconcile(lookups);
  assert.equal(demo.realizedPnlCents(), null);
  demo.close();
  const reopened = openJournal(path, undefined, { recoverOwnBook: true });
  assert.equal(reopened.realizedPnlCents(), null);
  await reopened.reconcile(lookups);
  assert.equal(reopened.realizedPnlCents(), -19);
  assert.equal(reopened.fills().length, 2);
  reopened.close();
});

// Intent: the captain's choice on the split-close review - recover from verified trade history when
// the bot sold part of a position and eToro sold the rest, without counting any units twice, and keep
// the hold when the history cannot be matched. The bot closes 0.12 of the recorded 0.25-unit AAPL buy
// at eToro's recorded close rate; eToro then closes the other 0.13 later, at the same rate.
test("Spec fills: on Real, eToro's close of the rest after the bot's partial close is recorded from history only for exactly the units left; Demo keeps waiting", async t => {
  const dir = tempDir(t);
  const partial = structuredClone(recordedCloseLookup);
  partial.positions[0].units = 0.12;
  let history: unknown[] = [];
  const lookups: Lookups = {
    lookupOpen: async expected => parseOpenLookup(recordedOpenLookup, { ...expected, instrumentId: RECORDED_OPEN_ORDER.instrumentId }),
    lookupClose: async orderId => parseCloseLookup(partial, orderId),
    portfolio: async () => ({ cashCents: 10_001_762, heldOrders: [], positions: [] }),
    closedPositions: async () => parseTradeHistory(history).trades,
  };
  // eToro's history row for the whole position, and one for the 0.13 units left: 0.13 x (235.69 - 236.44) = -US$0.0975, -US$0.10 as eToro rounds it.
  const wholeRow = recordedHistoryTrade;
  const restRow = { ...recordedHistoryTrade, units: 0.13, netProfit: -0.1, investment: 30.74, initialInvestment: 30.74, closeTimestamp: '2026-12-04T02:40:11.204Z' };
  async function splitClose(journal: Journal, units = 0.12) {
    history = [];
    partial.positions[0].units = units;
    await journal.submitOpen({ open: async () => ({ orderId: RECORDED_OPEN_ORDER.orderId }) },
      { symbol: 'AAPL', instrument: 'etoro:1001', units: 0.25, limitRate: RECORDED_OPEN_ORDER.limitRate, stopLossRate: 231.73, takeProfitRate: 245.53 });
    await journal.reconcile(lookups);
    await journal.submitClose({ close: async () => ({ orderId: RECORDED_CLOSE_ORDER_ID }) }, RECORDED_POSITION_ID, 'etoro:1001');
    await journal.reconcile(lookups);
  }

  // The orders list reads each folder's journal as its engine does: a Real folder lists the rest it
  // waits for, a Demo folder does not.
  const listed = (folder: string) => {
    const run = spawnSync(process.execPath, ['scripts/orders.ts', 'list', '--data', folder], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.includes(`position ${RECORDED_POSITION_ID} closed at eToro, close record not yet read from its trade history`);
  };
  const realDir = join(dir, 'real');
  const demoDir = join(dir, 'demo');
  mkdirSync(realDir);
  mkdirSync(demoDir);
  claimStore(join(realDir, 'orders.sqlite'), 'real');
  const journal = openJournal(join(realDir, 'orders.sqlite'), undefined, { recoverOwnBook: true });
  await splitClose(journal);
  assert.equal(listed(realDir), true);
  // 0.12 x (235.69 - 236.44) = -US$0.09: the bot's own close.
  assert.deepEqual(journal.fills().map(row => [row.kind, row.units, row.realizedPnlCents]), [['close', 0.12, -9], ['open', 0.25, null]]);
  assert.equal(journal.realizedPnlCents(), null);
  assert.deepEqual(journal.awaitingCloseRecord().map(intent => intent.positionId), [RECORDED_POSITION_ID]);

  // A row naming the whole position would count the bot's 0.12 units twice, and a row of 0.13 units at
  // the moment of the bot's own close cannot be told from that close, so neither is taken.
  for (const rows of [[wholeRow], [{ ...restRow, closeTimestamp: recordedHistoryTrade.closeTimestamp }], [{ ...restRow, closeTimestamp: 'not a time' }]]) {
    history = rows;
    await journal.reconcile(lookups);
    assert.equal(journal.realizedPnlCents(), null);
    assert.deepEqual(journal.awaitingCloseRecord().map(intent => intent.positionId), [RECORDED_POSITION_ID]);
  }

  // Two later rows for the 0.13 units left that report different results cannot both be its close, in
  // either order, so neither is taken.
  const otherResult = { ...restRow, netProfit: -0.25, closeRate: 234.52, closeTimestamp: '2026-12-04T02:41:30.518Z' };
  for (const rows of [[restRow, otherResult], [otherResult, restRow]]) {
    history = rows;
    await journal.reconcile(lookups);
    assert.equal(journal.realizedPnlCents(), null);
    assert.deepEqual(journal.awaitingCloseRecord().map(intent => intent.positionId), [RECORDED_POSITION_ID]);
  }

  // The same row delivered twice is one close.
  history = [wholeRow, restRow, { ...restRow }];
  await journal.reconcile(lookups);
  assert.deepEqual(journal.fills().map(row => [row.kind, row.units, row.realizedPnlCents]), [['close', 0.13, -10], ['close', 0.12, -9], ['open', 0.25, null]]);
  assert.equal(journal.realizedPnlCents(), -19);
  assert.deepEqual([...journal.heldUnits()].map(([id, units]) => [id, Math.round(units! * 1e6) / 1e6]), [[RECORDED_POSITION_ID, 0]]);
  assert.deepEqual(journal.awaitingCloseRecord(), []);
  assert.equal(listed(realDir), false);
  journal.close();

  const demo = openJournal(join(demoDir, 'orders.sqlite'));
  await splitClose(demo);
  assert.equal(listed(demoDir), false);
  history = [restRow];
  await demo.reconcile(lookups);
  assert.equal(demo.realizedPnlCents(), null);
  assert.equal(demo.fills().length, 2);
  demo.close();

  // The bot closes 0.2499995 of the 0.25 units: the 0.0000005 left are real units, not roundoff, so
  // buys stay paused until eToro's history names them; 0.0000005 x (235.69 - 236.44) rounds to 0.
  const tiny = openJournal(join(dir, 'tiny.sqlite'), undefined, { recoverOwnBook: true });
  await splitClose(tiny, 0.2499995);
  assert.equal(tiny.realizedPnlCents(), null);
  assert.deepEqual(tiny.awaitingCloseRecord().map(intent => intent.positionId), [RECORDED_POSITION_ID]);
  assert.ok([...tiny.heldUnits()].every(([, units]) => units! > 1e-7));
  history = [{ ...restRow, units: 0.0000005, netProfit: 0 }];
  await tiny.reconcile(lookups);
  assert.deepEqual(tiny.awaitingCloseRecord(), []);
  // 0.2499995 x (235.69 - 236.44) = -US$0.1875, -19 cents.
  assert.equal(tiny.realizedPnlCents(), -19);
  tiny.close();
});

// Intent: the churn brake the captain asked for holds the app's own close for 60 minutes after the
// open. eToro's first answer for a listed London buy can carry no conversion rate, so no fill and no
// execution time is recorded; the time the order was saved comes before the fill, so the hour is
// counted from when eToro's answer that the buy filled was first recorded, which comes after it. An
// earlier part-filled answer names no position, so it does not start the hour.
test("Spec brake history: a buy whose fill is not recorded opens, for the brakes, when eToro's answer that it filled and named the position was first recorded, not when its order was saved or part-filled", async t => {
  let now = new Date('2026-12-07T14:30:00.000Z');
  const journal = openJournal(join(tempDir(t), 'journal.sqlite'), () => now);
  const { orderId, instrumentId, symbol, ...sent } = RECORDED_LONDON_ORDER;
  const complete = recordedLondonOpenLookup as Record<string, any>;
  const [execution] = complete.positionExecutions;
  const { avgConversionRate, ...openingWithoutRate } = execution.openingData;
  // eToro first answers that the buy is part-filled (status 5), which names no position or execution.
  let answer: Record<string, any> = { ...complete, status: { ...complete.status, id: 5 } };
  const lookups: Lookups = {
    lookupOpen: async expected => parseOpenLookup(answer, { ...expected, instrumentId }),
    lookupClose: async () => ({ state: 'unknown' }),
    portfolio: async () => ({ cashCents: 9_998_767, heldOrders: [], positions: [] }),
    closedPositions: async () => [],
  };
  await journal.submitOpen({ open: async () => ({ orderId }) }, { symbol, instrument: 'etoro:2013', ...sent });
  now = new Date('2026-12-07T14:34:00.000Z');
  await journal.reconcile(lookups);
  assert.equal(journal.unresolved()[0].state, 'partial');
  answer = { ...complete, positionExecutions: [{ ...execution, openingData: openingWithoutRate }] };
  now = new Date('2026-12-07T14:39:30.000Z');
  await journal.reconcile(lookups);
  assert.deepEqual(journal.fills(), []);
  assert.equal(journal.openedAt(RECORDED_LONDON_POSITION_ID), '2026-12-07T14:39:30.000Z');
  journal.close();
});

// Intent: the churn brakes the captain asked for (no re-entry for 4 hours after a close, three
// stop-loss exits in a day end buys, no own close within 60 minutes of the open) read when positions
// opened and closed from the order journal, through the same eToro lookups that record them.
test("Spec brake history: the journal gives a position's open time, a close eToro made and the app's own close, and a close not yet timed", async t => {
  const journal = openJournal(join(tempDir(t), 'journal.sqlite'));
  const { orderId, instrumentId, symbol, ...sent } = RECORDED_LONDON_ORDER;
  let lookup: Record<string, any> = recordedLondonOpenLookup;
  let positions = [{ positionId: RECORDED_LONDON_POSITION_ID, instrument: 'etoro:2013' as InstrumentKey, units: 2.3, openRate: 287.4, stopLossRate: 286.25, takeProfitRate: 288.95 }];
  let history: unknown[] = [];
  const lookups: Lookups = {
    lookupOpen: async expected => parseOpenLookup(lookup, { ...expected, instrumentId }),
    lookupClose: async () => ({ state: 'unknown' }),
    portfolio: async () => ({ cashCents: 9_998_767, heldOrders: [], positions }),
    closedPositions: async () => parseTradeHistory(history).trades,
  };
  await journal.submitOpen({ open: async () => ({ orderId }) }, { symbol, instrument: 'etoro:2013', ...sent });
  await journal.reconcile(lookups);
  assert.equal(journal.openedAt(RECORDED_LONDON_POSITION_ID), '2026-12-07T14:38:48Z');
  assert.equal(journal.openedAt(RECORDED_POSITION_ID), null, 'a position the app did not open');
  assert.deepEqual(journal.tradeHistory('2026-12-06T12:00:00Z'), { closes: [], closedUntimed: [] });

  // eToro closes it at its target before its history lists the close: the stock is closed, untimed.
  lookup = recordedLondonClosedLookup;
  positions = [];
  await journal.reconcile(lookups);
  assert.deepEqual(journal.tradeHistory('2026-12-06T12:00:00Z'), { closes: [], closedUntimed: ['etoro:2013'] });
  history = [recordedLondonHistoryTrade];
  await journal.reconcile(lookups);
  assert.deepEqual(journal.tradeHistory('2026-12-06T12:00:00Z'), { closes: [{ instrument: 'etoro:2013', at: '2026-12-07T14:46:04.673Z', exit: 'take-profit' }], closedUntimed: [] });
  assert.deepEqual(journal.tradeHistory('2026-12-07T14:46:05Z'), { closes: [], closedUntimed: [] }, 'a close before since is left out');

  // A buy and the app's own close of it, from the recorded Demo answers.
  const demo: Lookups = {
    lookupOpen: async expected => parseOpenLookup(recordedOpenLookup, { ...expected, instrumentId: RECORDED_OPEN_ORDER.instrumentId }),
    lookupClose: async id => parseCloseLookup(recordedCloseLookup, id),
    portfolio: async () => ({ cashCents: 10_001_762, heldOrders: [], positions: [] }),
    closedPositions: async () => [],
  };
  await journal.submitOpen({ open: async () => ({ orderId: RECORDED_OPEN_ORDER.orderId }) },
    { symbol: 'AAPL', instrument: 'etoro:1001', units: 0.25, limitRate: RECORDED_OPEN_ORDER.limitRate, stopLossRate: 231.73, takeProfitRate: 245.53 });
  await journal.reconcile(demo);
  await journal.submitClose({ close: async () => ({ orderId: RECORDED_CLOSE_ORDER_ID }) }, RECORDED_POSITION_ID, 'etoro:1001');
  await journal.reconcile(demo);
  assert.equal(journal.openedAt(RECORDED_POSITION_ID), '2026-12-04T02:05:06.983Z');
  assert.deepEqual(journal.tradeHistory('2026-12-03T12:00:00Z').closes, [
    { instrument: 'etoro:1001', at: '2026-12-04T02:21:02.947Z', exit: 'app' },
    { instrument: 'etoro:2013', at: '2026-12-07T14:46:04.673Z', exit: 'take-profit' },
  ]);
  journal.close();
});

test('Spec journal: an intent saved by a run that stopped before the answer is unknown after restart', { timeout: 5_000 }, async t => {
  const path = join(tempDir(t), 'journal.sqlite');
  const first = openJournal(path);
  let sends = 0;
  void first.submitOpen({ open: () => { sends++; return new Promise(() => {}); } }, AAPL);
  await new Promise(resolve => setImmediate(resolve));
  const second = openJournal(path);
  const [intent] = second.unresolved();
  assert.equal(intent.state, 'unknown');
  assert.equal(sends, 1);
  await assert.rejects(second.submitOpen({ open: async () => { sends++; return { orderId: 1 }; } }, AAPL), /unresolved/);
  assert.equal(sends, 1);
  first.close();
  second.close();
});

test('Spec journal: a second order for a stock while the first awaits its answer is not sent', { timeout: 5_000 }, async t => {
  const journal = openJournal(join(tempDir(t), 'journal.sqlite'));
  let sends = 0;
  const answers: ((value: { orderId: number }) => void)[] = [];
  const broker = { open: () => { sends++; return new Promise<{ orderId: number }>(resolve => { answers.push(resolve); }); } };
  const first = journal.submitOpen(broker, AAPL);
  const second = journal.submitOpen(broker, AAPL).then(() => 'sent', error => error.message);
  answers.forEach((answer, index) => answer({ orderId: 13902598 + index }));
  assert.match(await second, /unresolved intent already covers instrument:etoro:1001/);
  assert.equal((await first).state, 'accepted');
  assert.equal(sends, 1);
  journal.close();
});

test('Spec journal: an eToro error answer is refused and frees the instrument', async t => {
  const journal = openJournal(join(tempDir(t), 'journal.sqlite'));
  const { request } = scriptedRequest(() => ({ status: 400, body: '{"errorCode":"LimitRateOutOfRange"}' }));
  const broker = createEtoroBroker({ send: createTransport({ request }), vault: keys });
  const intent = await journal.submitOpen(broker, AAPL);
  assert.equal(intent.state, 'refused');
  assert.deepEqual(journal.unresolved(), []);
  journal.close();
});

test('Spec never resend: a 5xx, 408 or 409 answer leaves the order unknown and its stock locked', async t => {
  for (const status of [500, 504, 408, 409]) {
    const journal = openJournal(join(tempDir(t), `journal-${status}.sqlite`));
    let sends = 0;
    const { request } = scriptedRequest(() => { sends++; return { status, body: '{"errorCode":"Internal"}' }; });
    const broker = createEtoroBroker({ send: createTransport({ request }), vault: keys });
    const intent = await journal.submitOpen(broker, AAPL);
    assert.equal(intent.state, 'unknown', `HTTP ${status}`);
    await assert.rejects(journal.submitOpen(broker, AAPL), /unresolved intent already covers instrument:etoro:1001/);
    assert.equal(sends, 1, `HTTP ${status}`);
    journal.close();
  }
});

// Intent: the follow-up on raw eToro error bodies, with the choice made on its review to keep
// eToro's error code when it is letters alone - the journal keeps an error answer's HTTP status and
// that code, never the rest of its body, which can echo the request, keys included. Rule: for every
// status from 300 to 599, whatever the body says, the intent and its events save "HTTP <status>",
// followed by eToro's errorCode only when that is 1 to 64 letters, and the error the journal was
// handed holds nothing else from the body.
const LETTERS_64 = 'Unauthorized'.repeat(6).slice(0, 64);
const ERROR_BODIES: { name: string; code: string | null; body: (sent: Sent) => string; marks: (sent: Sent) => string[] }[] = [
  // eToro's answer to made-up keys on the Demo order route, read on 7 Dec 2026.
  { name: 'eToro refusal', code: 'Unauthorized', body: () => '{"errorCode":"Unauthorized","errorMessage":"Unauthorized"}', marks: () => ['errorCode', 'errorMessage'] },
  { name: 'request echo', code: 'InvalidRequest', marks: sent => [sent.headers['x-user-key'], sent.headers['x-request-id'], 'errorMessage'],
    body: sent => JSON.stringify({ errorCode: 'InvalidRequest', errorMessage: `Request ${sent.headers['x-request-id']} with key ${sent.headers['x-user-key']} refused: ${sent.body}` }) },
  { name: 'code echoing the key', code: null, marks: sent => [sent.headers['x-user-key'], 'InvalidKey'],
    body: sent => JSON.stringify({ errorCode: `InvalidKey ${sent.headers['x-user-key']}` }) },
  { name: 'code of 64 letters', code: LETTERS_64, body: () => JSON.stringify({ errorCode: LETTERS_64 }), marks: () => ['errorCode'] },
  { name: 'code of 65 letters', code: null, body: () => JSON.stringify({ errorCode: `${LETTERS_64}X` }), marks: () => [`${LETTERS_64}X`] },
  // A number, as eToro's order lookups give their own errorCode.
  { name: 'numeric code', code: null, body: () => '{"errorCode":0,"errorMessage":"Instrument 1001 is not tradable"}', marks: () => ['errorMessage', 'tradable'] },
  // nginx's default error page, as a gateway in front of a service sends it.
  { name: 'gateway page', code: null, marks: () => ['Bad Gateway', 'nginx'],
    body: () => '<html>\r\n<head><title>502 Bad Gateway</title></head>\r\n<body>\r\n<center><h1>502 Bad Gateway</h1></center>\r\n<hr><center>nginx</center>\r\n</body>\r\n</html>\r\n' },
];

test(`Formal verification (bounded, every status from 300 to 599 with each of ${ERROR_BODIES.length} error bodies): an eToro error answer reaches the journal as its status and a letters-only error code alone`, async () => {
  for (let status = 300; status <= 599; status++) {
    for (const shape of ERROR_BODIES) {
      const label = `HTTP ${status}, ${shape.name}`;
      const expected = shape.code === null ? `HTTP ${status}` : `HTTP ${status} ${shape.code}`;
      let marks: string[] = [];
      const { request } = scriptedRequest(sent => { marks = shape.marks(sent); return { status, body: shape.body(sent) }; });
      const broker = createEtoroBroker({ send: createTransport({ request }), vault: keys });
      let handed: unknown;
      const watched = { open: (...args: Parameters<typeof broker.open>) => broker.open(...args).catch(error => { handed = error; throw error; }) };
      const journal = openJournal(':memory:');
      const intent = await journal.submitOpen(watched, AAPL);
      assert.ok(handed instanceof BrokerStatusError && handed.status === status, label);
      const held = inspect(handed, { depth: null, maxStringLength: null });
      for (const mark of marks) assert.ok(!held.includes(mark), `${label}: the error holds ${mark}`);
      assert.equal(intent.detail, expected, label);
      assert.deepEqual(journal.events(intent.id).map(event => event.detail), [null, expected], label);
      journal.close();
    }
  }
});

// The live Demo close of position 3384520391 answered order 13904638.
function closeBroker() {
  const answers: { state: string; positionId?: number; remainingUnits?: number }[] = [];
  let closes = 0;
  return {
    answers,
    sends: () => closes,
    close: async () => { closes++; return { orderId: 13904638 }; },
    lookupOpen: async (): Promise<OpenState> => ({ state: 'unknown' }),
    lookupClose: async () => (answers.shift() ?? { state: 'pending' }) as Awaited<ReturnType<Lookups['lookupClose']>>,
    portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [] }),
    closedPositions: async () => [],
  };
}

test('Spec journal: a close is settled only by a fill of its own position with nothing left', async t => {
  const journal = openJournal(join(tempDir(t), 'journal.sqlite'));
  const broker = closeBroker();
  const close = await journal.submitClose(broker, 3384520391, 'etoro:1001');
  assert.equal(close.state, 'accepted');
  assert.equal(close.orderId, 13904638);
  broker.answers.push({ state: 'filled', positionId: 3384520392, remainingUnits: 0 });
  await journal.reconcile(broker);
  assert.equal(journal.get(close.id)!.state, 'accepted');
  assert.match(journal.get(close.id)!.detail!, /reports position 3384520392/);
  broker.answers.push({ state: 'filled', positionId: 3384520391, remainingUnits: 1 });
  await journal.reconcile(broker);
  assert.equal(journal.get(close.id)!.state, 'partial');
  assert.equal(journal.get(close.id)!.detail, null);
  await assert.rejects(journal.submitClose(broker, 3384520391, 'etoro:1001'), /unresolved intent already covers position:3384520391/);
  broker.answers.push({ state: 'filled', positionId: 3384520391, remainingUnits: 0 });
  await journal.reconcile(broker);
  assert.equal(journal.get(close.id)!.state, 'closed');
  assert.equal(broker.sends(), 1);
  journal.close();
});

test('Spec journal: a close that ended part-filled keeps its position locked and is not looked up again', async t => {
  const journal = openJournal(join(tempDir(t), 'journal.sqlite'));
  const broker = closeBroker();
  const close = await journal.submitClose(broker, 3384520391, 'etoro:1001');
  broker.answers.push({ state: 'terminal-partial' });
  await journal.reconcile(broker);
  assert.equal(journal.get(close.id)!.state, 'terminal-partial');
  const lookupsBefore = journal.get(close.id)!.lookups;
  broker.answers.push({ state: 'filled', positionId: 3384520391, remainingUnits: 0 });
  await journal.reconcile(broker);
  assert.equal(journal.get(close.id)!.state, 'terminal-partial');
  assert.equal(journal.get(close.id)!.lookups, lookupsBefore);
  await assert.rejects(journal.submitClose(broker, 3384520391, 'etoro:1001'), /unresolved intent already covers position:3384520391/);
  assert.equal(broker.sends(), 1);
  journal.close();
});

// Intent: the Phase 0 brief - an audited unlock for stuck unknown intents. Only an intent no lookup
// can settle is released, with a reason kept in an audit row and the intent's own history.
test('Spec operator resolve: a stuck unknown open and a part-filled close are released with an audit row; a lookup-able intent is refused', async t => {
  const journal = openJournal(join(tempDir(t), 'journal.sqlite'));
  const { request } = scriptedRequest(() => ({ status: 504, body: '{"errorCode":"Internal"}' }));
  const stuckOpen = await journal.submitOpen(createEtoroBroker({ send: createTransport({ request }), vault: keys }), AAPL);
  assert.equal(stuckOpen.state, 'unknown');
  assert.equal(stuckOpen.orderId, null);
  const broker = closeBroker();
  const close = await journal.submitClose(broker, 3384520391, 'etoro:1001');
  broker.answers.push({ state: 'terminal-partial' });
  await journal.reconcile(broker);
  const lookable = await journal.submitOpen({ open: async () => ({ orderId: 13902598 }) }, MSFT);
  assert.equal(lookable.state, 'accepted');

  assert.throws(() => journal.operatorResolve(stuckOpen.id, 'ops', '  '), /reason is required/);
  assert.throws(() => journal.operatorResolve(lookable.id, 'ops', 'checked eToro'), /a lookup can still settle it/);
  assert.throws(() => journal.operatorResolve('no-such-intent', 'ops', 'checked eToro'), /No intent no-such-intent/);
  assert.equal(journal.get(stuckOpen.id)!.state, 'unknown');
  assert.equal(journal.get(lookable.id)!.state, 'accepted');
  assert.deepEqual(journal.operatorActions(), []);

  const resolved = journal.operatorResolve(stuckOpen.id, 'ops', 'No AAPL order or position in eToro history');
  assert.equal(resolved.state, 'operator-resolved');
  assert.equal(resolved.detail, 'Resolved by ops: No AAPL order or position in eToro history');
  journal.operatorResolve(close.id, 'ops', 'Position 3384520391 shows 0.1 units left in eToro');
  const actions = journal.operatorActions();
  assert.deepEqual(actions.map(a => [a.intentId, a.action, a.operator, a.fromState, a.reason]), [
    [close.id, 'resolve', 'ops', 'terminal-partial', 'Position 3384520391 shows 0.1 units left in eToro'],
    [stuckOpen.id, 'resolve', 'ops', 'unknown', 'No AAPL order or position in eToro history'],
  ]);
  assert.equal(journal.events(stuckOpen.id).at(-1)!.state, 'operator-resolved');
  assert.equal(journal.events(close.id).at(-1)!.state, 'operator-resolved');
  assert.deepEqual(journal.unresolved().map(i => i.id), [lookable.id]);
  assert.throws(() => journal.operatorResolve(stuckOpen.id, 'ops', 'again'), /is operator-resolved; it is already settled, so it is not resolved by hand/);

  let sends = 0;
  const again = await journal.submitOpen({ open: async () => { sends++; return { orderId: 13902599 }; } }, AAPL);
  assert.equal(again.state, 'accepted');
  assert.equal(sends, 1);
  await journal.submitClose(broker, 3384520391, 'etoro:1001');
  assert.equal(broker.sends(), 2);
  journal.close();
});

// Intent: the Phase 0 brief - the unlock is a command-line step needing a reason and a confirm flag,
// and it must not turn a running service's mid-send intents unknown.
test('Spec orders CLI: resolve needs --reason and --confirm, writes nothing without them, and leaves saved intents alone', async t => {
  const dir = tempDir(t);
  const journal = openJournal(join(dir, 'orders.sqlite'));
  const { request } = scriptedRequest(() => ({ status: 504, body: '{"errorCode":"Internal"}' }));
  const stuck = await journal.submitOpen(createEtoroBroker({ send: createTransport({ request }), vault: keys }), AAPL);
  void journal.submitOpen({ open: () => new Promise(() => {}) }, MSFT);
  await new Promise(resolve => setImmediate(resolve));
  const midSend = journal.unresolved().find(i => i.subject === 'instrument:etoro:1004')!;
  assert.equal(midSend.state, 'saved');
  const cli = (...args: string[]) => spawnSync(process.execPath, ['scripts/orders.ts', ...args, '--data', dir], { encoding: 'utf8' });

  const listed = cli('list');
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, new RegExp(`${stuck.id} open instrument:etoro:1001 unknown[^\\n]*\\n  RESOLVABLE: unknown with no order number to look up`));
  assert.match(listed.stdout, new RegExp(`${midSend.id} open instrument:etoro:1004 saved[^\\n]*\\n  settles by lookup`));
  const noReason = cli('resolve', stuck.id, '--confirm');
  assert.notEqual(noReason.status, 0);
  assert.match(noReason.stderr, /--reason is required/);
  const noConfirm = cli('resolve', stuck.id, '--reason', 'No order in eToro');
  assert.notEqual(noConfirm.status, 0);
  assert.match(noConfirm.stderr, /--confirm is required/);
  assert.equal(journal.get(stuck.id)!.state, 'unknown');
  assert.deepEqual(journal.operatorActions(), []);

  const done = cli('resolve', stuck.id, '--reason', 'No order in eToro', '--confirm', '--operator', 'ops');
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, new RegExp(`RESOLVED ${stuck.id} open instrument:etoro:1001: Resolved by ops: No order in eToro`));
  assert.equal(journal.get(stuck.id)!.state, 'operator-resolved');
  assert.equal(journal.get(midSend.id)!.state, 'saved');
  assert.match(cli('audit').stdout, new RegExp(`resolve ${stuck.id} from unknown by ops: No order in eToro`));
  journal.close();
});

test('Spec journal: a failed lookup note is cleared by the next good lookup', async t => {
  const journal = openJournal(join(tempDir(t), 'journal.sqlite'));
  const broker = closeBroker();
  const close = await journal.submitClose(broker, 3384520391, 'etoro:1001');
  await journal.reconcile({ ...broker, lookupClose: async () => { throw new Error('ECONNRESET'); } });
  assert.match(journal.get(close.id)!.detail!, /Lookup failed: ECONNRESET/);
  await journal.reconcile(broker);
  assert.equal(journal.get(close.id)!.state, 'pending');
  assert.equal(journal.get(close.id)!.detail, null);
  journal.close();
});

test('Spec journal: what is sent is the saved intent, even if the caller changes its object while the send waits', async t => {
  const journal = openJournal(join(tempDir(t), 'journal.sqlite'));
  const { request, sent } = scriptedRequest(() => ({ status: 200, body: '{"orderId":13902598}' }));
  const slowKeys = { read: keys.read, write: async () => { await new Promise(resolve => setImmediate(resolve)); return keys.write(); } };
  const broker = createEtoroBroker({ send: createTransport({ request }), vault: slowKeys });
  const order = { ...AAPL };
  const pending = journal.submitOpen(broker, order);
  order.limitRate = 999;
  order.instrument = 'etoro:1002';
  const intent = await pending;
  const body = JSON.parse(sent[0].body);
  assert.equal(body.limitRate, 238.5);
  assert.equal(body.instrumentId, 1001);
  assert.deepEqual(intent.payload, AAPL);
  const edit = await journal.submitEdit(broker, 3384520391, { stopLossRate: 233.73, positionId: 1 } as { stopLossRate: number });
  assert.deepEqual(edit.payload, { positionId: 3384520391, stopLossRate: 233.73 });
  assert.equal(sent[1].url.pathname, '/api/v2/trading/demo/positions/3384520391');
  journal.close();
});

test('Spec journal journey: a close, a cancel and a stop edit each reach eToro once and are settled by lookup after a restart', async t => {
  const path = join(tempDir(t), 'journal.sqlite');
  // Answers shaped as eToro's live Demo close and lookups recorded on 5 Dec 2026, and its
  // documented cancel and stop-edit answers.
  const savedBeforeSend: string[] = [];
  const { request, sent } = scriptedRequest(({ method, url, headers }) => {
    if (method !== 'GET') {
      // Each write's intent must already be saved in SQLite when the write leaves.
      const reader = new DatabaseSync(path);
      const row = reader.prepare('SELECT kind, state FROM intents WHERE id = ?').get(headers['x-request-id']) as { kind: string; state: string } | undefined;
      reader.close();
      if (row?.state === 'saved') savedBeforeSend.push(row.kind);
    }
    if (method === 'POST') return { status: 200, body: '{"token":"7f1da128-f516-4710-8474-915566c4b22e","orderForClose":{"orderID":13904638,"statusID":1}}' };
    if (method === 'DELETE') return { status: 200, body: '{"token":"7f1da128-f516-4710-8474-915566c4b22e"}' };
    if (method === 'PATCH') return 'network-error';
    if (url.pathname.endsWith('/close-orders/13904638')) return { status: 200, body: JSON.stringify({ orderID: 13904638, statusID: 3,
      positions: [{ positionID: 3384520391, units: 0.25, rate: 240.7, occurred: '2026-12-05T15:07:54.088Z' }] }) };
    if (url.pathname.endsWith('/orders:lookup')) return { status: 200, body: JSON.stringify({ orderId: 13902599, status: { id: 7 }, positionExecutions: [] }) };
    if (url.pathname.endsWith('/pnl')) return { status: 200, body: JSON.stringify({ clientPortfolio: { credit: 99930.14, ordersForOpen: [], orders: [],
      positions: [{ positionID: 3384520392, instrumentID: 1004, units: 0.5, openRate: 410.2, stopLossRate: 401.99, takeProfitRate: 426.6 }] } }) };
    return { status: 404, body: '' };
  });
  const broker = createEtoroBroker({ send: createTransport({ request }), vault: keys });
  const first = openJournal(path);
  const close = await first.submitClose(broker, 3384520391, 'etoro:1001');
  const cancel = await first.submitCancel(broker, { orderId: 13902599, instrument: 'etoro:1004', symbol: 'MSFT' });
  const edit = await first.submitEdit(broker, 3384520392, { stopLossRate: 401.99 });
  assert.deepEqual([close.state, cancel.state, edit.state], ['accepted', 'accepted', 'unknown']);
  const writes = () => sent.filter(item => item.method !== 'GET');
  assert.deepEqual(writes().map(item => [item.method, item.headers['x-request-id']]), [['POST', close.id], ['DELETE', cancel.id], ['PATCH', edit.id]]);
  assert.deepEqual(savedBeforeSend, ['close', 'cancel', 'edit']);
  first.close();

  const second = openJournal(path);
  assert.deepEqual(second.unresolved().map(intent => intent.id), [close.id, cancel.id, edit.id]);
  await second.reconcile(broker);
  assert.deepEqual([close.id, cancel.id, edit.id].map(id => second.get(id)!.state), ['closed', 'done', 'done']);
  assert.equal(writes().length, 3);
  second.close();
});

test('Spec journal: unresolved intents are listed in the order they were saved, whether the clock stands still, steps back or moves on, also after a restart', async t => {
  const path = join(tempDir(t), 'journal.sqlite');
  let time = '2026-12-05T15:07:54.088Z';
  const clock = () => new Date(time);
  let orderId = 13902600;
  const broker = {
    open: async () => ({ orderId: orderId++ }),
    close: async () => ({ orderId: orderId++ }),
    cancel: async () => ({ accepted: true as const }),
    editStops: async () => ({ accepted: true as const }),
  };
  const first = openJournal(path, clock);
  const saves: [string, () => Promise<Intent>][] = [
    ['2026-12-05T15:07:54.088Z', () => first.submitOpen(broker, AAPL)],
    ['2026-12-05T15:07:54.088Z', () => first.submitClose(broker, 3384520391, 'etoro:1002')],
    ['2026-12-05T15:07:54.088Z', () => first.submitCancel(broker, { orderId: 13902599, instrument: 'etoro:1003', symbol: 'GOOG' })],
    ['2026-12-05T15:07:54.088Z', () => first.submitEdit(broker, 3384520392, { stopLossRate: 401.99 })],
    ['2026-12-05T15:07:54.087Z', () => first.submitOpen(broker, MSFT)],
    ['2026-12-05T15:07:54.089Z', () => first.submitClose(broker, 3384520393, 'etoro:1005')],
    ['2026-12-05T15:07:53.950Z', () => first.submitCancel(broker, { orderId: 13902598, instrument: 'etoro:1006', symbol: 'AMZN' })],
    ['2026-12-05T15:07:53.950Z', () => first.submitEdit(broker, 3384520394, { takeProfitRate: 426.6 })],
  ];
  const ids: string[] = [];
  for (const [at, save] of saves) {
    time = at;
    const intent = await save();
    assert.equal(intent.createdAt, at);
    ids.push(intent.id);
  }
  assert.deepEqual(first.unresolved().map(intent => intent.id), ids);
  first.close();

  const second = openJournal(path, clock);
  assert.deepEqual(second.unresolved().map(intent => intent.id), ids);
  second.close();
});

test('Spec journal: cancel and stop edits are settled by lookup, not by their acceptance', async t => {
  const journal = openJournal(join(tempDir(t), 'journal.sqlite'));
  let status = 6;
  let stopLossRate = 0;
  const broker = {
    cancel: async () => ({ accepted: true as const }),
    editStops: async () => ({ accepted: true as const }),
    lookupOpen: async (): Promise<OpenState> => status === 6 ? { state: 'pending', waitingForMarket: false } : { state: 'cancelled', executed: false },
    lookupClose: async () => ({ state: 'unknown' as const }),
    portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [{ positionId: 3384520391, instrument: 'etoro:1001' as const, units: 0.25, openRate: 238.4, stopLossRate, takeProfitRate: 248.04 }] }),
    closedPositions: async () => [],
  };
  const cancel = await journal.submitCancel(broker, { orderId: 13902598, instrument: 'etoro:1001', symbol: 'AAPL' });
  const edit = await journal.submitEdit(broker, 3384520391, { stopLossRate: 233.73 });
  await journal.reconcile(broker);
  assert.equal(journal.get(cancel.id)!.state, 'accepted');
  assert.equal(journal.get(edit.id)!.state, 'accepted');
  status = 7;
  stopLossRate = 233.73;
  await journal.reconcile(broker);
  assert.equal(journal.get(cancel.id)!.state, 'done');
  assert.equal(journal.get(edit.id)!.state, 'done');
  journal.close();
});

test('Spec journal: reconciliation runs every minute', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const journal = openJournal(join(tempDir(t), 'journal.sqlite'));
  let rounds = 0;
  const reconciler = startReconciler(journal, { lookupOpen: async () => ({ state: 'pending', waitingForMarket: false }), lookupClose: async () => ({ state: 'pending' }),
    portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [] }), closedPositions: async () => [] },
    RECONCILE_INTERVAL_MS, () => { rounds++; });
  assert.equal(RECONCILE_INTERVAL_MS, 60_000);
  t.mock.timers.tick(59_999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rounds, 0);
  t.mock.timers.tick(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rounds, 1);
  reconciler.stop();
  journal.close();
});

// Rule: each saved intent reaches eToro at most once, and while an intent for a stock or position is
// unresolved no new order for it is sent, whatever the order of submits, eToro answers, lookups and
// restarts. Checked for opens and for closes. Here each answer arrives before the next step; the
// spec check replays at the end of this file cover answers that arrive late, with an open and a
// close in flight together.
type Step = 'submit:accepted' | 'submit:refused' | 'submit:lost' | 'submit:5xx' | 'submit:crash' | 'restart'
  | 'lookup:pending' | 'lookup:filled' | 'lookup:cancelled' | 'lookup:terminal' | 'lookup:fails';
const STEPS: Step[] = ['submit:accepted', 'submit:refused', 'submit:lost', 'submit:5xx', 'submit:crash', 'restart',
  'lookup:pending', 'lookup:filled', 'lookup:cancelled', 'lookup:terminal', 'lookup:fails'];
const DEPTH = 3;
const KINDS = ['open', 'close'] as const;
type Kind = typeof KINDS[number];
const POSITION = 3384520391;

async function runSequence(path: string, kind: Kind, sequence: Step[]) {
  const label = `${kind}: ${sequence.join(' > ')}`;
  const sentIds: string[] = [];
  let lookupAnswer: Step = 'lookup:pending';
  let nextOrder = 13902598;
  const lookups: Lookups = {
    lookupOpen: async ({ orderId }) => {
      if (lookupAnswer === 'lookup:fails') throw new Error('ECONNRESET');
      if (lookupAnswer === 'lookup:filled') return { state: 'filled', orderId, positionId: POSITION };
      if (lookupAnswer === 'lookup:terminal') return { state: 'partial-terminal', orderId, positionId: POSITION };
      if (lookupAnswer === 'lookup:cancelled') return { state: 'cancelled', executed: false };
      return { state: 'pending', waitingForMarket: false };
    },
    lookupClose: async () => {
      if (lookupAnswer === 'lookup:fails') throw new Error('ECONNRESET');
      if (lookupAnswer === 'lookup:filled') return { state: 'filled', positionId: POSITION, remainingUnits: 0 };
      if (lookupAnswer === 'lookup:terminal') return { state: 'terminal-partial' };
      if (lookupAnswer === 'lookup:cancelled') return { state: 'cancelled', executed: false };
      return { state: 'pending' };
    },
    portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [] }),
    closedPositions: async () => [],
  };
  // Model of the rule, kept apart from the journal: each sent intent that may have made an order,
  // and whether a lookup by order number can still settle it. The subject is busy while any is open.
  const model: { settleable: boolean; open: boolean }[] = [];
  const busy = () => model.some(intent => intent.open);
  let journal = openJournal(path);
  const journals = [journal];
  for (const step of sequence) {
    if (step.startsWith('submit:')) {
      const allowed = !busy();
      const before = sentIds.length;
      const outcome = step.slice('submit:'.length);
      const answer = async (requestId: string) => {
        sentIds.push(requestId);
        if (outcome === 'accepted') return { orderId: nextOrder++ };
        if (outcome === 'refused') throw new BrokerStatusError(400, null);
        if (outcome === '5xx') throw new BrokerStatusError(503, null);
        if (outcome === 'lost') throw new BrokerUnconfirmedError('connection failed');
        return new Promise<never>(() => {});
      };
      const submit = () => kind === 'open'
        ? journal.submitOpen({ open: (_order: OpenOrder, requestId: string) => answer(requestId) }, AAPL)
        : journal.submitClose({ close: (_position: number, _instrument: InstrumentKey, requestId: string) => answer(requestId) }, POSITION, 'etoro:1001');
      if (outcome === 'crash') {
        void submit().catch(() => undefined);
        await new Promise(resolve => setImmediate(resolve));
        journal = openJournal(path);
        journals.push(journal);
      } else {
        await submit().catch(() => undefined);
      }
      assert.equal(sentIds.length - before, allowed ? 1 : 0, `send allowed=${allowed} in ${label}`);
      if (allowed && outcome !== 'refused') model.push({ settleable: outcome === 'accepted', open: true });
    } else if (step === 'restart') {
      journal = openJournal(path);
      journals.push(journal);
    } else {
      lookupAnswer = step;
      await journal.reconcile(lookups);
      for (const intent of model) {
        if (!intent.settleable || !intent.open) continue;
        if (step === 'lookup:filled' || step === 'lookup:cancelled') intent.open = false;
        // An open that ended part-filled holds a position and is settled; a close that ended
        // part-filled needs a person and is never settled by a later lookup.
        if (step === 'lookup:terminal') { if (kind === 'open') intent.open = false; else intent.settleable = false; }
      }
    }
    assert.equal(new Set(sentIds).size, sentIds.length, `an intent was sent twice in ${label}`);
  }
  for (const item of journals) item.close();
}

test(`Formal verification (bounded, every sequence of ${DEPTH} steps over ${STEPS.length} events, for opens and closes): an unresolved intent is never sent again`, { timeout: 600_000 }, async t => {
  const dir = tempDir(t);
  let run = 0;
  const walk = async (kind: Kind, prefix: Step[]): Promise<void> => {
    if (prefix.length === DEPTH) { await runSequence(join(dir, `run-${run++}.sqlite`), kind, prefix); return; }
    for (const step of STEPS) await walk(kind, [...prefix, step]);
  };
  for (const kind of KINDS) await walk(kind, []);
  assert.equal(run, KINDS.length * STEPS.length ** DEPTH);
});

// Spec check replays. Rule they cover: no new order for a stock or position is sent while an
// earlier one for it may still be live and unsettled. A written spec of that rule (two subjects,
// answers that arrive late and in any order, restarts, lookups) was explored over every order of
// events up to 7 steps. With each safeguard removed it found the shortest order below that sends a
// second live order; these replay those orders, and one where a new order is allowed, on the real
// journal. "sent" or "held" is the spec's answer for that submit.
// The spec treats saving and sending as one step, has no resend of an existing intent, and gives
// no answer after a restart. Saving before the send is checked by the two journeys above, and
// at-most-once sending of each intent by the bounded check above.
const REPLAYS: [string, string[]][] = [
  ['a 5xx answer keeps the stock locked', ['submit S sent', 'answer S 5xx', 'submit S held']],
  ['a send still awaiting its answer keeps the stock locked', ['submit S sent', 'submit S held']],
  ['a restart during a send keeps the stock locked', ['submit S sent', 'restart', 'submit S held']],
  ['a close that ended part-filled keeps its position locked', ['submit P sent', 'answer P accepted', 'lookup terminal', 'submit P held']],
  ['a filled order frees its stock while a close is still waiting', ['submit S sent', 'submit P sent', 'answer S accepted', 'lookup filled', 'submit S sent', 'submit P held']],
];

for (const [name, steps] of REPLAYS) {
  test(`Spec check replay: ${name}`, { timeout: 5_000 }, async t => {
    const path = join(tempDir(t), 'journal.sqlite');
    const waiting: Record<'S' | 'P', { resolve: (value: { orderId: number }) => void; reject: (error: Error) => void }[]> = { S: [], P: [] };
    const sends = { S: 0, P: 0 };
    const deferred = (subject: 'S' | 'P') => {
      sends[subject]++;
      return new Promise<{ orderId: number }>((resolve, reject) => { waiting[subject].push({ resolve, reject }); });
    };
    const broker = { open: () => deferred('S'), close: () => deferred('P') };
    let result = 'pending';
    const lookups: Lookups = {
      lookupOpen: async ({ orderId }) => result === 'filled' ? { state: 'filled', orderId, positionId: 3384520391 }
        : result === 'terminal' ? { state: 'partial-terminal', orderId, positionId: 3384520391 } : { state: 'pending', waitingForMarket: false },
      lookupClose: async () => result === 'filled' ? { state: 'filled', positionId: 3384520391, remainingUnits: 0 }
        : result === 'terminal' ? { state: 'terminal-partial' } : { state: 'pending' },
      portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [] }),
      closedPositions: async () => [],
    };
    let journal = openJournal(path);
    const journals = [journal];
    const settling: Promise<unknown>[] = [];
    for (const step of steps) {
      const [verb, a, b] = step.split(' ');
      if (verb === 'submit') {
        const subject = a as 'S' | 'P';
        const before = sends[subject];
        settling.push((subject === 'S' ? journal.submitOpen(broker, AAPL) : journal.submitClose(broker, 3384520391, 'etoro:1001')).catch(() => undefined));
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(sends[subject] - before, b === 'sent' ? 1 : 0, step);
      } else if (verb === 'answer') {
        const answer = waiting[a as 'S' | 'P'].shift()!;
        if (b === 'accepted') answer.resolve({ orderId: a === 'S' ? 13902598 : 13904638 });
        else if (b === '5xx') answer.reject(new BrokerStatusError(503, null));
        else if (b === '4xx') answer.reject(new BrokerStatusError(400, null));
        else answer.reject(new BrokerUnconfirmedError('connection failed'));
        await new Promise(resolve => setImmediate(resolve));
      } else if (verb === 'restart') {
        journal = openJournal(path);
        journals.push(journal);
      } else {
        result = a;
        await journal.reconcile(lookups);
      }
    }
    for (const item of journals) item.close();
  });
}

// An open as the eToro-only build saved it, before instrument keys: its subject names eToro's
// numeric id alone and its payload carries that id as instrumentId.
function savePreKeyOpen(path: string, instrumentId: number, state: string, orderId: number | null) {
  const db = new DatabaseSync(path);
  const at = '2026-12-04T15:00:00.000Z';
  db.prepare('INSERT INTO intents (id, kind, subject, payload, state, order_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(`pre-key-${instrumentId}-${state}`, 'open', `instrument:${instrumentId}`,
      JSON.stringify({ symbol: instrumentId === 1001 ? 'AAPL' : 'MSFT', instrumentId, units: 0.25, limitRate: 238.5, stopLossRate: 233.73, takeProfitRate: 248.04 }),
      state, orderId, at, at);
  db.close();
}

test('Formal verification (bounded, 6 unresolved states x saved before or during the upgrade x same or other stock): an open saved before instrument keys still blocks a new open for its stock, and only for its stock', async t => {
  const dir = tempDir(t);
  let run = 0;
  for (const state of UNRESOLVED) {
    for (const moment of ['before upgrade', 'while upgraded build runs'] as const) {
      for (const order of [AAPL, MSFT]) {
        const path = join(dir, `journal-${run++}.sqlite`);
        openJournal(path).close();
        if (moment === 'before upgrade') savePreKeyOpen(path, 1001, state, 13902598);
        const journal = openJournal(path);
        if (moment === 'while upgraded build runs') savePreKeyOpen(path, 1001, state, 13902598);
        let sent = 0;
        const submitted = journal.submitOpen({ open: async () => { sent++; return { orderId: 13902599 }; } }, order);
        const label = `${state}, ${moment}, ${order.symbol}`;
        if (order === AAPL) {
          await assert.rejects(submitted, /unresolved intent already covers instrument:etoro:1001/, label);
          assert.equal(sent, 0, label);
        } else {
          assert.equal((await submitted).state, 'accepted', label);
          assert.equal(sent, 1, label);
        }
        journal.close();
      }
    }
  }
});

test('Spec journal upgrade: a pre-key open gets its etoro: subject and is looked up by its etoro: key', async t => {
  const path = join(tempDir(t), 'journal.sqlite');
  openJournal(path).close();
  savePreKeyOpen(path, 1001, 'accepted', 13902598);
  const journal = openJournal(path);
  const reader = new DatabaseSync(path);
  assert.deepEqual({ ...reader.prepare('SELECT subject, payload FROM intents').get() }, {
    subject: 'instrument:etoro:1001',
    payload: JSON.stringify({ symbol: 'AAPL', instrumentId: 1001, units: 0.25, limitRate: 238.5, stopLossRate: 233.73, takeProfitRate: 248.04 }),
  });
  reader.close();
  const asked: unknown[] = [];
  await journal.reconcile({
    lookupOpen: async expected => { asked.push(expected); return { state: 'filled', orderId: expected.orderId, positionId: 3384520391 }; },
    lookupClose: async () => ({ state: 'unknown' }),
    portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [] }),
    closedPositions: async () => [],
  });
  // A filled open is looked up again in the same round to see whether its position has closed.
  assert.ok(asked.length > 0);
  for (const expected of asked) assert.deepEqual(expected, { orderId: 13902598, instrument: 'etoro:1001', symbol: 'AAPL' });
  assert.equal(journal.get('pre-key-1001-accepted')?.state, 'filled');
  journal.close();
});

// Intent: record the closes eToro makes itself, at a position's attached stop loss or take profit,
// in the order journal with the close rate, time, exit reason and realized US dollar P&L, so
// telemetry and the real-money gate do not miss them. The buy is the 4 Dec 2026 AAPL buy of recorded-lookups.ts, with made-up prices;
// eToro's history rows are in its documented shape (documented-history.ts).
const VENUE_BUY: OpenOrder = { symbol: 'AAPL', instrument: 'etoro:1001', units: 0.25, limitRate: RECORDED_OPEN_ORDER.limitRate, stopLossRate: 231.73, takeProfitRate: 245.53 };
const HELD = { positionId: RECORDED_POSITION_ID, instrument: 'etoro:1001' as const, units: 0.25, openRate: 236.44, stopLossRate: 231.73, takeProfitRate: 245.53 };
const historyRow = (closeRate: number, closeTimestamp: string) =>
  documentedHistoryTrade({ positionId: RECORDED_POSITION_ID, closeRate, closeTimestamp, stopLossRate: 231.73, takeProfitRate: 245.53 });
const placeBuy = (journal: Journal) => journal.submitOpen({ open: async () => ({ orderId: RECORDED_OPEN_ORDER.orderId }) }, VENUE_BUY);
const closesOf = (journal: Journal) => journal.fills().filter(fill => fill.kind === 'close');

// eToro as the journal reads it for the recorded buy: held until closed, then gone from the
// portfolio with the buy's own lookup answering closed, and in the history once history is set.
function venue() {
  const state = { closed: false, history: [] as unknown[], historyReads: [] as string[], historyFails: false };
  const openLookup = () => {
    const answer = structuredClone(recordedOpenLookup);
    answer.positionExecutions[0].state = state.closed ? 'closed' : 'open';
    return answer;
  };
  const lookups: Lookups = {
    lookupOpen: async expected => parseOpenLookup(openLookup(), { ...expected, instrumentId: RECORDED_OPEN_ORDER.instrumentId }),
    lookupClose: async orderId => parseCloseLookup(recordedCloseLookup, orderId),
    portfolio: async () => ({ cashCents: 10_001_762, heldOrders: [], positions: state.closed ? [] : [HELD] }),
    closedPositions: async since => {
      state.historyReads.push(since);
      if (state.historyFails) throw new Error('ECONNRESET');
      return parseTradeHistory(state.history).trades;
    },
  };
  return { state, lookups };
}

for (const exit of [
  // 0.25 x (231.73 - 236.44) = -US$1.1775, which rounds to -118 cents.
  { closeRate: 231.73, at: '2026-12-04T14:31:05.112Z', reason: 'venue-stop-loss', cents: -118 },
  // 0.25 x (245.53 - 236.44) = US$2.2725, which rounds to 227 cents.
  { closeRate: 245.53, at: '2026-12-04T15:02:41.530Z', reason: 'venue-take-profit', cents: 227 },
]) {
  test(`Spec venue closes: a ${exit.reason} close is recorded once, with eToro's rate, time and net profit, after its history lists it and across restarts`, async t => {
    const dir = tempDir(t);
    const path = join(dir, 'orders.sqlite');
    const clock = () => new Date('2026-12-04T02:05:00.000Z');
    const { state, lookups } = venue();
    let journal = openJournal(path, clock);
    const buy = await placeBuy(journal);
    journal.recordAttribution(buy.id, { strategyId: 'plan:claude-api', planSeq: 3, entryCondition: 'breakout_above_prior_high', conviction: 0.8,
      gitHead: '5719688d1f6bb3d0e1b5c0f8f1e0c2a4b6d8e0f2', riskConfigSha256: 'a'.repeat(64) });
    await journal.reconcile(lookups);
    assert.equal(journal.get(buy.id)!.state, 'filled');
    assert.deepEqual(state.historyReads, [], 'no history read while nothing has closed');

    // eToro closes the position before its history lists the close.
    state.closed = true;
    await journal.reconcile(lookups);
    assert.equal(journal.get(buy.id)!.state, 'filled-closed');
    assert.deepEqual(closesOf(journal), []);
    assert.deepEqual(journal.awaitingCloseRecord().map(intent => intent.id), [buy.id]);
    assert.deepEqual(state.historyReads, ['2026-12-03'], 'read from the day before the buy was saved');
    const listed = spawnSync(process.execPath, ['scripts/orders.ts', 'list', '--data', dir], { encoding: 'utf8' });
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, new RegExp(`position ${RECORDED_POSITION_ID} closed at eToro, close record not yet read from its trade history \\(buy ${buy.id}, order ${RECORDED_OPEN_ORDER.orderId}\\)`));
    journal.close();

    state.history = [historyRow(exit.closeRate, exit.at)];
    journal = openJournal(path, clock);
    await journal.reconcile(lookups);
    journal.close();
    journal = openJournal(path, clock);
    await journal.reconcile(lookups);
    assert.deepEqual(closesOf(journal), [{ intentId: null, kind: 'close', symbol: 'AAPL', orderId: null, positionId: RECORDED_POSITION_ID, instrument: 'etoro:1001',
      price: exit.closeRate, units: 0.25, conversionRate: null, feesUsd: 0, executedAt: exit.at, slippageBps: null, realizedPnlCents: exit.cents,
      strategyId: 'plan:claude-api', planSeq: 3, entryCondition: null, conviction: null, exitReason: exit.reason,
      gitHead: '5719688d1f6bb3d0e1b5c0f8f1e0c2a4b6d8e0f2', riskConfigSha256: 'a'.repeat(64), plannerConfigSha256: null }]);
    assert.deepEqual(journal.awaitingCloseRecord(), []);
    assert.equal(state.historyReads.length, 2, 'no history read once the close is recorded');
    journal.close();
  });
}

test("Spec venue closes: a position the app closed itself keeps only its own close, though eToro's history lists it too", async t => {
  const journal = openJournal(join(tempDir(t), 'orders.sqlite'));
  const { state, lookups } = venue();
  const buy = await placeBuy(journal);
  await journal.reconcile(lookups);
  const close = await journal.submitClose({ close: async () => ({ orderId: RECORDED_CLOSE_ORDER_ID }) }, RECORDED_POSITION_ID, 'etoro:1001');
  journal.recordAttribution(close.id, { exitReason: 'news-early-exit' });
  state.closed = true;
  state.history = [historyRow(235.69, '2026-12-04T02:21:02.947Z')];
  await journal.reconcile(lookups);
  await journal.reconcile(lookups);
  assert.equal(journal.get(buy.id)!.state, 'filled-closed');
  // 0.25 x (235.69 - 236.44) = -US$0.1875, the app's own close fill.
  assert.deepEqual(closesOf(journal).map(fill => [fill.intentId, fill.price, fill.realizedPnlCents, fill.exitReason]), [[close.id, 235.69, -19, 'news-early-exit']]);
  assert.deepEqual(state.historyReads, []);
  journal.close();
});

test('Spec venue closes: a failed history read, or a row naming another stock under the position number, records nothing and the position keeps waiting', async t => {
  const journal = openJournal(join(tempDir(t), 'orders.sqlite'));
  const { state, lookups } = venue();
  const buy = await placeBuy(journal);
  await journal.reconcile(lookups);
  state.closed = true;
  state.historyFails = true;
  state.history = [historyRow(231.73, '2026-12-04T14:31:05.112Z')];
  await journal.reconcile(lookups);
  assert.deepEqual([closesOf(journal).length, journal.awaitingCloseRecord().map(intent => intent.id)], [0, [buy.id]]);
  state.historyFails = false;
  state.history = [{ ...historyRow(231.73, '2026-12-04T14:31:05.112Z'), instrumentId: 1004 }];
  await journal.reconcile(lookups);
  assert.deepEqual([closesOf(journal).length, journal.awaitingCloseRecord().map(intent => intent.id)], [0, [buy.id]]);
  state.history = [historyRow(231.73, '2026-12-04T14:31:05.112Z')];
  await journal.reconcile(lookups);
  assert.deepEqual(closesOf(journal).map(fill => [fill.exitReason, fill.realizedPnlCents]), [['venue-stop-loss', -118]]);
  journal.close();
});

// Intent (the review of this change, where the captain chose to record eToro's close whenever the
// app's own close left no record): a close the app sent whose answer was lost before an order
// number does not hide the close eToro made at the position's stop.
test("Spec venue closes: eToro's stop close is recorded from its history though a close the app sent lost its answer before an order number", async t => {
  const journal = openJournal(join(tempDir(t), 'orders.sqlite'));
  const { state, lookups } = venue();
  await placeBuy(journal);
  await journal.reconcile(lookups);
  state.closed = true;
  const close = await journal.submitClose({ close: async () => { throw new BrokerUnconfirmedError('connection reset'); } }, RECORDED_POSITION_ID, 'etoro:1001');
  assert.deepEqual([close.state, close.orderId], ['unknown', null]);
  state.history = [historyRow(231.73, '2026-12-04T14:31:05.112Z')];
  await journal.reconcile(lookups);
  assert.deepEqual(closesOf(journal).map(fill => [fill.intentId, fill.exitReason, fill.price, fill.realizedPnlCents]), [[null, 'venue-stop-loss', 231.73, -118]]);
  assert.deepEqual(journal.awaitingCloseRecord(), []);
  journal.close();
});

// Intent: one close record a position. The reconciler runs on its own timer beside the loop's
// sends, so a round can run while the app's close is being sent; the close's own fill stays the one
// record though eToro's history already lists the close during that round.
test("Spec venue closes: a round while the app's close is being sent records nothing from the history, and the close's own fill is the one record", async t => {
  const journal = openJournal(join(tempDir(t), 'orders.sqlite'));
  const { state, lookups } = venue();
  await placeBuy(journal);
  await journal.reconcile(lookups);
  const close = await journal.submitClose({ close: async () => {
    state.closed = true;
    state.history = [historyRow(235.69, '2026-12-04T02:21:02.947Z')];
    await journal.reconcile(lookups);
    return { orderId: RECORDED_CLOSE_ORDER_ID };
  } }, RECORDED_POSITION_ID, 'etoro:1001');
  await journal.reconcile(lookups);
  assert.deepEqual(closesOf(journal).map(fill => [fill.intentId, fill.price, fill.realizedPnlCents]), [[close.id, 235.69, -19]]);
  journal.close();
});

// Rule: a position the app bought gets at most one close record, and once it has closed and
// eToro's history lists it, exactly one: the app's own close fill when it has one, otherwise
// eToro's history row, its exit reason read from the close rate. Checked over every order of
// VENUE_DEPTH events after a filled buy, then the history listing it and a round: eToro closing it
// at its stop, the history listing a close, the app sending a close that eToro fills, refuses, or
// answers with no answer whether or not it acted, reconcile rounds and restarts.
type VenueStep = 'venue-closes' | 'history-lists' | 'app-close:filled' | 'app-close:refused' | 'app-close:lost-acted' | 'app-close:lost' | 'round' | 'restart';
const VENUE_STEPS: VenueStep[] = ['venue-closes', 'history-lists', 'app-close:filled', 'app-close:refused', 'app-close:lost-acted', 'app-close:lost', 'round', 'restart'];
const VENUE_DEPTH = 4;

async function runVenueSequence(path: string, sequence: VenueStep[]) {
  const label = sequence.join(' > ');
  const { state, lookups } = venue();
  // Model, kept apart from the journal: who closed the position, and whether the app's own close
  // came back with an order number that eToro filled.
  let closedBy: 'venue' | 'app' | null = null;
  let appFilled = false;
  // eToro's history row for each closer, as the history-lists event writes it: closed at the stop,
  // or at 235.69 by the app, under the stop's 231.73 and the target's 245.53.
  // 0.25 x (231.73 - 236.44) = -US$1.1775 and 0.25 x (235.69 - 236.44) = -US$0.1875.
  const expectedFromHistory = { venue: ['venue-stop-loss', 231.73, -118], app: ['venue-other', 235.69, -19] };
  let journal = openJournal(path);
  const journals = [journal];
  await placeBuy(journal);
  await journal.reconcile(lookups);
  const step = async (event: VenueStep) => {
    if (event === 'venue-closes') {
      if (closedBy === null) { closedBy = 'venue'; state.closed = true; }
    } else if (event === 'history-lists') {
      if (closedBy !== null) state.history = [closedBy === 'venue' ? historyRow(231.73, '2026-12-04T14:31:05.112Z') : historyRow(235.69, '2026-12-04T02:21:02.947Z')];
    } else if (event.startsWith('app-close:')) {
      const outcome = event.slice('app-close:'.length);
      await journal.submitClose({ close: async () => {
        const held = closedBy === null;
        // eToro refuses to close a position it no longer holds; a lost answer says nothing either way.
        if (outcome === 'refused' || (outcome === 'filled' && !held)) throw new BrokerStatusError(400, null);
        if (held && (outcome === 'filled' || outcome === 'lost-acted')) { closedBy = 'app'; state.closed = true; appFilled = outcome === 'filled'; }
        if (outcome === 'filled') return { orderId: RECORDED_CLOSE_ORDER_ID };
        throw new BrokerUnconfirmedError('connection reset');
      } }, RECORDED_POSITION_ID, 'etoro:1001').catch(() => undefined);
    } else if (event === 'restart') {
      journal = openJournal(path);
      journals.push(journal);
    } else {
      await journal.reconcile(lookups);
    }
    const closes = closesOf(journal);
    assert.ok(closes.length <= 1, `two close records in ${label}`);
    for (const fill of closes) {
      if (fill.intentId !== null) { assert.ok(appFilled, `an app close record with no fill from eToro in ${label}`); continue; }
      assert.ok(closedBy !== null && !appFilled, `a close from the history for a position open or closed by the app's filled close in ${label}`);
      assert.deepEqual([fill.exitReason, fill.price, fill.realizedPnlCents], expectedFromHistory[closedBy], label);
    }
  };
  for (const event of sequence) await step(event);
  await step('history-lists');
  await step('round');
  const closes = closesOf(journal);
  if (closedBy === null) assert.deepEqual(closes, [], label);
  else if (appFilled) assert.ok(closes.length === 1 && closes[0].intentId !== null, `the app's own close not recorded alone in ${label}`);
  else assert.deepEqual(closes.map(fill => [fill.intentId, fill.exitReason, fill.price, fill.realizedPnlCents]), [[null, ...expectedFromHistory[closedBy]]], `eToro's close not recorded in ${label}`);
  for (const item of journals) item.close();
}

test(`Formal verification (bounded, every order of ${VENUE_DEPTH} events over ${VENUE_STEPS.length}, then the history listing and a round): a position gets at most one close record, and once it has closed and eToro's history lists it, exactly one`, { timeout: 900_000 }, async t => {
  const dir = tempDir(t);
  let run = 0;
  const walk = async (prefix: VenueStep[]): Promise<void> => {
    if (prefix.length === VENUE_DEPTH) { await runVenueSequence(join(dir, `venue-${run++}.sqlite`), prefix); return; }
    for (const event of VENUE_STEPS) await walk([...prefix, event]);
  };
  await walk([]);
  assert.equal(run, VENUE_STEPS.length ** VENUE_DEPTH);
});

// Rule, from the captain's choice on the split-close review: on Real, when the bot sold part of a
// position and eToro sold the rest, the rest is recorded once from eToro's history and no unit is
// counted twice. Checked over every order of SPLIT_DEPTH events after the bot's own 0.125-unit close of
// the 0.25-unit buy, then eToro's listing of the rest and a round: eToro's history listing the bot's
// own close again (a row of the same 0.125 units at that close's moment), eToro closing the rest at
// its stop, the history listing that close, reconcile rounds and restarts.
type SplitStep = 'own-row-listed' | 'rest-closes' | 'rest-listed' | 'round' | 'restart';
const SPLIT_STEPS: SplitStep[] = ['own-row-listed', 'rest-closes', 'rest-listed', 'round', 'restart'];
const SPLIT_DEPTH = 4;

async function runSplitSequence(path: string, sequence: SplitStep[]) {
  const label = sequence.join(' > ');
  const half = (row: Record<string, unknown>, netProfit: number) => ({ ...row, units: 0.125, netProfit, investment: 29.56, initialInvestment: 29.56 });
  // 0.125 x (235.69 - 236.44) = -US$0.09375, the bot's own close; 0.125 x (231.73 - 236.44) = -US$0.58875 at the stop.
  const ownRow = half(historyRow(235.69, '2026-12-04T02:21:02.947Z'), -0.0938);
  const restRow = half(historyRow(231.73, '2026-12-04T14:31:05.112Z'), -0.5888);
  const partial = structuredClone(recordedCloseLookup);
  partial.positions[0].units = 0.125;
  let restClosed = false;
  let goneUnrecorded = false;
  let history: unknown[] = [];
  const lookups: Lookups = {
    lookupOpen: async expected => {
      const answer = structuredClone(recordedOpenLookup);
      answer.positionExecutions[0].state = restClosed ? 'closed' : 'open';
      return parseOpenLookup(answer, { ...expected, instrumentId: RECORDED_OPEN_ORDER.instrumentId });
    },
    lookupClose: async orderId => parseCloseLookup(partial, orderId),
    portfolio: async () => ({ cashCents: 10_001_762, heldOrders: [], positions: restClosed ? [] : [{ ...HELD, units: 0.125 }] }),
    closedPositions: async () => parseTradeHistory(history).trades,
  };
  let journal = openJournal(path, undefined, { recoverOwnBook: true });
  const journals = [journal];
  await placeBuy(journal);
  await journal.reconcile(lookups);
  await journal.submitClose({ close: async () => ({ orderId: RECORDED_CLOSE_ORDER_ID }) }, RECORDED_POSITION_ID, 'etoro:1001');
  await journal.reconcile(lookups);
  const step = async (event: SplitStep) => {
    if (event === 'own-row-listed') history = [...history, ownRow];
    else if (event === 'rest-closes') restClosed = true;
    else if (event === 'rest-listed') { if (restClosed && !history.includes(restRow)) history = [...history, restRow]; }
    else if (event === 'restart') { journal = openJournal(path, undefined, { recoverOwnBook: true }); journals.push(journal); }
    else {
      await journal.reconcile(lookups);
      if (restClosed && !history.includes(restRow)) goneUnrecorded = true;
    }
    const closes = closesOf(journal);
    const fromHistory = closes.filter(fill => fill.intentId === null);
    if (event === 'round' && restClosed && history.includes(restRow)) assert.equal(fromHistory.length, 1, `a listed rest not recorded by a round in ${label}`);
    assert.ok(closes.reduce((sum, fill) => sum + fill.units!, 0) <= 0.25 + 1e-9, `more units closed than bought in ${label}`);
    assert.ok(fromHistory.length <= 1, `two history records in ${label}`);
    for (const fill of fromHistory) {
      assert.ok(restClosed, `a history record while eToro still holds the rest in ${label}`);
      assert.deepEqual([fill.units, fill.price, fill.realizedPnlCents], [0.125, 231.73, -59], label);
    }
    const realized = journal.realizedPnlCents();
    // Before the rest is recorded the closed result is the bot's own close, and unknown once a round saw
    // eToro no longer hold the rest; after, both closes, each counted once.
    if (fromHistory.length) assert.equal(realized, -9 - 59, label);
    else if (goneUnrecorded) assert.equal(realized, null, `a known result while the rest is unrecorded in ${label}`);
    else assert.equal(realized, -9, label);
  };
  for (const event of sequence) await step(event);
  await step('rest-listed');
  await step('round');
  const fromHistory = closesOf(journal).filter(fill => fill.intentId === null);
  if (restClosed) {
    assert.equal(fromHistory.length, 1, `eToro's close of the rest not recorded in ${label}`);
    assert.equal(journal.realizedPnlCents(), -68, label);
    assert.deepEqual(journal.awaitingCloseRecord(), [], label);
  } else assert.deepEqual(fromHistory, [], label);
  for (const item of journals) item.close();
}

test(`Formal verification (bounded, every order of ${SPLIT_DEPTH} events over ${SPLIT_STEPS.length} on Real, then the history listing and a round): after the bot's partial close, eToro's close of the rest is recorded once and no unit is counted twice`, { timeout: 900_000 }, async t => {
  const dir = tempDir(t);
  let run = 0;
  const walk = async (prefix: SplitStep[]): Promise<void> => {
    if (prefix.length === SPLIT_DEPTH) { await runSplitSequence(join(dir, `split-${run++}.sqlite`), prefix); return; }
    for (const event of SPLIT_STEPS) await walk([...prefix, event]);
  };
  await walk([]);
  assert.equal(run, SPLIT_STEPS.length ** SPLIT_DEPTH);
});

// Intent: a caller that pins a reconcile round to one connection (the IBKR paper engine) stops it as soon as the connection changes, and Demo/eToro callers, which pass no guard, are unchanged.
test('a reconcile round with a failing guard writes nothing, including when its lookup threw, and an unguarded round still records the lookup failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'journal-guard-'));
  try {
    const journal = openJournal(join(dir, 'orders.sqlite'));
    const sent = await journal.submitOpen({ open: async () => ({ orderId: 41 }) }, AAPL);
    const lookups = (fail: boolean): Lookups => ({
      lookupOpen: async () => { if (fail) throw new Error('Gateway went away'); return { state: 'pending' } as never; },
      lookupClose: async () => ({ state: 'unknown' }) as never,
      portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [] }),
      closedPositions: async () => [],
    });
    const stale = () => { throw new Error('connection changed'); };
    for (const fail of [false, true]) {
      const before = journal.get(sent.id)!;
      await assert.rejects(journal.reconcile(lookups(fail), stale), /connection changed/);
      const after = journal.get(sent.id)!;
      assert.deepEqual([after.detail, after.lookups, after.state], [before.detail, before.lookups, before.state], fail ? 'a stale failure path is not logged as a lookup failure' : 'a stale success path writes nothing');
    }
    await journal.reconcile(lookups(true));
    assert.match(journal.get(sent.id)!.detail ?? '', /Lookup failed: Gateway went away/);
    journal.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Intent: an IBKR close's fill is saved before the state that stops its lookups, so a stop between the two leaves the close unresolved with its fill already saved, never a settled close without it.
test('an IBKR close that ended part-filled saves its fill before its state, so a stop between the two leaves it unresolved and a rerun saves it once', async t => {
  const journal = openJournal(join(tempDir(t), 'journal.sqlite'), undefined, { owner: 'ibkr-recorded' });
  const fill = { price: 235, units: 5, at: '2026-12-04T15:20:00.000Z', conversionRate: 1, feesUsd: 1 };
  const lookups: Lookups = {
    lookupOpen: async () => ({ state: 'unknown' }), lookupClose: async () => ({ state: 'terminal-partial', fill }),
    portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [] }), closedPositions: async () => [],
  };
  const close = await journal.submitClose({ close: async () => ({ orderId: 77 }) }, 100, 'ibkr:265598');
  const closeFills = () => journal.fills().filter(row => row.kind === 'close').map(row => [row.units, row.price]);
  let writes = 0;
  await assert.rejects(journal.reconcile(lookups, () => { writes += 1; if (writes >= 2) throw new Error('stopped before the state'); }), /stopped before the state/);
  assert.equal(journal.get(close.id)!.state, 'accepted', 'the close is still looked up');
  assert.deepEqual(closeFills(), [[5, 235]], 'its fill was saved first');
  await journal.reconcile(lookups);
  assert.equal(journal.get(close.id)!.state, 'terminal-partial');
  assert.deepEqual(closeFills(), [[5, 235]], 'the rerun saved nothing twice');
  assert.match(stuckReason({ kind: 'close', state: 'terminal-partial', orderId: 77 }, 'ibkr-recorded')!, /IBKR is not asked again/);
  assert.match(stuckReason({ kind: 'close', state: 'terminal-partial', orderId: 77 })!, /eToro is not asked again/);
  journal.close();
});

// Intent: the same ordering holds across a restart: a stop between the fill and the state, then the journal file opened again, leaves one saved fill and the close looked up again until it settles, for a full close as for a part-filled one.
test('an IBKR close stopped between its fill and its state is looked up again after the journal is reopened, and saves its fill once', async t => {
  const file = join(tempDir(t), 'journal.sqlite');
  const fill = { price: 235, units: 5, at: '2026-12-04T15:20:00.000Z', conversionRate: 1, feesUsd: 1 };
  for (const [name, answer, settled] of [
    ['part-filled', { state: 'terminal-partial', fill } as const, 'terminal-partial'],
    ['filled', { state: 'filled', positionId: 100, remainingUnits: 0, fill } as const, 'closed'],
  ] as const) {
    const path = `${file}.${name}`;
    const lookups: Lookups = {
      lookupOpen: async () => ({ state: 'unknown' }), lookupClose: async () => answer,
      portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [] }), closedPositions: async () => [],
    };
    let journal = openJournal(path, undefined, { owner: 'ibkr-recorded' });
    const close = await journal.submitClose({ close: async () => ({ orderId: 77 }) }, 100, 'ibkr:265598');
    let writes = 0;
    await assert.rejects(journal.reconcile(lookups, () => { writes += 1; if (writes >= 2) throw new Error('stopped before the state'); }), /stopped before the state/, name);
    journal.close();
    journal = openJournal(path, undefined, { owner: 'ibkr-recorded' });
    const closeFills = () => journal.fills().filter(row => row.kind === 'close').map(row => [row.units, row.price]);
    assert.equal(journal.get(close.id)!.state, 'accepted', `${name}: still looked up after the reopen`);
    assert.deepEqual(closeFills(), [[5, 235]], `${name}: its fill survived the stop`);
    await journal.reconcile(lookups);
    assert.equal(journal.get(close.id)!.state, settled, name);
    assert.deepEqual(closeFills(), [[5, 235]], `${name}: the rerun saved nothing twice`);
    journal.close();
  }
});
