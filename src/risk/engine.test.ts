// Intent: the approved risk engine spec - eight gates in order that may only block or shrink a
// proposed buy, removed size staying cash, every clamp journaled with limit, stock, before and
// after; loss rules; the US$3 daily AI spend cap that stops planning calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openJournal } from '../orders/journal.ts';
import { createEtoroBroker } from '../broker/etoro.ts';
import type { OpenOrder } from '../broker/etoro.ts';
import { createTransport } from '../broker/transport.ts';
import { scriptedRequest } from '../broker/test-request.ts';
import { createSpendCap } from './spend.ts';
import { AAPL_BUY, NOW, VOD_BUY, VOD_NOW, account, engineFor, inputs, ukPlan, vodStock } from './test-inputs.ts';
import type { CheckInputs, Proposal } from './engine.ts';

const blockedAt = (verdict: { approved: boolean; gate?: number; reason?: string }) => verdict.approved ? 'approved' : `${verdict.gate}: ${verdict.reason}`;

test('Spec buy: a buy inside every limit passes unchanged with leverage 1, a 2% stop and a 4% target', t => {
  const { engine, store } = engineFor(t);
  const verdict = engine.check(AAPL_BUY, inputs());
  assert.equal(verdict.approved, true);
  if (!verdict.approved) return;
  // US$4,000 at 238.5 buys 16.771488 units (16.771488 x 238.5 = 3,999.999888); 238.5 x 0.98 = 233.73; 238.5 x 1.04 = 248.04.
  assert.deepEqual(verdict.order, { symbol: 'AAPL', instrumentId: 1001, units: 16.771488, limitRate: 238.5, stopLossRate: 233.73, takeProfitRate: 248.04 });
  assert.equal(verdict.costCents, 400_000);
  assert.deepEqual(verdict.clamps, []);
  assert.deepEqual(store.events().map(event => [event.kind, event.symbol, event.beforeCents, event.afterCents]), [['approve', 'AAPL', 400_000, 400_000]]);
});

const BLOCKS: [string, (input: CheckInputs, proposal: Proposal) => void, string][] = [
  ['exchange closed', input => { input.stock.exchangeOpen = false; }, '2: Exchange closed'],
  ['not currently tradable on eToro', input => { input.stock.currentlyTradable = false; }, '2: eToro says the stock is not currently tradable'],
  ['quote 60 s old', input => { input.stock.quote!.at = '2026-12-04T14:59:00Z'; }, '3: Quote is 60 s old'],
  ['no quote', input => { input.stock.quote = null; }, '3: No quote'],
  ['plan from yesterday', input => { input.plan!.date = '2026-12-03'; }, '3: Plan is for 2026-12-03 us, not the current 2026-12-04 us session'],
  ['plan for the UK session', input => { input.plan!.market = 'uk'; }, '3: Plan is for 2026-12-04 uk, not the current 2026-12-04 us session'],
  ['rated Hold', input => { input.plan!.ratings.AAPL = 'Hold'; }, '4: Plan rates AAPL Hold'],
  ['a sell, which would open a short', (_input, proposal) => { proposal.side = 'sell'; }, '4: Only buys are allowed; a sell would open a short'],
  ['chart condition false: news alone never buys', input => { input.stock.chartCondition = false; input.stock.entryMatch = 0.99; }, '5: Chart condition is false'],
  ['entry_match 0.79', input => { input.stock.entryMatch = 0.79; }, '5: Jev entry_match 0.79 is under 0.8'],
  ['a promotional item 10 minutes old', input => { input.stock.news = [{ at: '2026-12-04T14:50:00Z', contradicts: 0.1, promotional: 0.92 }]; }, '5: A news item from 2026-12-04T14:50:00Z is promotional (0.92)'],
  ['a contradicting item 30 minutes old', input => { input.stock.news = [{ at: '2026-12-04T14:30:00Z', contradicts: 0.7, promotional: 0 }]; }, '5: A news item from 2026-12-04T14:30:00Z contradicts the stock (0.7)'],
  ['an open position in the stock', input => { input.account.positions = [{ positionId: 3384520391, instrumentId: 1001, symbol: 'AAPL', valueCents: 70_000 }]; }, '6: AAPL already has a position or an unsettled order'],
  ['an unsettled order in the stock', input => { input.pending = [{ instrumentId: 1001, notionalCents: 7_013, orderId: null }]; }, '6: AAPL already has a position or an unsettled order'],
  ['8 positions open', input => { input.account.positions = Array.from({ length: 8 }, (_, i) => ({ positionId: 100 + i, instrumentId: 2000 + i, symbol: `S${i}`, valueCents: 100_000 })); }, '6: 8 positions open, the most is 8'],
  ['gross at 50%', input => { input.account.positions = [{ positionId: 1, instrumentId: 1004, symbol: 'MSFT', valueCents: 5_000_000 }]; }, '6: Gross exposure is at 50% of equity'],
  ['limit 10.01% over the ask', (_input, proposal) => { proposal.limitRate = 262.4069; }, '8: Limit 262.4069 is outside 10% of the ask 238.53'],
  ['limit 10.01% under the ask', (_input, proposal) => { proposal.limitRate = 214.6531; }, '8: Limit 214.6531 is outside 10% of the ask 238.53'],
  // US$10.00 at 238.5 buys 0.03565 units (rounded down), which cost US$9.999828: under the minimum.
  ['units that cost just under eToro\'s minimum', (_input, proposal) => { proposal.notionalCents = 1000; }, '8: Size US$9.99 is under eToro\'s minimum US$10.00'],
  ['whole units only and the size buys less than one', (input, proposal) => { input.stock.eligibility!.fractionalUnits = false; proposal.notionalCents = 28_000; }, '8: Size buys no units'],
];

