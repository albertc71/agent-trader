// Formal checks of the rules the live IBKR engine must never break, each against the real engine over a
// stand-in Gateway. The rules come from VISION.md and docs/ibkr-live-engine.md.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRealGuard } from '../../../real/guard.ts';
import type { Intent, IntentState } from '../../../orders/journal.ts';
import { IBKR_GUARD_VENUE } from './live-loop.ts';
import { ATT, FORD, FORD_KEY, live, ownLot, permitBuy, setup } from './live-test-engine.ts';
import { notionalCents } from './paper-broker.ts';
import { ibkrKey } from './venue.ts';

// A small seeded generator (mulberry32), so every run draws the same cases.
function seeded(seed: number) {
  let state = seed >>> 0;
  return (below: number) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

const BUY = { symbol: 'F', instrument: FORD_KEY, units: 1, limitRate: 12, stopLossRate: 11.76, takeProfitRate: 12.48 };

// VISION.md: no order is sent until the engine is started armed. Arming is fixed for a process and an unarmed
// engine's Gateway refuses to dispatch, so no interleaving of actors can arm it: what remains is what each
// action does, in any order, which this runs on the real engine instead of a written spec. Every sequence
// starts from its own armed folder holding one protected lot, restarted unarmed.
test('rule: an unarmed live engine never sends, changes or cancels an order, in any order of up to three actions', async t => {
  const names = ['buy', 'close', 'cancel', 'edit', 'loop', 'flatten', 'restart'] as const;
  const sequences = names.flatMap(a => [[a], ...names.flatMap(b => [[a, b], ...names.map(c => [a, b, c])])]);
  assert.equal(sequences.length, 7 + 49 + 343);
  for (const sequence of sequences) {
    const undo: (() => unknown)[] = [];
    const stand = await setup({ after: fn => undo.unshift(fn) });
    const first = await stand.start();
    const lot = await ownLot(stand, first);
    await first.close();
    let engine = await stand.start({ armRealOrders: false });
    assert.deepEqual([engine.ordersArmed, (await engine.broker.portfolio()).positions[0].units], [false, 4]);
    const sent = stand.standIn.placed.length;
    let step = 0;
    const refused = (write: () => Promise<unknown>) => assert.rejects(write, /not armed/, sequence.join(', '));
    const actions: Record<(typeof names)[number], () => Promise<unknown>> = {
      buy: () => refused(() => engine.broker.open({ ...BUY, units: 4, symbol: 'T', instrument: ibkrKey(ATT.conId) }, `open-${step}`)),
      close: () => refused(() => engine.broker.close(lot.positionId, FORD_KEY, `close-${step}`)),
      cancel: () => refused(() => engine.broker.cancel(lot.target.orderId, `cancel-${step}`)),
      edit: () => refused(() => engine.broker.editStops(lot.positionId, { stopLossRate: 11.8 }, `edit-${step}`)),
      loop: async () => { await permitBuy(stand, engine, 'T'); await engine.service.tick(); },
      flatten: async () => { engine.service.setFlatten(true, 'check'); await engine.service.tick(); },
      restart: async () => { await engine.close(); engine = await stand.start({ armRealOrders: false }); },
    };
    for (const name of sequence) {
      step++;
      stand.clock.nowMs += 1_000;
      await actions[name]();
      assert.equal(stand.standIn.placed.length, sent, `${sequence.join(', ')} sent an order`);
      assert.deepEqual(stand.standIn.cancelled, [], `${sequence.join(', ')} cancelled an order`);
    }
    for (const fn of undo) await fn();
  }
});

// The goal: an ISA mode keeps the account cash only with no margin; the engine never borrows in either mode.
test('rule: a live buy is sent only when its value and every charge are within the cash held (seeded cases)', async t => {
  const draw = seeded(261);
  let sent = 0, refused = 0;
  for (let index = 0; index < 120; index++) {
    const isa = draw(2) === 1;
    const units = 1 + draw(4);
    const limitCents = 500 + draw(700);
    const valueCents = units * limitCents;
    // Spread and commission stay under 0.4% and 0.5% of the buy, inside the cost limits, so cash alone decides.
    const spreadCents = draw(Math.floor(limitCents * 4 / 1000) + 1);
    const commissionCents = draw(Math.floor(valueCents * 5 / 1000) + 1);
    // Worked in whole cents from the rule: price, spread and commission, and in a sterling account 0.03% for conversion.
    const costCents = valueCents + units * spreadCents + commissionCents + (isa ? Math.ceil(valueCents * 3 / 10_000) : 0);
    // Cash on both sides of the cost, often within a cent or two of it.
    const cashCents = Math.max(0, costCents + (draw(2) === 0 ? draw(5) - 2 : draw(400) - 200));
    let cash = (cashCents / 100).toFixed(2), settled = cash;
    if (isa) {
      // Pounds that are worth that many cents at a bid of 1.25, on the smaller of total and settled cash.
      const pence = Math.ceil(cashCents * 4 / 5);
      const other = pence + draw(10_000);
      [cash, settled] = draw(2) === 0 ? [(pence / 100).toFixed(2), (other / 100).toFixed(2)] : [(other / 100).toFixed(2), (pence / 100).toFixed(2)];
    }
    const heldCents = isa ? Math.floor(Math.ceil(cashCents * 4 / 5) * 5 / 4) : cashCents;
    const stand = await setup(t, { isa, cash, settled, commission: commissionCents / 100,
      quotes: { [FORD.conId]: live(FORD.conId, (limitCents - spreadCents) / 100, limitCents / 100), 12087792: live(12087792, 1.25, 1.26) } });
    const engine = await stand.start();
    const price = limitCents / 100;
    const order = { symbol: 'F', instrument: FORD_KEY, units, limitRate: price, stopLossRate: Math.floor(limitCents * 0.98) / 100, takeProfitRate: Math.ceil(limitCents * 1.04) / 100 };
    const outcome = await engine.broker.open(order, `case-${index}`).then(() => 'sent', (error: Error) => error.message);
    const note = `case ${index}: ${JSON.stringify({ isa, units, limitCents, spreadCents, commissionCents, costCents, heldCents, outcome })}`;
    if (costCents <= heldCents) { assert.equal(outcome, 'sent', note); sent++; } else { assert.match(outcome, /does not borrow/, note); refused++; }
    assert.equal(stand.standIn.placed.length, costCents <= heldCents ? 1 : 0, note);
    await engine.close();
  }
  assert.ok(sent > 20 && refused > 20, `${sent} sent, ${refused} refused`);
});

// A regression the seeded cases found: £24.04 at a bid of 1.25 is exactly US$30.05, which floating point puts a
// hair under, and reading it a cent short refused a buy of exactly that cost.
test('rule example: £24.04 reads as US$30.05 and buys what costs exactly that', async t => {
  // Four at US$7.46 with US$0.01 spread each, US$0.16 commission and 0.03% conversion: US$30.048952.
  const stand = await setup(t, { isa: true, cash: '24.04', commission: 0.16, quotes: { [FORD.conId]: live(FORD.conId, 7.45, 7.46) } });
  const engine = await stand.start();
  assert.equal((await engine.broker.portfolio()).cashCents, 3005);
  await engine.broker.open({ ...BUY, units: 4, limitRate: 7.46, stopLossRate: 7.31, takeProfitRate: 7.76 }, 'exact');
  assert.equal(stand.standIn.placed.length, 1);
});

// The goal: the engine closes only its own positions; a sale larger than what IBKR holds would borrow shares.
test('rule: a sale never takes more shares than IBKR says are held, for every lot of 1 to 3 shares and holding of 0 to 5', async t => {
  for (let own = 1; own <= 3; own++) {
    for (let held = 0; held <= 5; held++) {
      const stand = await setup(t, { commission: 0.02 });
      const engine = await stand.start();
      const lot = await ownLot(stand, engine, own);
      stand.positions[0].pos = held;
      const outcome = await engine.broker.close(lot.positionId, FORD_KEY, 'close').then(() => 'sent', () => 'refused');
      // With the shares there, the stop and target are cancelled and then the lot is sold; short of them, neither.
      assert.equal(stand.standIn.cancelled.length > 0, held >= own, `own ${own}, held ${held}: ${outcome}`);
      const sales = stand.standIn.placed.slice(1).flatMap(item => item.orders);
      assert.deepEqual(sales.map(order => [order.action, order.totalQuantity]), held >= own ? [['SELL', own]] : [], `own ${own}, held ${held}: ${outcome}`);
      await engine.close();
    }
  }
});

// The goal: the first 10 orders are approved by a person. An order IBKR never answered must not stand in for one.
test('rule: only an order IBKR answered counts toward the first ten, for every journal state with and without an order number', () => {
  const unanswered: IntentState[] = ['saved', 'refused', 'accepted', 'unknown', 'operator-resolved'];
  const answered: IntentState[] = ['pending', 'partial', 'filled', 'partial-terminal', 'filled-closed', 'rejected', 'cancelled', 'closed', 'terminal-partial', 'done'];
  for (const [states, counts] of [[unanswered, false], [answered, true]] as const) {
    for (const state of states) {
      for (const orderId of [null, 100]) {
        const intents = Array.from({ length: 12 }, () => ({ state, orderId, detail: null }) as unknown as Intent);
        const guard = createRealGuard({ limits: { approvalsRequired: 10 } as never, buyTaxBps: { uk: 0, us: 0 }, store: {} as never,
          journal: { ordersSince: () => intents } as never, broker: {}, now: () => new Date(0), ordersArmed: true, venue: IBKR_GUARD_VENUE });
        assert.equal(guard.approvalsNeeded(), !counts, `${state} with order ${orderId}`);
      }
    }
  }
});

test('rule: a limit order is worth its whole cents, for every cent price and share count up to US$50', () => {
  for (let price = 1; price <= 5000; price++) {
    for (let units = 1; units * price <= 5000; units++) assert.equal(notionalCents(units, price / 100), units * price, `${units} x ${price}`);
  }
});
