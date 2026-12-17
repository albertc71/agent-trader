// Rule 3: a Real engine values, limits and closes only positions its own journaled orders opened,
// whatever else the account holds. VISION.md also refuses exits from an unreviewed model verdict.
import test from 'node:test';
import assert from 'node:assert/strict';
import { etoroKey } from '../broker/adapters/etoro/venue.ts';
import { HOLD_BEFORE_OWN_CLOSE_MS, ORDER_GAP_MS } from '../risk/brakes.ts';
import { random } from '../risk/test-inputs.ts';
import { LONDON_OPEN, PENCE_RATE, VOD, journalOwned, openRealService, type StubState } from './test-service.ts';
import { SEED, pick, between, scratch } from './test-formal.ts';

const EXITS = ['flatten', 'drawdown', 'news'] as const;
const pairKey = (item: { positionId: number; instrument: string | null }) => `${item.positionId}@${item.instrument}`;

test(`Formal verification (property, seed ${SEED + 2}, 90 accounts of up to 8 holdings, 30 each exercising Flatten, drawdown and unreviewed news exits, each sent close approved on the dashboard): a Real engine values and closes only positions it opened`, { timeout: 300_000 }, async t => {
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
      if (exit === 'news') assert.equal(service.getState().real!.approvals.length, 0, `run ${run}: no pending model-driven close`);
      // With no own position listed there is nothing to fall.
      if (exit === 'drawdown') assert.equal(service.getState().account.drawdownHalted, listedOwn.length > 0, `run ${run}: the fall halted the book`);
    } finally {
      await service.stop();
    }
    // Every close request named an own position with its own instrument.
    const ownPairs = new Set(owned.map(pairKey));
    for (const close of state.closes!) assert.ok(ownPairs.has(pairKey(close)), `run ${run} (${exit}): closed ${pairKey(close)}; own ${[...ownPairs]}, listed ${JSON.stringify(state.positions)}`);
    // Flatten and drawdown close the own book; queued, unreviewed model verdicts close nothing.
    assert.deepEqual([...new Set(state.closes!.map(pairKey))].sort(), exit === 'news' ? [] : listedOwn, `run ${run} (${exit}): closes`);
    counts.ownClosed[exit] += state.closes!.length;
  }
  assert.ok(counts.ownClosed.flatten > 25 && counts.ownClosed.drawdown > 25 && counts.ownClosed.news === 0 && counts.foreignListed > 120 && counts.ownNumberOtherStock > 25,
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