for (const [name, change, expected] of BLOCKS) {
  test(`Spec block: ${name}`, t => {
    const { engine, store } = engineFor(t);
    const input = inputs();
    const proposal = { ...AAPL_BUY };
    change(input, proposal);
    const verdict = engine.check(proposal, input);
    assert.equal(blockedAt(verdict), expected);
    const [event] = store.events(1);
    assert.equal(event.kind, 'block');
    assert.equal(event.afterCents, 0);
  });
}

test('Spec news: a promotional item 31 minutes old no longer blocks', t => {
  const { engine } = engineFor(t);
  const input = inputs();
  input.stock.news = [{ at: '2026-12-04T14:29:00Z', contradicts: 0.95, promotional: 0.95 }];
  assert.equal(engine.check(AAPL_BUY, input).approved, true);
});

test('Spec clamps: a 10% buy is cut to 5% of equity, and with 48% invested to the 2% left; each clamp is journaled', t => {
  const { engine, store } = engineFor(t);
  const big = engine.check({ ...AAPL_BUY, notionalCents: 1_000_000 }, inputs());
  assert.deepEqual(big.clamps, [{ gate: 6, gateName: 'size caps', limit: '5% of equity per stock', beforeCents: 1_000_000, afterCents: 500_000 }]);
  const input = inputs();
  input.account.positions = [{ positionId: 1, instrumentId: 1004, symbol: 'MSFT', valueCents: 4_800_000 }];
  const tight = engine.check({ ...AAPL_BUY, notionalCents: 500_000 }, input);
  assert.equal(tight.approved, true);
  assert.deepEqual(tight.clamps.map(clamp => [clamp.limit, clamp.beforeCents, clamp.afterCents]), [['50% of equity gross', 500_000, 200_000]]);
  const clampRows = store.events().filter(event => event.kind === 'clamp').reverse();
  assert.deepEqual(clampRows.map(event => [event.gate, event.limit, event.symbol, event.beforeCents, event.afterCents]),
    [[6, '5% of equity per stock', 'AAPL', 1_000_000, 500_000], [6, '50% of equity gross', 'AAPL', 500_000, 200_000]]);
});

test('Spec clamps: a buy cut to the per-stock cap is still blocked when gross exposure is past 50%', t => {
  const { engine } = engineFor(t);
  const input = inputs();
  input.account.positions = [{ positionId: 1, instrumentId: 1004, symbol: 'MSFT', valueCents: 5_500_000 }];
  assert.equal(blockedAt(engine.check({ ...AAPL_BUY, notionalCents: 1_000_000 }, input)), '6: Gross exposure is at 50% of equity');
});

test('Spec clamps: per-stock and gross caps both journal their clamp when both bind', t => {
  const { engine } = engineFor(t);
  const input = inputs();
  input.account.positions = [{ positionId: 1, instrumentId: 1004, symbol: 'MSFT', valueCents: 4_700_000 }];
  const verdict = engine.check({ ...AAPL_BUY, notionalCents: 1_000_000 }, input);
  assert.deepEqual(verdict.clamps.map(clamp => [clamp.limit, clamp.beforeCents, clamp.afterCents]),
    [['5% of equity per stock', 1_000_000, 500_000], ['50% of equity gross', 500_000, 300_000]]);
});

test('Spec cash: with leverage 1 a buy larger than the cash left is cut to the cash', t => {
  const { engine } = engineFor(t);
  const input = inputs();
  input.account.cashCents = 150_000;
  const verdict = engine.check(AAPL_BUY, input);
  assert.deepEqual(verdict.clamps.map(clamp => [clamp.gate, clamp.limit, clamp.afterCents]), [[8, 'leverage 1: cash left after unsettled orders', 150_000]]);
});

