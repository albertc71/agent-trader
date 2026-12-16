import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { parseCloseLookup, parseOpenLookup } from '../broker/adapters/etoro/broker.ts';
import { RECORDED_CLOSE_ORDER_ID, RECORDED_OPEN_ORDER, RECORDED_POSITION_ID, recordedCloseLookup, recordedHistoryTrade, recordedOpenLookup } from '../broker/adapters/etoro/recorded-lookups.ts';
import { openJournal } from '../orders/journal.ts';
import { HELD, journalCases, placeBuy, venue } from '../orders/test-journal.ts';
import { AAPL_BUY, MSFT_BUY, engineFor, inputs } from './test-inputs.ts';

// VISION.md, churn brakes: every Demo buy of the stock waits for the last part of a split
// close to be timed and for four hours to pass, even if the app's sale is already hours old.
const finalAt = '2026-12-04T14:31:05.112Z';
const unlock = Date.parse('2026-12-04T18:31:05.112Z');
const remainder = { ...recordedHistoryTrade, closeTimestamp: finalAt, units: 0.13, netProfit: -0.1, investment: 30.74, initialInvestment: 30.74 };

function splitSale(sold: number, conversionRate = recordedCloseLookup.positions[0].conversionRate) {
  const { state, lookups } = venue();
  const sale = structuredClone(recordedCloseLookup);
  sale.positions[0].units = sold;
  sale.positions[0].conversionRate = conversionRate;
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

// The operator reference promises to list the closed positions still waiting. Both the
// history and the app can supply a sale before the journal knows how many units were bought.
test('Demo split close: orders list and the buy refusal explain a missing opening quantity even with a sale on file', async t => {
  for (const source of ['venue', 'app']) {
    const { engine, dir, keep } = engineFor(t);
    const journal = keep(openJournal(join(dir, 'orders.sqlite')));
    const { state, lookups } = splitSale(0.12);
    const noRate = structuredClone(recordedOpenLookup);
    noRate.positionExecutions[0].openingData.avgConversionRate = 0;
    const incomplete = { ...lookups, lookupOpen: async () => parseOpenLookup(noRate, RECORDED_OPEN_ORDER) };
    const buy = await placeBuy(journal);
    noRate.positionExecutions[0].state = 'open';
    await journal.reconcile({ ...incomplete, portfolio: venue().lookups.portfolio });
    if (source === 'app') await journal.submitClose({ close: async () => ({ orderId: RECORDED_CLOSE_ORDER_ID }) }, RECORDED_POSITION_ID, AAPL_BUY.instrument);
    else state.history = [recordedHistoryTrade];
    noRate.positionExecutions[0].state = 'closed';
    state.closed = true;
    await journal.reconcile(incomplete);
    assert.deepEqual(journal.fills().map(fill => fill.units), [source === 'app' ? 0.12 : 0.25]);
    const listed = () => execFileSync(process.execPath, ['scripts/orders.ts', 'list', '--data', dir], { encoding: 'utf8' });
    const line = listed().split('\n').find(row => row.includes(`position ${RECORDED_POSITION_ID} `)) ?? '';
    assert.ok(line.includes(buy.id), `${source} sale: the missing opening quantity should appear in orders list`);
    assert.match(line, /units.*final close time/);
    assert.match(engine.buyBrakeHold('AAPL', AAPL_BUY.instrument, journal.tradeHistory) ?? '', /units.*final close time/);
    if (source === 'app') state.history = [remainder];
    await journal.reconcile(lookups);
    assert.doesNotMatch(listed(), new RegExp(`position ${RECORDED_POSITION_ID} `));
  }
});

// Demo's cutoff is the first recorded sale answer, not the order submission, a later
// lookup that found no units left, or a person's release of a part-filled order.
for (const path of ['closed', 'partial then closed', 'terminal-partial', 'released terminal-partial']) {
  test(`Demo split close: only a whole exit after the first unreadable sale answer can end the hold (${path}, bounded)`, async t => {
    const { engine, clock } = engineFor(t, { now: new Date('2026-12-04T02:06:00Z') });
    const cases = journalCases(t, { now: () => clock.now });
    await cases.seedBuy();
    const sold = { ...recordedHistoryTrade, units: 0.12, netProfit: -0.09, investment: 28.37, initialInvestment: 28.37 };
    const whole = (closeTimestamp: string) => ({ ...recordedHistoryTrade, closeTimestamp });
    const recorded = '2026-12-04T14:31:05.111Z';
    for (const reply of [
      { name: 'separate rows', rows: [sold, remainder], accepted: false },
      { name: 'whole at sale, then remainder', rows: [recordedHistoryTrade, remainder], accepted: false },
      { name: 'just before the filled answer', rows: [whole('2026-12-04T14:31:05.110Z')], accepted: false },
      { name: 'simultaneous with the answer', rows: [whole(recorded)], accepted: false },
      { name: 'one millisecond after the answer', rows: [whole(finalAt)], accepted: true },
    ]) {
      const journal = cases.start();
      const { state, lookups } = splitSale(0.12, 0);
      if (path.endsWith('terminal-partial')) lookups.lookupClose = async id => parseCloseLookup({ orderID: RECORDED_CLOSE_ORDER_ID, statusID: 9, positions: [] }, id);
      clock.now = new Date('2026-12-04T02:21:00Z');
      const sale = await journal.submitClose({ close: async () => ({ orderId: RECORDED_CLOSE_ORDER_ID }) }, RECORDED_POSITION_ID, AAPL_BUY.instrument);
      state.closed = path === 'closed';
      clock.now = new Date(recorded);
      await journal.reconcile(lookups);
      const reopened = cases.restart();
      clock.now = new Date('2026-12-04T15:00:00Z');
      if (path === 'released terminal-partial') reopened.operatorResolve(sale.id, 'ops', 'eToro shows the other 0.13 units closed');
      state.closed = true;
      state.history = reply.rows;
      clock.now = new Date(unlock - 1);
      await reopened.reconcile(lookups);
      const held = () => engine.buyBrakeHold('AAPL', AAPL_BUY.instrument, reopened.tradeHistory) !== null;
      assert.ok(held(), reply.name);
      clock.now = new Date(unlock);
      assert.equal(held(), !reply.accepted, reply.name);
      // A refused row must not take the venue slot and prevent a later match.
      state.history = [whole(finalAt)];
      await reopened.reconcile(lookups);
      assert.equal(held(), false, reply.name);
    }
  });
}

// The same cutoff applies on reopening a journal that already saved a whole row at the
// sale time. The own-book reader still accepts that row, as earlier Demo builds did.
test('Demo split close: an old whole row saved before the unreadable-sale check cannot release a buy', async t => {
  const { engine, clock, dir, keep } = engineFor(t, { now: new Date('2026-12-04T02:06:00Z') });
  const path = join(dir, 'orders.sqlite');
  const earlier = openJournal(path, () => clock.now, { recoverOwnBook: true });
  try {
    const { state, lookups } = splitSale(0.12, 0);
    await placeBuy(earlier);
    await earlier.reconcile(venue().lookups);
    clock.now = new Date('2026-12-04T02:21:00Z');
    await earlier.submitClose({ close: async () => ({ orderId: RECORDED_CLOSE_ORDER_ID }) }, RECORDED_POSITION_ID, AAPL_BUY.instrument);
    state.closed = true;
    state.history = [recordedHistoryTrade];
    clock.now = new Date('2026-12-04T15:00:00Z');
    await earlier.reconcile(lookups);
    assert.deepEqual(earlier.tradeHistory('2026-12-04T00:00:00Z').closedUntimed, []);
  } finally { earlier.close(); }
  const demo = keep(openJournal(path, () => clock.now));
  assert.deepEqual(demo.fills().map(fill => fill.units), [0.25, 0.25]);
  assert.ok(engine.buyBrakeHold('AAPL', AAPL_BUY.instrument, demo.tradeHistory));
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
