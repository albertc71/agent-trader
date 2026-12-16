import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCloseLookup, parseOpenLookup } from '../broker/adapters/etoro/broker.ts';
import { RECORDED_CLOSE_ORDER_ID, RECORDED_OPEN_ORDER, RECORDED_POSITION_ID, recordedCloseLookup, recordedHistoryTrade, recordedOpenLookup } from '../broker/adapters/etoro/recorded-lookups.ts';
import { HELD, journalCases, placeBuy, venue } from '../orders/test-journal.ts';
import { AAPL_BUY, MSFT_BUY, engineFor, inputs } from './test-inputs.ts';

// VISION.md, churn brakes: every Demo buy of the stock waits for the last part of a split
// close to be timed and for four hours to pass, even if the app's sale is already hours old.
const finalAt = '2026-12-04T14:31:05.112Z';
const unlock = Date.parse('2026-12-04T18:31:05.112Z');
const remainder = { ...recordedHistoryTrade, closeTimestamp: finalAt, units: 0.13, netProfit: -0.1, investment: 30.74, initialInvestment: 30.74 };

function splitSale(sold: number) {
  const { state, lookups } = venue();
  const sale = structuredClone(recordedCloseLookup);
  sale.positions[0].units = sold;
  lookups.lookupClose = async orderId => {
    const answer = parseCloseLookup(sale, orderId);
    return answer.state === 'filled' && !state.closed ? { ...answer, remainingUnits: 1 } : answer;
  };
  lookups.portfolio = async () => ({ cashCents: 10_001_762, heldOrders: [], positions: state.closed ? [] : [{ ...HELD, units: 0.25 - sold }] });
  return { state, lookups };
}

test('Demo split close: a pending sale lookup or missing opening fill cannot release a buy before the last exit', async t => {
  const { engine, clock } = engineFor(t, { now: new Date('2026-12-04T02:05:00Z') });
  const cases = journalCases(t, { now: () => clock.now });
  let journal = cases.start();
  const { state, lookups } = splitSale(0.12);
  const noRate = structuredClone(recordedOpenLookup);
  noRate.positionExecutions[0].openingData.avgConversionRate = 0;
  const incomplete = { ...lookups, lookupOpen: async () => parseOpenLookup(noRate, RECORDED_OPEN_ORDER) };
  await placeBuy(journal);
  noRate.positionExecutions[0].state = 'open';
  clock.now = new Date('2026-12-04T02:06:00Z');
  await journal.reconcile({ ...incomplete, portfolio: venue().lookups.portfolio });
  clock.now = new Date('2026-12-04T02:21:00Z');
  await journal.submitClose({ close: async () => ({ orderId: RECORDED_CLOSE_ORDER_ID }) }, RECORDED_POSITION_ID, AAPL_BUY.instrument);
  clock.now = new Date('2026-12-04T15:00:00Z');
  state.closed = true;
  noRate.positionExecutions[0].state = 'closed';
  state.history = [remainder];
  const sent: string[] = [];
  const tryBuy = async () => {
    const given = inputs();
    given.account.at = given.stock.quote!.at = given.stock.chartScreenedAt = clock.now.toISOString();
    const result = await engine.placeBuy(journal, { open: async (order, _id, guard) => {
      guard?.(); sent.push(order.symbol); return { orderId: RECORDED_CLOSE_ORDER_ID + 1 };
    } }, AAPL_BUY, given);
    return result.verdict.approved ? 'approved' : result.verdict.gate;
  };
  await journal.reconcile({ ...incomplete, lookupClose: async () => ({ state: 'pending' }) });
  assert.equal(await tryBuy(), 9, 'history must wait for the lookup, but the brake must already hold');
  await journal.reconcile(incomplete);
  journal = cases.restart();
  assert.equal(await tryBuy(), 9, 'the units bought are not known');
  await journal.reconcile(lookups);
  journal = cases.restart();
  clock.now = new Date(unlock - 1);
  assert.equal(await tryBuy(), 9);
  assert.deepEqual(sent, []);
  clock.now = new Date(unlock);
  assert.equal(await tryBuy(), 'approved');
  assert.deepEqual(sent, ['AAPL']);
});