test('Spec cash: cash promised to unsettled orders is not available to a new buy', t => {
  const { engine } = engineFor(t);
  const input = inputs();
  input.account.cashCents = 500_000;
  input.pending = [{ instrumentId: 1004, notionalCents: 350_000, orderId: null }];
  const verdict = engine.check(AAPL_BUY, input);
  assert.deepEqual(verdict.clamps.map(clamp => [clamp.gate, clamp.beforeCents, clamp.afterCents]), [[8, 400_000, 150_000]]);
  input.pending = [{ instrumentId: 1004, notionalCents: 500_000, orderId: null }];
  assert.equal(blockedAt(engine.check(AAPL_BUY, input)), '8: No cash left after unsettled orders');
});

test('Spec pence: a London buy is sized in dollars through the pence rate, with its limit, stop and target in pence', t => {
  const { engine } = engineFor(t, { now: VOD_NOW });
  const verdict = engine.check(VOD_BUY, { ...inputs(), stock: vodStock(), plan: ukPlan() });
  assert.equal(verdict.approved, true);
  if (!verdict.approved) return;
  // One share at 72.4p costs 72.4 x 0.012715 = US$0.920566; US$3,000 buys 3,258.864655 units.
  // 72.4 x 0.98 = 70.952; 72.4 x 1.04 = 75.296.
  assert.deepEqual(verdict.order, { symbol: 'VOD.L', instrumentId: 3001, units: 3258.864655, limitRate: 72.4, stopLossRate: 70.952, takeProfitRate: 75.296 });
  // 3258.864655 x 0.920566 = 2,999.99999... dollars, rounded up to whole cents.
  assert.equal(verdict.costCents, 300_000);
});

test('Spec pence: a London stock with no pence rate, or a rate that looks like dollars, is blocked', t => {
  const { engine } = engineFor(t, { now: VOD_NOW });
  const input = { ...inputs(), stock: vodStock(), plan: ukPlan() };
  input.stock.usdPerQuoteUnit = null;
  assert.equal(blockedAt(engine.check(VOD_BUY, input)), '8: No readable dollar rate for the quote\'s price unit');
  input.stock.usdPerQuoteUnit = 1.2715;
  assert.equal(blockedAt(engine.check(VOD_BUY, input)), '8: A London stock is quoted in pence and needs a pence-to-dollar rate under 0.1');
});

// Inputs the gates cannot read must block, never pass.
const UNREADABLE: [string, (input: CheckInputs) => void, string][] = [
  ['news that is not a list', input => { (input.stock as { news: unknown }).news = null; }, '5: News for the stock cannot be read'],
  ['a recent news item with no scores', input => { input.stock.news = [{ at: '2026-12-04T14:55:00Z' } as never]; }, '5: A news item on the stock has no readable scores'],
  ['a position with no stock', input => { input.account.positions = [{ positionId: 1, instrumentId: null, symbol: 'AAPL', valueCents: 70_000 }]; }, '6: A position or unsettled order has no readable stock or value'],
  ['an unsettled order with no value', input => { input.pending = [{ instrumentId: 1004, notionalCents: Number.NaN, orderId: null }]; }, '6: A position or unsettled order has no readable stock or value'],
  ['an unsettled order with a malformed order number', input => { input.pending = [{ instrumentId: 1004, notionalCents: 350_000, orderId: 0 }]; }, '6: A position or unsettled order has no readable stock or value'],
  ['held order numbers that cannot be read', input => { (input.account as { heldOrderIds: unknown }).heldOrderIds = null; }, '8: Cash or the orders it already holds for cannot be read'],
  ['no unit maximum', input => { input.stock.eligibility!.maxUnits = null; }, '8: No readable eToro unit maximum for the stock'],
  ['no minimum position', input => { input.stock.eligibility!.minimumCents = null; }, '8: No readable eToro eligibility for the stock'],
];

for (const [name, change, expected] of UNREADABLE) {
  test(`Spec unreadable input blocks: ${name}`, t => {
    const { engine } = engineFor(t);
    const input = inputs();
    change(input);
    assert.equal(blockedAt(engine.check(AAPL_BUY, input)), expected);
  });
}

test('Spec size caps: two positions in one stock count as two toward the 8', t => {
  const { engine } = engineFor(t);
  const input = inputs();
  input.account.positions = Array.from({ length: 8 }, (_, i) => ({ positionId: 100 + i, instrumentId: 2000 + Math.min(i, 6), symbol: `S${Math.min(i, 6)}`, valueCents: 100_000 }));
  assert.equal(blockedAt(engine.check(AAPL_BUY, input)), '6: 8 positions open, the most is 8');
});

