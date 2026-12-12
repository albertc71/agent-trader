import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openJournal } from './journal.ts';
import { RECORDED_CLOSE_ORDER_ID, RECORDED_POSITION_ID } from '../broker/adapters/etoro/recorded-lookups.ts';
import { BrokerStatusError, BrokerUnconfirmedError } from '../broker/errors.ts';
import { tempDir, historyRow, placeBuy, closesOf, venue } from './test-journal.ts';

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