// A sale without a conversion rate leaves no app fill. Its history row alone must not
// establish the final exit or prevent a complete record from settling it later.
test('Demo split close: a partial history row cannot time an entire position when the app fill is missing', async t => {
  const { engine, clock } = engineFor(t, { now: new Date('2026-12-04T02:06:00Z') });
  const cases = journalCases(t, { now: () => clock.now });
  await cases.seedBuy();
  const journal = cases.start();
  const { state, lookups } = venue();
  const sale = structuredClone(recordedCloseLookup);
  sale.positions[0].conversionRate = 0;
  sale.positions[0].units = 0.12;
  lookups.lookupClose = async id => parseCloseLookup(sale, id);
  clock.now = new Date('2026-12-04T02:21:00Z');
  await journal.submitClose({ close: async () => ({ orderId: RECORDED_CLOSE_ORDER_ID }) }, RECORDED_POSITION_ID, AAPL_BUY.instrument);
  state.closed = true;
  clock.now = new Date(unlock);
  state.history = [{ ...recordedHistoryTrade, units: 0.12, netProfit: -0.09, investment: 28.37, initialInvestment: 28.37 }];
  await journal.reconcile(lookups);
  assert.ok(engine.buyBrakeHold('AAPL', AAPL_BUY.instrument, journal.tradeHistory));
  state.history = [{ ...recordedHistoryTrade, closeTimestamp: finalAt }];
  await journal.reconcile(lookups);
  assert.equal(engine.buyBrakeHold('AAPL', AAPL_BUY.instrument, journal.tradeHistory), null);
});

test('Formal verification (bounded): Demo re-entry after a split close depends on the last execution, not the earlier sale or the history read', async t => {
  const { engine, clock } = engineFor(t, { now: new Date('2026-12-04T02:06:00Z') });
  const cases = journalCases(t, { now: () => clock.now });
  await cases.seedBuy();
  // Equal halves make the app's own history row an exact quantity match, but not a later sale.
  for (const [sold, last] of [[0.12, remainder], [0.125, { ...remainder, units: 0.125, netProfit: -0.0938, investment: 29.56, initialInvestment: 29.56 }]] as const) {
    const conflict = { ...last, closeTimestamp: '2026-12-04T14:45:00Z' };
    const replies = [
      { name: 'not listed', rows: [], known: false },
      { name: 'whole position', rows: [{ ...recordedHistoryTrade, closeTimestamp: finalAt }], known: false },
      { name: 'other stock', rows: [{ ...last, instrumentId: 1004 }], known: false },
      { name: 'earlier', rows: [{ ...last, closeTimestamp: '2026-12-04T02:20:00Z' }], known: false },
      { name: 'same time', rows: [{ ...last, closeTimestamp: recordedHistoryTrade.closeTimestamp }], known: false },
      { name: 'unreadable time', rows: [{ ...last, closeTimestamp: 'not a time' }], known: false },
      { name: 'conflicting', rows: [last, conflict], known: false },
      { name: 'conflicting reversed', rows: [conflict, last], known: false },
      { name: 'exact remainder', rows: [last], known: true },
      { name: 'duplicate', rows: [last, { ...last }], known: true },
    ];
    for (const reply of replies) {
      clock.now = new Date('2026-12-04T02:21:00Z');
      const journal = cases.start();
      const { state, lookups } = splitSale(sold);
      await journal.submitClose({ close: async () => ({ orderId: RECORDED_CLOSE_ORDER_ID }) }, RECORDED_POSITION_ID, AAPL_BUY.instrument);
      clock.now = new Date('2026-12-04T02:22:00Z');
      await journal.reconcile(lookups);
      clock.now = new Date('2026-12-04T15:00:00Z');
      state.closed = true;
      state.history = reply.rows;
      await journal.reconcile(lookups);
      const reopened = cases.restart();
      // Next Monday both fills are outside the risk engine's recent-history window.
      for (const offset of [-1, 0, 1, 3 * 86_400_000]) {
        clock.now = new Date(unlock + offset);
        for (const buy of [AAPL_BUY, MSFT_BUY]) {
          const held = engine.buyBrakeHold(buy.symbol, buy.instrument, reopened.tradeHistory) !== null;
          assert.equal(held, buy === AAPL_BUY && (!reply.known || offset < 0), `${sold} sold, ${reply.name}, ${offset} ms, ${buy.symbol}`);
        }
      }
    }
  }
});