test('Spec unsettled orders: placeBuy costs each unsettled order at the dollars it was approved for', async t => {
  const { engine, dir, keep } = engineFor(t, { now: VOD_NOW });
  const journal = keep(openJournal(join(dir, 'journal.sqlite')));
  const broker = { open: async () => { throw new Error('connection reset'); } };
  const uk = { account: account(), stock: vodStock(), plan: ukPlan() };
  // The answer is lost, so the VOD.L order stays unsettled at US$3,000.
  assert.equal((await engine.placeBuy(journal, broker, VOD_BUY, uk)).intent?.state, 'unknown');
  uk.account.cashCents = 450_000;
  const barc = { ...vodStock(), symbol: 'BARC.L', instrumentId: 3002, quote: { ...vodStock().quote!, instrumentId: 3002 }, eligibility: { ...vodStock().eligibility!, instrumentId: 3002 } };
  const next = await engine.placeBuy(journal, { open: async () => ({ orderId: 13902598 }) }, { ...VOD_BUY, symbol: 'BARC.L', instrumentId: 3002, notionalCents: 300_000 }, { ...uk, stock: barc, plan: { ...ukPlan(), ratings: { 'BARC.L': 'Buy' } } });
  assert.deepEqual(next.verdict.clamps.map(clamp => [clamp.gate, clamp.beforeCents, clamp.afterCents]), [[8, 300_000, 150_000]]);
});

test('Spec unsettled orders: an unsettled order the engine never approved blocks every buy', async t => {
  const { engine, dir, keep } = engineFor(t);
  const journal = keep(openJournal(join(dir, 'journal.sqlite')));
  const lost = await journal.submitOpen({ open: async () => { throw new Error('connection reset'); } },
    { symbol: 'MSFT', instrumentId: 1004, units: 1, limitRate: 480, stopLossRate: 470.4, takeProfitRate: 499.2 });
  assert.equal(lost.state, 'unknown');
  const placed = await engine.placeBuy(journal, { open: async () => ({ orderId: 1 }) }, AAPL_BUY, inputs());
  assert.equal(blockedAt(placed.verdict), '6: Unsettled orders cannot be read from the journal');
});

test('Spec daily count: the 21st order in a day is blocked, and the next day orders resume', t => {
  const { engine, clock } = engineFor(t);
  for (let i = 0; i < 20; i++) assert.equal(engine.check({ ...AAPL_BUY, notionalCents: 10_000 }, inputs()).approved, true);
  assert.equal(blockedAt(engine.check({ ...AAPL_BUY, notionalCents: 10_000 }, inputs())), '8: 20 orders approved today, the most is 20');
  clock.now = new Date('2026-12-07T15:00:00Z');
  const monday = inputs();
  monday.plan!.date = '2026-12-07';
  monday.stock.quote!.at = '2026-12-07T14:59:50Z';
  assert.equal(engine.check({ ...AAPL_BUY, notionalCents: 10_000 }, monday).approved, true);
});

// The captain's ruling on the daily limit: buys and closes both count toward the 20 orders a day,
// and only the closes the 10% drawdown halt forces are exempt.
const OPEN_MARKET = (instrumentId: number) => ({ instrumentId, exchangeOpen: true, currentlyTradable: true });
const heldPosition = (i: number) => ({ positionId: 3384520391 + i, instrumentId: 2001 + i, symbol: `S${i}`, valueCents: 70_000 });

test('Spec daily count: closes count with buys, so after 19 buys and a close neither another buy nor another close is sent', async t => {
  const { engine, dir, keep } = engineFor(t);
  const journal = keep(openJournal(join(dir, 'journal.sqlite')));
  const sent: string[] = [];
  const broker = { open: async () => { sent.push('open'); return { orderId: 13902598 + sent.length }; }, close: async () => { sent.push('close'); return { orderId: 13904638 + sent.length }; } };
  for (let i = 0; i < 19; i++) assert.equal(engine.check({ ...AAPL_BUY, notionalCents: 10_000 }, inputs()).approved, true);
  assert.equal((await engine.placeClose(journal, broker, heldPosition(0), OPEN_MARKET(2001))).approved, true);
  const buy = await engine.placeBuy(journal, broker, AAPL_BUY, inputs());
  assert.equal(blockedAt(buy.verdict), '8: 20 orders approved today, the most is 20');
  assert.deepEqual(await engine.placeClose(journal, broker, heldPosition(1), OPEN_MARKET(2002)),
    { approved: false, gate: 8, reason: '20 orders approved today, the most is 20', intent: null });
  assert.deepEqual(sent, ['close']);
});

test('Spec daily count: after a 10% drawdown halt every close is sent past the limit and none counts toward it', async t => {
  const { engine, store, dir, keep } = engineFor(t);
  const journal = keep(openJournal(join(dir, 'journal.sqlite')));
  const sent: number[] = [];
  const broker = { close: async (positionId: number) => { sent.push(positionId); return { orderId: 13904638 + sent.length }; } };
  for (let i = 0; i < 20; i++) assert.equal(engine.check({ ...AAPL_BUY, notionalCents: 10_000 }, inputs()).approved, true);
  engine.markEquity({ ...account(), equityCents: 9_000_000 });
  for (let i = 0; i < 3; i++) assert.equal((await engine.placeClose(journal, broker, heldPosition(i), OPEN_MARKET(2001 + i))).approved, true);
  assert.deepEqual(sent, [3384520391, 3384520392, 3384520393]);
  assert.equal(store.ordersApprovedOn('2026-12-04'), 20);
  assert.deepEqual(store.events(3).map(event => [event.kind, event.gate, event.limit]), Array(3).fill(['approve', 7, 'forced close']));
  // After a restart the halt is over, and closes count again.
  engine.restart(9_000_000);
  assert.equal((await engine.placeClose(journal, broker, heldPosition(3), OPEN_MARKET(2004))).approved, false);
});

