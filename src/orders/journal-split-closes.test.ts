import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openJournal } from './journal.ts';
import type { Lookups } from './journal.ts';
import { parseCloseLookup, parseOpenLookup, parseTradeHistory } from '../broker/adapters/etoro/broker.ts';
import { RECORDED_CLOSE_ORDER_ID, RECORDED_OPEN_ORDER, RECORDED_POSITION_ID, recordedCloseLookup, recordedOpenLookup } from '../broker/adapters/etoro/recorded-lookups.ts';
import { tempDir, HELD, historyRow, placeBuy, closesOf } from './test-journal.ts';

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
