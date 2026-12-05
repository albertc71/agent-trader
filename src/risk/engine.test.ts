// Intent: the approved risk engine spec - eight gates in order that may only block or shrink a
// proposed buy, removed size staying cash, every clamp journaled with limit, stock, before and
// after; loss rules; the US$3 daily AI spend cap that stops planning calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openJournal } from '../orders/journal.ts';
import type { OpenOrder } from '../broker/etoro.ts';
import { createSpendCap } from './spend.ts';
import { AAPL_BUY, NOW, account, engineFor, inputs } from './test-inputs.ts';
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
  ['an unsettled order in the stock', input => { input.pending = [{ instrumentId: 1001, notionalCents: 7_013 }]; }, '6: AAPL already has a position or an unsettled order'],
  ['8 positions open', input => { input.account.positions = Array.from({ length: 8 }, (_, i) => ({ positionId: 100 + i, instrumentId: 2000 + i, symbol: `S${i}`, valueCents: 100_000 })); }, '6: 8 positions open, the most is 8'],
  ['gross at 50%', input => { input.account.positions = [{ positionId: 1, instrumentId: 1004, symbol: 'MSFT', valueCents: 5_000_000 }]; }, '6: Gross exposure is at 50% of equity'],
  ['limit 10.01% over the ask', (_input, proposal) => { proposal.limitRate = 262.4069; }, '8: Limit 262.4069 is outside 10% of the ask 238.53'],
  ['limit 10.01% under the ask', (_input, proposal) => { proposal.limitRate = 214.6531; }, '8: Limit 214.6531 is outside 10% of the ask 238.53'],
  ['a size under eToro\'s minimum', (_input, proposal) => { proposal.notionalCents = 999; }, '8: Size US$9.99 is under eToro\'s minimum US$10.00'],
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

// Found by the size-caps property check: when the per-stock cap shrank a buy, the gross cap was
// no longer checked, so a buy went through with gross exposure already past 50%.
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
  assert.deepEqual(verdict.clamps.map(clamp => [clamp.gate, clamp.limit, clamp.afterCents]), [[8, 'leverage 1: available cash', 150_000]]);
});

test('Spec daily count: the 21st buy in a day is blocked, and the next day buys resume', t => {
  const { engine, clock } = engineFor(t);
  for (let i = 0; i < 20; i++) assert.equal(engine.check({ ...AAPL_BUY, notionalCents: 10_000 }, inputs()).approved, true);
  assert.equal(blockedAt(engine.check({ ...AAPL_BUY, notionalCents: 10_000 }, inputs())), '8: 20 buys approved today, the most is 20');
  clock.now = new Date('2026-12-07T15:00:00Z');
  const monday = inputs();
  monday.plan!.date = '2026-12-07';
  monday.stock.quote!.at = '2026-12-07T14:59:50Z';
  assert.equal(engine.check({ ...AAPL_BUY, notionalCents: 10_000 }, monday).approved, true);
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
  const market = { exchangeOpen: true, currentlyTradable: true };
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

test('Spec engine failure: inputs the engine cannot read block the buy', t => {
  const { engine } = engineFor(t);
  const input = inputs();
  (input.account as { equityCents: unknown }).equityCents = 'lots';
  assert.equal(blockedAt(engine.check(AAPL_BUY, input)), '0: Engine error: Equity must be a positive whole number of cents');
});

test('Spec spend cap: planning calls stop once the day\'s AI spend would pass US$3, and resume the next London day', t => {
  const { store, config, clock } = engineFor(t);
  const spend = createSpendCap({ config, store, now: () => clock.now });
  spend.record(2_950_000, 'portfolio manager');
  assert.equal(spend.allowPlanningCall(50_000).allowed, true);
  assert.equal(spend.allowPlanningCall(50_001).allowed, false);
  spend.record(50_000, 'research manager');
  assert.equal(spend.allowPlanningCall(1).reason, 'US$3.0000 spent today plus US$0.0000 would pass the US$3 cap');
  clock.now = new Date('2026-12-05T00:00:01Z');
  assert.deepEqual({ ...spend.allowPlanningCall(50_000), reason: null }, { allowed: true, spentMicros: 0, capMicros: 3_000_000, reason: null });
});