test('Spec loss rules: a 2% day loss pauses buys until the next London day', t => {
  const { engine, clock } = engineFor(t);
  clock.now = new Date('2026-12-04T08:00:00Z');
  engine.markEquity(account());
  clock.now = NOW;
  const input = inputs();
  input.account.equityCents = 9_800_000;
  assert.equal(blockedAt(engine.check(AAPL_BUY, input)), '7: Buys paused after a 2% day loss until the next day');
  input.account.equityCents = 9_900_000;
  assert.equal(blockedAt(engine.check(AAPL_BUY, input)), '7: Buys paused after a 2% day loss until the next day');
  clock.now = new Date('2026-12-05T00:00:30Z');
  input.plan!.date = '2026-12-05';
  input.stock.quote!.at = '2026-12-05T00:00:10Z';
  assert.equal(engine.check(AAPL_BUY, input).approved, true);
});

// Inputs for a check at 15:00 London time on another day, with that day's plan and a fresh quote.
function onDay(clock: { now: Date }, day: string, equityCents: number) {
  clock.now = new Date(`${day}T15:00:00Z`);
  const input = inputs();
  input.plan!.date = day;
  input.stock.quote!.at = `${day}T14:59:50Z`;
  input.account.equityCents = equityCents;
  input.account.positions = [{ positionId: 3384520391, instrumentId: 1004, symbol: 'MSFT', valueCents: 70_000 }];
  return input;
}

test('Spec loss rules: 5% under the peak halves sizes; 10% closes all and halts until restarted', t => {
  const { engine, clock } = engineFor(t);
  engine.markEquity(onDay(clock, '2026-12-03', 10_000_000).account);
  // Each later day opens at its own equity, so only the drawdown from the peak applies.
  const halved = engine.check(AAPL_BUY, onDay(clock, '2026-12-04', 9_500_000));
  assert.deepEqual(halved.clamps.map(clamp => [clamp.gate, clamp.limit, clamp.beforeCents, clamp.afterCents]), [[7, '5% drawdown halves sizes', 400_000, 200_000]]);
  const marked = engine.markEquity(onDay(clock, '2026-12-07', 9_000_000).account);
  assert.equal(marked.halted, true);
  assert.deepEqual(marked.closeAll.map(position => position.positionId), [3384520391]);
  assert.equal(blockedAt(engine.check(AAPL_BUY, onDay(clock, '2026-12-08', 9_600_000))), '7: Halted after a 10% drawdown until restarted');
  engine.restart(9_600_000);
  assert.equal(engine.check(AAPL_BUY, onDay(clock, '2026-12-08', 9_600_000)).approved, true);
});

test('Spec kill switch: the halt file and the switch each block buys and closes, and releasing both lets them through', async t => {
  const { engine, haltFile, dir, keep } = engineFor(t);
  const journal = keep(openJournal(join(dir, 'journal.sqlite')));
  let sends = 0;
  const broker = { open: async () => { sends++; return { orderId: 13902598 }; }, close: async () => { sends++; return { orderId: 13904638 }; } };
  const position = { positionId: 3384520391, instrumentId: 1004, symbol: 'MSFT', valueCents: 70_000 };
  const market = { instrumentId: 1004, exchangeOpen: true, currentlyTradable: true };
  writeFileSync(haltFile, '');
  assert.match(blockedAt(engine.check(AAPL_BUY, inputs())), /^1: Kill switch on: halt file .*HALT exists$/);
  assert.equal((await engine.placeClose(journal, broker, position, market)).approved, false);
  rmSync(haltFile);
  engine.setKillSwitch(true, 'the dashboard');
  assert.equal(blockedAt(engine.check(AAPL_BUY, inputs())), '1: Kill switch on: switched on by the dashboard at 2026-12-04T15:00:00.000Z');
  assert.equal((await engine.placeBuy(journal, broker, AAPL_BUY, inputs())).intent, null);
  assert.equal(sends, 0);
  engine.setKillSwitch(false, 'the dashboard');
  const placed = await engine.placeBuy(journal, broker, AAPL_BUY, inputs());
  assert.equal(placed.intent?.state, 'accepted');
  assert.deepEqual(placed.intent?.payload as OpenOrder, { symbol: 'AAPL', instrumentId: 1001, units: 16.771488, limitRate: 238.5, stopLossRate: 233.73, takeProfitRate: 248.04 });
  assert.equal((await engine.placeClose(journal, broker, position, market)).approved, true);
  assert.equal(sends, 2);
});

test('Spec kill switch: a stored switch state that is not a plain on or off counts as on, and placeBuy reads the switch before the journal', async t => {
  const { engine, store } = engineFor(t);
  store.set('killSwitch', { on: 'no' });
  assert.equal(blockedAt(engine.check(AAPL_BUY, inputs())), '1: Kill switch on: switch state cannot be read');
  store.set('killSwitch', 0);
  assert.equal(engine.killSwitch().on, true);
  const journal = { unresolved: () => { throw new Error('journal is locked'); }, submitOpen: async () => { throw new Error('never sent'); } };
  const placed = await engine.placeBuy(journal as never, { open: async () => ({ orderId: 1 }) }, AAPL_BUY, inputs());
  assert.equal(blockedAt(placed.verdict), '1: Kill switch on: switch state cannot be read');
});

test('Spec close: checkClose approves a close in an open market and journals it', t => {
  const { engine, store } = engineFor(t);
  const position = { positionId: 3384520391, instrumentId: 1004, symbol: 'MSFT', valueCents: 70_000 };
  assert.deepEqual(engine.checkClose(position, { instrumentId: 1004, exchangeOpen: false, currentlyTradable: true }), { approved: false, gate: 2, reason: 'Exchange closed' });
  assert.deepEqual(engine.checkClose(position, { instrumentId: 1004, exchangeOpen: true, currentlyTradable: true }), { approved: true });
  assert.deepEqual(store.events().map(event => [event.kind, event.limit, event.detail]), [['approve', 'close', 'close position 3384520391'], ['block', 'Exchange closed', 'close position 3384520391']]);
});

test('Spec engine failure: inputs the engine cannot read block the buy', t => {
  const { engine } = engineFor(t);
  const input = inputs();
  (input.account as { equityCents: unknown }).equityCents = 'lots';
  assert.equal(blockedAt(engine.check(AAPL_BUY, input)), '0: Engine error: Equity must be a positive whole number of cents');
});

test('Spec spend cap: planning calls stop once the day\x27s AI spend and open reservations would pass US$3, and resume the next London day', t => {
  const { store, config, clock } = engineFor(t);
  const spend = createSpendCap({ config, store, now: () => clock.now });
  spend.record(2_950_000, 'portfolio manager');
  assert.equal(spend.reservePlanningCall(50_001, 'research manager').allowed, false);
  const call = spend.reservePlanningCall(50_000, 'research manager');
  assert.equal(call.allowed, true);
  // The call cost less than reserved; its charge replaces the reservation.
  spend.settle(call.reservationId!, 20_000);
  assert.equal(spend.spentToday(), 2_970_000);
  assert.equal(spend.reservePlanningCall(30_001, 'analyst').reason, 'US$2.9700 spent or reserved today plus US$0.0300 would pass the US$3 cap');
  clock.now = new Date('2026-12-05T00:00:01Z');
  const nextDay = spend.reservePlanningCall(50_000, 'analyst');
  assert.deepEqual([nextDay.allowed, nextDay.spentMicros, nextDay.capMicros], [true, 0, 3_000_000]);
});

test('Spec spend cap: calls reserved at the same time cannot together pass US$3, and a reservation never settled keeps counting in full', t => {
  const { store, config, clock } = engineFor(t);
  const spend = createSpendCap({ config, store, now: () => clock.now });
  const granted = Array.from({ length: 5 }, (_, i) => spend.reservePlanningCall(700_000, `call ${i}`)).map(call => call.allowed);
  // 4 x US$0.70 = US$2.80; a fifth would make US$3.50.
  assert.deepEqual(granted, [true, true, true, true, false]);
  assert.equal(spend.spentToday(), 2_800_000);
  assert.equal(spend.reservePlanningCall(200_001, 'analyst').allowed, false);
});


// The switch must stop an order that was approved and then waited for its key or the request
// budget while the switch was engaged.
test('Spec kill switch: an approved buy or close still waiting to be written when the switch engages is not sent and is journaled as not sent', async t => {
  const { engine, haltFile, dir, keep } = engineFor(t);
  const journal = keep(openJournal(join(dir, 'journal.sqlite')));
  const { request, sent } = scriptedRequest(() => ({ status: 200, body: '{"orderId":13902598}' }));
  let engage = () => engine.setKillSwitch(true, 'the dashboard');
  // The switch engages while the broker reads the Write key, after the engine has approved.
  const vault = { read: async () => ({ app: 'example-public-key', user: 'example-demo-read-key' }),
    write: async () => { engage(); return { app: 'example-public-key', user: 'example-demo-write-key' }; } };
  const broker = createEtoroBroker({ send: createTransport({ request }), vault });
  const placed = await engine.placeBuy(journal, broker, AAPL_BUY, inputs());
  assert.equal(placed.verdict.approved, true);
  assert.equal(placed.intent?.state, 'refused');
  assert.match(placed.intent?.detail ?? '', /^Kill switch on: switched on by the dashboard/);
  engine.setKillSwitch(false, 'the dashboard');
  engage = () => writeFileSync(haltFile, '');
  const position = { positionId: 3384520391, instrumentId: 1004, symbol: 'MSFT', valueCents: 70_000 };
  const closed = await engine.placeClose(journal, broker, position, { instrumentId: 1004, exchangeOpen: true, currentlyTradable: true });
  assert.equal(closed.approved, true);
  assert.equal(closed.intent?.state, 'refused');
  assert.equal(sent.length, 0);
});

test('Spec unreadable saved state: a saved switch of null counts as on, and a malformed loss state blocks every buy', t => {
  const { engine, store } = engineFor(t);
  store.set('killSwitch', null);
  assert.equal(blockedAt(engine.check(AAPL_BUY, inputs())), '1: Kill switch on: switch state cannot be read');
  store.set('killSwitch', { on: false, by: 'the dashboard', at: '2026-12-04T14:00:00.000Z' });
  store.set('loss.halted', 'no');
  assert.equal(blockedAt(engine.check(AAPL_BUY, inputs())), '0: Engine error: Saved loss.halted cannot be read');
  store.set('loss.halted', false);
  store.set('loss.peak', -1);
  assert.equal(blockedAt(engine.check(AAPL_BUY, inputs())), '0: Engine error: Saved loss.peak cannot be read');
});

// Market inputs read for one stock must never approve an order for another.
const MISMATCHED: [string, (input: CheckInputs) => void, string][] = [
  ['stock inputs for MSFT', input => { input.stock.symbol = 'MSFT'; input.stock.instrumentId = 1004; }, '2: Market inputs are for another stock'],
  ['a quote for MSFT', input => { input.stock.quote!.instrumentId = 1004; }, '3: Quote is for another stock'],
  ['eligibility for MSFT', input => { input.stock.eligibility!.instrumentId = 1004; }, '8: eToro eligibility is for another stock'],
];

for (const [name, change, expected] of MISMATCHED) {
  test(`Spec one stock: an AAPL buy with ${name} is blocked`, t => {
    const { engine } = engineFor(t);
    const input = inputs();
    change(input);
    assert.equal(blockedAt(engine.check(AAPL_BUY, input)), expected);
  });
}

test('Spec one stock: a close with market inputs for another stock is blocked', t => {
  const { engine } = engineFor(t);
  const position = { positionId: 3384520391, instrumentId: 1004, symbol: 'MSFT', valueCents: 70_000 };
  assert.deepEqual(engine.checkClose(position, { instrumentId: 1001, exchangeOpen: true, currentlyTradable: true }), { approved: false, gate: 2, reason: 'Market inputs are for another stock' });
});

test('Spec dollar rate: a US stock with a dollar rate other than 1 is blocked', t => {
  const { engine } = engineFor(t);
  const input = inputs();
  input.stock.usdPerQuoteUnit = 0.5;
  assert.equal(blockedAt(engine.check(AAPL_BUY, input)), '8: A US stock is quoted in dollars and needs a dollar rate of exactly 1');
});

test('Spec cash: a hold eToro already took out of cash for an unsettled order is not taken again', t => {
  const { engine } = engineFor(t);
  const input = inputs();
  input.account.cashCents = 500_000;
  input.account.heldOrderIds = [13902598];
  input.pending = [{ instrumentId: 1004, notionalCents: 350_000, orderId: 13902598 }];
  const verdict = engine.check(AAPL_BUY, input);
  assert.equal(verdict.approved, true);
  assert.deepEqual(verdict.clamps, []);
});

test('Spec cash: an unsettled order whose stock the portfolio already shows is not taken from cash again', t => {
  const { engine } = engineFor(t);
  const input = inputs();
  input.account.cashCents = 500_000;
  // Part of the MSFT order has filled and shows as a position; eToro took its cost out of cash.
  input.account.positions = [{ positionId: 3384520391, instrumentId: 1004, symbol: 'MSFT', valueCents: 175_000 }];
  input.pending = [{ instrumentId: 1004, notionalCents: 350_000, orderId: null }];
  const verdict = engine.check(AAPL_BUY, input);
  assert.equal(verdict.approved, true);
  assert.deepEqual(verdict.clamps, []);
});

test('Spec unsettled orders: a buy that filled after the portfolio was read keeps its stock and cash until the portfolio shows it', async t => {
  const clock = { now: NOW };
  const { engine, dir, keep } = engineFor(t, clock);
  const journal = keep(openJournal(join(dir, 'journal.sqlite'), () => clock.now));
  const placed = await engine.placeBuy(journal, { open: async () => ({ orderId: 13902598 }) }, AAPL_BUY, inputs());
  assert.equal(placed.intent?.state, 'accepted');
  clock.now = new Date('2026-12-04T15:00:10Z');
  await journal.reconcile({ lookupOpen: async ({ orderId }) => ({ state: 'filled', orderId, positionId: 3384520392 }), lookupClose: async () => ({ state: 'pending' }),
    portfolio: async () => ({ cashCents: 0, heldOrderIds: [], positions: [] }) });
  // The portfolio read 20 seconds before the fill shows neither the position nor its cost.
  const stale = { ...inputs(), account: { ...account(), at: '2026-12-04T14:59:50Z', cashCents: 500_000 } };
  clock.now = new Date('2026-12-04T15:00:20Z');
  stale.stock.quote!.at = '2026-12-04T15:00:15Z';
  const again = await engine.placeBuy(journal, { open: async () => ({ orderId: 13902599 }) }, AAPL_BUY, stale);
  assert.equal(blockedAt(again.verdict), '6: AAPL already has a position or an unsettled order');
  const msft = { ...stale, stock: { ...stale.stock, symbol: 'MSFT', instrumentId: 1004, quote: { ...stale.stock.quote!, instrumentId: 1004, ask: 480.12 },
    eligibility: { ...stale.stock.eligibility!, instrumentId: 1004 } } };
  const msftBuy: Proposal = { side: 'buy', symbol: 'MSFT', instrumentId: 1004, notionalCents: 400_000, limitRate: 480 };
  // US$5,000 cash less the US$4,000 the AAPL buy was approved at.
  const cut = await engine.placeBuy(journal, { open: async () => ({ orderId: 13902600 }) }, msftBuy, msft);
  assert.deepEqual(cut.verdict.clamps.map(clamp => [clamp.gate, clamp.beforeCents, clamp.afterCents]), [[8, 400_000, 100_000]]);
});

test('Spec unsettled orders: once the portfolio shows a filled buy, its cost is not counted again', async t => {
  const clock = { now: NOW };
  const { engine, dir, keep } = engineFor(t, clock);
  const journal = keep(openJournal(join(dir, 'journal.sqlite'), () => clock.now));
  await engine.placeBuy(journal, { open: async () => ({ orderId: 13902598 }) }, AAPL_BUY, inputs());
  clock.now = new Date('2026-12-04T15:00:10Z');
  await journal.reconcile({ lookupOpen: async ({ orderId }) => ({ state: 'filled', orderId, positionId: 3384520392 }), lookupClose: async () => ({ state: 'pending' }),
    portfolio: async () => ({ cashCents: 0, heldOrderIds: [], positions: [] }) });
  clock.now = new Date('2026-12-04T15:00:30Z');
  // Read as the fill was recorded: the position is shown and its cost is already out of the cash.
  // Holdings of US$47,000 leave US$3,000 of the 50% gross; the fill must not be counted twice.
  const fresh = { ...inputs(), account: { ...account(), at: '2026-12-04T15:00:10Z', cashCents: 500_000,
    positions: [{ positionId: 3384520392, instrumentId: 1001, symbol: 'AAPL', valueCents: 400_000 }, { positionId: 3384520391, instrumentId: 1137, symbol: 'NVDA', valueCents: 4_300_000 }] } };
  fresh.stock = { ...fresh.stock, symbol: 'MSFT', instrumentId: 1004, quote: { ...fresh.stock.quote!, instrumentId: 1004, ask: 480.12, at: '2026-12-04T15:00:20Z' },
    eligibility: { ...fresh.stock.eligibility!, instrumentId: 1004 } };
  const msftBuy: Proposal = { side: 'buy', symbol: 'MSFT', instrumentId: 1004, notionalCents: 400_000, limitRate: 480 };
  const verdict = await engine.placeBuy(journal, { open: async () => ({ orderId: 13902600 }) }, msftBuy, fresh);
  assert.deepEqual(verdict.verdict.clamps.map(clamp => [clamp.gate, clamp.beforeCents, clamp.afterCents]), [[6, 400_000, 300_000]]);
});

test('Spec preview: a check run as a preview changes neither the day\'s buy count nor the loss state', t => {
  const { engine, store } = engineFor(t);
  for (let i = 0; i < 21; i++) store.preview(() => engine.check({ ...AAPL_BUY, notionalCents: 10_000 }, inputs()));
  // A preview with equity 3% down would pause buys for the day if it were kept.
  store.preview(() => engine.check(AAPL_BUY, { ...inputs(), account: { ...account(), equityCents: 9_700_000 } }));
  assert.deepEqual(store.events(), []);
  assert.deepEqual(store.lossState(), { day: null, dayStartCents: null, peakCents: null, pausedDay: null, halted: false });
  assert.equal(engine.check(AAPL_BUY, inputs()).approved, true);
});
