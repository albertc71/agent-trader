// Intent: the approved risk engine spec - nine gates in order that may only block or shrink a
// proposed buy, removed size staying cash, every clamp journaled with limit, stock, before and
// after; loss rules; the US$3 daily AI spend cap that stops planning calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { openJournal } from '../orders/journal.ts';
import type { Journal, Lookups } from '../orders/journal.ts';
import { createEtoroBroker } from '../broker/adapters/etoro/broker.ts';
import type { OpenOrder } from '../broker/adapter.ts';
import { routes } from '../broker/adapters/etoro/routes.ts';
import { createTransport } from '../broker/adapters/etoro/transport.ts';
import { NotSentError } from '../broker/errors.ts';
import { manualClock, scriptedRequest } from '../broker/test-request.ts';
import { createSpendCap } from './spend.ts';
import { openRiskStore } from './store.ts';
import type { RiskStore } from './store.ts';
import { createRiskEngine } from './engine.ts';
import { loadRiskConfig } from './config.ts';
import { AAPL_BUY, MSFT_BUY, NOW, OPEN_MARKET, VOD_BUY, VOD_NOW, account, engineFor, heldPosition, inputs, msftInputs, nthStock, ukPlan, vodAccount, vodStock, etoro } from './test-inputs.ts';
import type { CheckInputs, Proposal, RiskEngine } from './engine.ts';

const blockedAt = (verdict: { approved: boolean; gate?: number; reason?: string }) => verdict.approved ? 'approved' : `${verdict.gate}: ${verdict.reason}`;

test('Spec buy: a buy inside every limit passes unchanged with leverage 1, a 2% stop and a 4% target', t => {
  const { engine, store } = engineFor(t);
  const verdict = engine.check(AAPL_BUY, inputs());
  assert.equal(verdict.approved, true);
  if (!verdict.approved) return;
  // US$4,000 at 238.5 buys 16.771488 units (16.771488 x 238.5 = 3,999.999888); 238.5 x 0.98 = 233.73; 238.5 x 1.04 = 248.04.
  assert.deepEqual(verdict.order, { symbol: 'AAPL', instrument: etoro(1001), units: 16.771488, limitRate: 238.5, stopLossRate: 233.73, takeProfitRate: 248.04 });
  assert.equal(verdict.costCents, 400_000);
  assert.deepEqual(verdict.clamps, []);
  assert.deepEqual(store.events().map(event => [event.kind, event.symbol, event.beforeCents, event.afterCents]), [['approve', 'AAPL', 400_000, 400_000]]);
});

const BLOCKS: [string, (input: CheckInputs, proposal: Proposal) => void, string][] = [
  ['exchange closed', input => { input.stock.exchangeOpen = false; }, '2: Exchange closed'],
  ['not currently tradable on eToro', input => { input.stock.currentlyTradable = false; }, '2: The venue says the stock is not currently tradable'],
  ['quote 60 s old', input => { input.stock.quote!.at = '2026-12-04T14:59:00Z'; }, '3: Quote is 60 s old'],
  ['no quote', input => { input.stock.quote = null; }, '3: No quote'],
  // Phase 0 freshness: the portfolio that sizes the buy is held to the quote's 60 s.
  ['portfolio read 60 s ago', input => { input.account.at = '2026-12-04T14:59:00Z'; }, '3: Portfolio was read 60 s ago'],
  ['plan from yesterday', input => { input.plan!.date = '2026-12-03'; }, '3: Plan is for 2026-12-03 us, not the current 2026-12-04 us session'],
  ['plan for the UK session', input => { input.plan!.market = 'uk'; }, '3: Plan is for 2026-12-04 uk, not the current 2026-12-04 us session'],
  ['rated Hold', input => { input.plan!.ratings.AAPL = 'Hold'; }, '4: Plan rates AAPL Hold'],
  ['a sell, which would open a short', (_input, proposal) => { proposal.side = 'sell'; }, '4: Only buys are allowed; a sell would open a short'],
  ['chart condition false: news alone never buys', input => { input.stock.chartCondition = false; input.stock.entryMatch = 0.99; }, '5: Chart condition is false'],
  ['entry_match 0.79', input => { input.stock.entryMatch = 0.79; }, '5: Jev entry_match 0.79 is under 0.8'],
  // Phase 0 freshness: Jev's chart check must be from the last 5-minute cycle plus a minute.
  ['a Jev chart check 6 minutes old', input => { input.stock.chartScreenedAt = '2026-12-04T14:54:00Z'; }, '5: Jev chart check is 6 min old'],
  ['a Jev chart check with no time', input => { input.stock.chartScreenedAt = null; }, '5: Jev chart check has no time'],
  ['invalidated 0.31', input => { input.stock.invalidated = 0.31; }, '5: Jev invalidated 0.31 is over 0.3'],
  ['a promotional item 10 minutes old', input => { input.stock.news = [{ at: '2026-12-04T14:50:00Z', contradicts: 0.1, promotional: 0.92 }]; }, '5: A news item from 2026-12-04T14:50:00Z is promotional (0.92)'],
  ['a contradicting item 30 minutes old', input => { input.stock.news = [{ at: '2026-12-04T14:30:00Z', contradicts: 0.7, promotional: 0 }]; }, '5: A news item from 2026-12-04T14:30:00Z contradicts the stock (0.7)'],
  ['an open position in the stock', input => { input.account.positions = [{ positionId: 3384520391, instrument: etoro(1001), symbol: 'AAPL', valueCents: 70_000 }]; }, '6: AAPL already has a position or an unsettled order'],
  ['an unsettled order in the stock', input => { input.pending = [{ instrument: etoro(1001), notionalCents: 5_963, orderId: null }]; }, '6: AAPL already has a position or an unsettled order'],
  ['8 positions open', input => { input.account.positions = Array.from({ length: 8 }, (_, i) => ({ positionId: 100 + i, instrument: etoro(2000 + i), symbol: `S${i}`, valueCents: 100_000 })); }, '6: 8 positions open, the most is 8'],
  ['gross at 50%', input => { input.account.positions = [{ positionId: 1, instrument: etoro(1004), symbol: 'MSFT', valueCents: 5_000_000 }]; }, '6: Gross exposure is at 50% of equity'],
  ['limit 10.01% over the ask', (_input, proposal) => { proposal.limitRate = 262.4069; }, '8: Limit 262.4069 is outside 10% of the ask 238.53'],
  ['limit 10.01% under the ask', (_input, proposal) => { proposal.limitRate = 214.6531; }, '8: Limit 214.6531 is outside 10% of the ask 238.53'],
  // US$9.99 at 238.5 buys 0.041886 units (rounded down), which cost US$9.989811, US$9.99 to the cent.
  ['units that cost a cent under eToro\'s minimum', (_input, proposal) => { proposal.notionalCents = 999; }, '8: Size US$9.99 is under the venue\'s minimum US$10.00'],
  ['whole units only and the size buys less than one', (input, proposal) => { input.stock.eligibility!.fractionalUnits = false; proposal.notionalCents = 23_800; }, '8: Size buys no units'],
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

// Intent: the approved Phase 0 plan - an exact US$10.00 buy no longer floors to 999 cents and fails
// the US$10.00 minimum; the units still cost no more than the approved size.
test('Spec gate 8: a buy sized at exactly the US$10.00 minimum is approved, its units rounded down', t => {
  const { engine } = engineFor(t);
  // US$10.00 at 238.5: 0.041928 units, which cost US$9.999828.
  const atAsk = engine.check({ ...AAPL_BUY, notionalCents: 1000 }, inputs());
  assert.equal(atAsk.approved, true);
  assert.equal(atAsk.order!.units, 0.041928);
  // US$10.00 at US$3.00: 3.333333 units, which cost US$9.999999. A store of its own, since the churn
  // brakes allow one AAPL order an hour.
  const input = inputs();
  input.stock.quote!.ask = 3;
  input.stock.quote!.bid = 2.99;
  const cheap = engineFor(t).engine.check({ ...AAPL_BUY, notionalCents: 1000, limitRate: 3 }, input);
  assert.equal(cheap.approved, true);
  assert.equal(cheap.order!.units, 3.333333);
});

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
  // The second buy is of MSFT, since the churn brakes allow one AAPL order an hour.
  const snapshot = account();
  snapshot.positions = [{ positionId: 1, instrument: etoro(1137), symbol: 'NVDA', valueCents: 4_800_000 }];
  const tight = engine.check({ ...MSFT_BUY, notionalCents: 500_000 }, { ...msftInputs(snapshot), pending: [] });
  assert.equal(tight.approved, true);
  assert.deepEqual(tight.clamps.map(clamp => [clamp.limit, clamp.beforeCents, clamp.afterCents]), [['50% of equity gross', 500_000, 200_000]]);
  const clampRows = store.events().filter(event => event.kind === 'clamp').reverse();
  assert.deepEqual(clampRows.map(event => [event.gate, event.limit, event.symbol, event.beforeCents, event.afterCents]),
    [[6, '5% of equity per stock', 'AAPL', 1_000_000, 500_000], [6, '50% of equity gross', 'MSFT', 500_000, 200_000]]);
});

test('Spec clamps: a buy cut to the per-stock cap is still blocked when gross exposure is past 50%', t => {
  const { engine } = engineFor(t);
  const input = inputs();
  input.account.positions = [{ positionId: 1, instrument: etoro(1004), symbol: 'MSFT', valueCents: 5_500_000 }];
  assert.equal(blockedAt(engine.check({ ...AAPL_BUY, notionalCents: 1_000_000 }, input)), '6: Gross exposure is at 50% of equity');
});

test('Spec clamps: per-stock and gross caps both journal their clamp when both bind', t => {
  const { engine } = engineFor(t);
  const input = inputs();
  input.account.positions = [{ positionId: 1, instrument: etoro(1004), symbol: 'MSFT', valueCents: 4_700_000 }];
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
  input.pending = [{ instrument: etoro(1004), notionalCents: 350_000, orderId: null }];
  const verdict = engine.check(AAPL_BUY, input);
  assert.deepEqual(verdict.clamps.map(clamp => [clamp.gate, clamp.beforeCents, clamp.afterCents]), [[8, 400_000, 150_000]]);
  input.pending = [{ instrument: etoro(1004), notionalCents: 500_000, orderId: null }];
  assert.equal(blockedAt(engine.check(AAPL_BUY, input)), '8: No cash left after unsettled orders');
});

test('Spec pence: a London buy is sized in dollars through the pence rate, with its limit, stop and target in pence', t => {
  const { engine } = engineFor(t, { now: VOD_NOW });
  const verdict = engine.check(VOD_BUY, { ...inputs(), account: vodAccount(), stock: vodStock(), plan: ukPlan() });
  assert.equal(verdict.approved, true);
  if (!verdict.approved) return;
  // One share at 72.4p costs 72.4 x 0.012715 = US$0.920566; US$3,000 buys 3,258.864655 units.
  // 72.4 x 0.98 = 70.952; 72.4 x 1.04 = 75.296.
  assert.deepEqual(verdict.order, { symbol: 'VOD.L', instrument: etoro(3001), units: 3258.864655, limitRate: 72.4, stopLossRate: 70.952, takeProfitRate: 75.296 });
  // 3258.864655 x 0.920566 = 2,999.99999... dollars, rounded up to whole cents.
  assert.equal(verdict.costCents, 300_000);
});

test('Spec pence: a London stock with no pence rate, or a rate that looks like dollars, is blocked', t => {
  const { engine } = engineFor(t, { now: VOD_NOW });
  const input = { ...inputs(), account: vodAccount(), stock: vodStock(), plan: ukPlan() };
  input.stock.usdPerQuoteUnit = null;
  assert.equal(blockedAt(engine.check(VOD_BUY, input)), '8: No readable dollar rate for the quote\'s price unit');
  input.stock.usdPerQuoteUnit = 1.2715;
  assert.equal(blockedAt(engine.check(VOD_BUY, input)), '8: A London stock is quoted in pence and needs a pence-to-dollar rate under 0.1');
});

// Inputs the gates cannot read must block, never pass.
const UNREADABLE: [string, (input: CheckInputs) => void, string][] = [
  ['news that is not a list', input => { (input.stock as { news: unknown }).news = null; }, '5: News for the stock cannot be read'],
  ['a recent news item with no scores', input => { input.stock.news = [{ at: '2026-12-04T14:55:00Z' } as never]; }, '5: A news item on the stock has no readable scores'],
  // Jev's scores are probabilities; one outside 0 to 1 is unreadable in either direction.
  ['an entry_match over 1', input => { input.stock.entryMatch = 1.2; }, '5: Jev entry_match 1.2 is not a score from 0 to 1'],
  ['an entry_match that is not finite', input => { input.stock.entryMatch = Number.POSITIVE_INFINITY; }, '5: Jev entry_match Infinity is not a score from 0 to 1'],
  ['an invalidated over 1', input => { input.stock.invalidated = 1.2; }, '5: Jev invalidated 1.2 is not a score from 0 to 1'],
  ['a news item contradicting below 0', input => { input.stock.news = [{ at: '2026-12-04T14:55:00Z', contradicts: -0.5, promotional: 0 }]; }, '5: A news item on the stock has no readable scores'],
  ['a news item promotional below 0', input => { input.stock.news = [{ at: '2026-12-04T14:55:00Z', contradicts: 0, promotional: -0.1 }]; }, '5: A news item on the stock has no readable scores'],
  ['a news item contradicting over 1', input => { input.stock.news = [{ at: '2026-12-04T14:55:00Z', contradicts: 1.5, promotional: 0 }]; }, '5: A news item on the stock has no readable scores'],
  ['a position with no stock', input => { input.account.positions = [{ positionId: 1, instrument: null, symbol: 'AAPL', valueCents: 70_000 }]; }, '6: A position or unsettled order has no readable stock or value'],
  ['an unsettled order with no value', input => { input.pending = [{ instrument: etoro(1004), notionalCents: Number.NaN, orderId: null }]; }, '6: A position or unsettled order has no readable stock or value'],
  ['an unsettled order with a malformed order number', input => { input.pending = [{ instrument: etoro(1004), notionalCents: 350_000, orderId: 0 }]; }, '6: A position or unsettled order has no readable stock or value'],
  ['held orders that cannot be read', input => { (input.account as { heldOrders: unknown }).heldOrders = null; }, '8: Cash or the orders it already holds for cannot be read'],
  ['a hold with no readable amount', input => { input.account.heldOrders = [{ orderId: 13902598, cents: Number.NaN }]; }, '8: Cash or the orders it already holds for cannot be read'],
  ['no unit maximum', input => { input.stock.eligibility!.maxUnits = null; }, '8: No readable unit maximum for the stock'],
  ['no minimum position', input => { input.stock.eligibility!.minimumCents = null; }, '8: No readable eligibility for the stock'],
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
  input.account.positions = Array.from({ length: 8 }, (_, i) => ({ positionId: 100 + i, instrument: etoro(2000 + Math.min(i, 6)), symbol: `S${Math.min(i, 6)}`, valueCents: 100_000 }));
  assert.equal(blockedAt(engine.check(AAPL_BUY, input)), '6: 8 positions open, the most is 8');
});

test('Spec unsettled orders: placeBuy costs each unsettled order at the dollars it was approved for', async t => {
  const { engine, dir, keep } = engineFor(t, { now: VOD_NOW });
  const journal = keep(openJournal(join(dir, 'journal.sqlite')));
  const broker = { open: async () => { throw new Error('connection reset'); } };
  const uk = { account: vodAccount(), stock: vodStock(), plan: ukPlan() };
  // The answer is lost, so the VOD.L order stays unsettled at US$3,000.
  assert.equal((await engine.placeBuy(journal, broker, VOD_BUY, uk)).intent?.state, 'unknown');
  uk.account.cashCents = 450_000;
  const barc = { ...vodStock(), symbol: 'BARC.L', instrument: etoro(3002), quote: { ...vodStock().quote!, instrument: etoro(3002) }, eligibility: { ...vodStock().eligibility!, instrument: etoro(3002) } };
  const next = await engine.placeBuy(journal, { open: async () => ({ orderId: 13902598 }) }, { ...VOD_BUY, symbol: 'BARC.L', instrument: etoro(3002), notionalCents: 300_000 }, { ...uk, stock: barc, plan: { ...ukPlan(), ratings: { 'BARC.L': 'Buy' } } });
  assert.deepEqual(next.verdict.clamps.map(clamp => [clamp.gate, clamp.beforeCents, clamp.afterCents]), [[8, 300_000, 150_000]]);
});

test('Spec unsettled orders: two orders with the same broker payload, approved at different pound rates, each keep the cost of their own approval', async t => {
  const { engine, dir, keep, clock } = engineFor(t, { now: VOD_NOW });
  const journal = keep(openJournal(join(dir, 'journal.sqlite')));
  // Read `shift` ms after VOD_NOW: the churn brakes allow the next VOD.L order an hour after the last.
  let shift = 0;
  const at = (iso: string) => new Date(Date.parse(iso) + shift).toISOString();
  // eToro allows at most 1,000 VOD.L units, so both orders ask for 1,000 units at 72.4p.
  const capped = (usdPerQuoteUnit: number) => {
    const stock = vodStock();
    return { account: { ...vodAccount(), at: at(vodAccount().at) }, plan: ukPlan(),
      stock: { ...stock, usdPerQuoteUnit, quote: { ...stock.quote!, at: at(stock.quote!.at) }, chartScreenedAt: at(stock.chartScreenedAt!), eligibility: { ...stock.eligibility!, maxUnits: 1000 } } };
  };
  // At a pound of US$0.60 the first costs US$434.40; the stand-in broker refuses it locally, before
  // anything is written to eToro.
  const first = await engine.placeBuy(journal, { open: async () => { throw new NotSentError('Refused by the stand-in broker before the write'); } }, VOD_BUY, capped(0.006));
  assert.equal(first.intent?.state, 'refused');
  // At a pound of US$1.2715 the second costs US$920.566, rounded up to US$920.57; its answer is lost.
  const second = await engine.placeBuy(journal, { open: async () => { throw new Error('connection reset'); } }, VOD_BUY, capped(0.012715));
  assert.equal(second.intent?.state, 'unknown');
  assert.deepEqual(second.intent?.payload, first.intent?.payload);
  // A later check approves the same payload again at the lower rate, and nothing is sent: the newest
  // approval of that payload is not the unsettled order's cost.
  shift = 61 * 60_000;
  clock.now = new Date(VOD_NOW.getTime() + shift);
  const later = engine.check(VOD_BUY, { ...capped(0.006), pending: [] });
  assert.equal(later.approved && later.costCents, 43_440);
  assert.deepEqual(later.approved && later.order, second.intent?.payload);
  const barc = { ...vodStock(), symbol: 'BARC.L', instrument: etoro(3002), quote: { ...vodStock().quote!, instrument: etoro(3002), at: at(vodStock().quote!.at) }, chartScreenedAt: at(vodStock().chartScreenedAt!), eligibility: { ...vodStock().eligibility!, instrument: etoro(3002) } };
  const uk = { ...capped(0.012715), stock: barc, plan: { ...ukPlan(), ratings: { 'BARC.L': 'Buy' as const } } };
  uk.account.cashCents = 100_000;
  // US$1,000 cash less the US$920.57 the unsettled order was approved at leaves US$79.43.
  const next = await engine.placeBuy(journal, { open: async () => ({ orderId: 13902598 }) }, { ...VOD_BUY, symbol: 'BARC.L', instrument: etoro(3002), notionalCents: 300_000 }, uk);
  assert.deepEqual(next.verdict.clamps.map(clamp => [clamp.gate, clamp.beforeCents, clamp.afterCents]), [[8, 300_000, 7_943]]);
});

test('Spec unsettled orders: an unsettled order the engine never approved blocks every buy', async t => {
  const { engine, dir, keep } = engineFor(t);
  const journal = keep(openJournal(join(dir, 'journal.sqlite')));
  const lost = await journal.submitOpen({ open: async () => { throw new Error('connection reset'); } },
    { symbol: 'MSFT', instrument: etoro(1004), units: 1, limitRate: 480, stopLossRate: 470.4, takeProfitRate: 499.2 });
  assert.equal(lost.state, 'unknown');
  const placed = await engine.placeBuy(journal, { open: async () => ({ orderId: 1 }) }, AAPL_BUY, inputs());
  assert.equal(blockedAt(placed.verdict), '6: Unsettled orders cannot be read from the journal');
});

test('Spec gate order: a journal that cannot be read blocks at gate 6, after the gates before it', async t => {
  const { engine, dir, keep } = engineFor(t);
  const journal = keep(openJournal(join(dir, 'journal.sqlite')));
  const unreadable = { ...journal, openExposure: () => { throw new Error('SQLITE_CORRUPT: database disk image is malformed'); } };
  const closed = inputs();
  closed.stock.exchangeOpen = false;
  const broker = recordingBroker();
  assert.equal(blockedAt((await engine.placeBuy(unreadable, broker, AAPL_BUY, closed)).verdict), '2: Exchange closed');
  assert.equal(blockedAt((await engine.placeBuy(unreadable, broker, AAPL_BUY, inputs())).verdict), '6: Unsettled orders cannot be read from the journal');
  assert.deepEqual(broker.sent, []);
});

test('Spec size caps: an open that the journal settles as filled while a buy is checked counts once, so the last position slot stays free', async t => {
  const { engine, dir, keep } = engineFor(t);
  const journal = keep(openJournal(join(dir, 'journal.sqlite')));
  const broker = recordingBroker();
  assert.equal((await engine.placeBuy(journal, broker, { ...AAPL_BUY, notionalCents: 10_000 }, inputs())).intent?.state, 'accepted');
  // A second connection, as reconcile in another process, records the AAPL open as filled just
  // after each read of the journal; the account snapshot does not list its position yet.
  const other = keep(new DatabaseSync(join(dir, 'journal.sqlite')));
  const fill = () => { other.prepare("UPDATE intents SET state = 'filled' WHERE kind = 'open' AND state = 'accepted'").run(); };
  const reconciling = { ...journal,
    unresolved: () => { const read = journal.unresolved(); fill(); return read; },
    openExposure: () => { const read = journal.openExposure(); fill(); return read; } };
  const snapshot = account();
  snapshot.positions = Array.from({ length: 6 }, (_, i) => heldPosition(i + 1));
  const placed = await engine.placeBuy(reconciling, broker, MSFT_BUY, msftInputs(snapshot));
  assert.equal(placed.intent?.state, 'accepted');
  assert.deepEqual(broker.sent, ['open AAPL', 'open MSFT']);
});

test('Spec daily count: the 21st order in a day is blocked, and the next day orders resume', t => {
  const { engine, clock } = engineFor(t);
  // Twenty stocks, as the churn brakes allow one order per stock an hour.
  for (let i = 0; i < 20; i++) { const { proposal, input } = nthStock(i); assert.equal(engine.check(proposal, input).approved, true); }
  assert.equal(blockedAt(engine.check({ ...AAPL_BUY, notionalCents: 10_000 }, inputs())), '8: 20 orders approved today, the most is 20');
  clock.now = new Date('2026-12-07T15:00:00Z');
  const monday = inputs();
  monday.plan!.date = '2026-12-07';
  monday.stock.quote!.at = '2026-12-07T14:59:50Z';
  monday.stock.chartScreenedAt = '2026-12-07T14:57:00Z';
  monday.account.at = '2026-12-07T14:59:40Z';
  assert.equal(engine.check({ ...AAPL_BUY, notionalCents: 10_000 }, monday).approved, true);
});

// A stand-in eToro that records each order written.
function recordingBroker() {
  const sent: string[] = [];
  return { sent,
    open: async (order: OpenOrder) => { sent.push(`open ${order.symbol}`); return { orderId: 13902598 + sent.length }; },
    close: async (positionId: number) => { sent.push(`close ${positionId}`); return { orderId: 13904638 + sent.length }; } };
}

// eToro's lookup for a limit buy it cancelled with nothing filled: the journal settles the buy, so
// it holds no stock, cash or position slot afterwards, while it still counts toward the day's orders.
const CANCELLED_UNFILLED: Lookups = { lookupOpen: async () => ({ state: 'cancelled', executed: false }), lookupClose: async () => ({ state: 'pending' }),
  portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [] }), closedPositions: async () => [] };

// Each buy is of another stock, as the churn brakes allow one order per stock an hour.
async function sendUnfilledBuys(engine: RiskEngine, journal: Journal, broker: ReturnType<typeof recordingBroker>, count: number, base = inputs) {
  for (let i = 0; i < count; i++) {
    const { proposal, input } = nthStock(i, base);
    const placed = await engine.placeBuy(journal, broker, proposal, input);
    assert.equal(placed.intent?.state, 'accepted', `buy ${i + 1}`);
    await journal.reconcile(CANCELLED_UNFILLED);
  }
}

test('Spec daily count: closes count with buys, so after 19 buys and a close are sent neither another buy nor another close is', async t => {
  const { engine, dir, keep } = engineFor(t);
  const journal = keep(openJournal(join(dir, 'journal.sqlite')));
  const broker = recordingBroker();
  await sendUnfilledBuys(engine, journal, broker, 19);
  assert.equal((await engine.placeClose(journal, broker, heldPosition(0), OPEN_MARKET(2001))).approved, true);
  const buy = await engine.placeBuy(journal, broker, AAPL_BUY, inputs());
  assert.equal(blockedAt(buy.verdict), '8: 20 orders approved today, the most is 20');
  assert.deepEqual(await engine.placeClose(journal, broker, heldPosition(1), OPEN_MARKET(2002)),
    { approved: false, gate: 8, reason: '20 orders approved today, the most is 20', intent: null });
  assert.deepEqual(broker.sent, [...Array.from({ length: 19 }, (_, i) => `open T${i}`), 'close 3384520391']);
});

test('Spec daily count: after a 10% drawdown halt every close is sent past the limit and none counts; after a restart closes count again until the next day', async t => {
  const { engine, store, dir, keep, clock } = engineFor(t);
  const journal = keep(openJournal(join(dir, 'journal.sqlite'), () => clock.now));
  const broker = recordingBroker();
  await sendUnfilledBuys(engine, journal, broker, 20);
  engine.markEquity({ ...account(), at: '2026-12-04T14:59:50Z', equityCents: 9_000_000 });
  for (let i = 0; i < 3; i++) assert.equal((await engine.placeClose(journal, broker, heldPosition(i), OPEN_MARKET(2001 + i))).approved, true);
  assert.deepEqual(broker.sent.slice(20), ['close 3384520391', 'close 3384520392', 'close 3384520393']);
  assert.equal(store.ordersApprovedOn('2026-12-04'), 20);
  assert.deepEqual(store.events(3).map(event => [event.kind, event.gate, event.limit]), Array(3).fill(['approve', 7, 'forced close']));
  engine.restart(9_000_000);
  assert.equal((await engine.placeClose(journal, broker, heldPosition(3), OPEN_MARKET(2004))).approved, false);
  clock.now = new Date('2026-12-07T15:00:00Z');
  assert.equal((await engine.placeClose(journal, broker, heldPosition(3), OPEN_MARKET(2004))).approved, true);
  assert.equal(broker.sent.length, 24);
});

// Intent: the captain's churn brakes hold only the app's own ordinary closes: flatten and the 10%
// drawdown halt must always be able to close a position, even one opened ten minutes ago whose stock
// had an order approved this hour.
test('Spec churn brakes: a flatten close and a drawdown forced close pass the brakes that hold an ordinary close', async t => {
  const { engine, store, dir, keep } = engineFor(t);
  const journal = keep(openJournal(join(dir, 'journal.sqlite')));
  const opened = { submitClose: journal.submitClose, openedAt: () => '2026-12-04T14:50:00.000Z' };
  const broker = recordingBroker();
  const position = (n: number) => ({ ...heldPosition(0), positionId: 3384520391 + n });
  // A buy check reads equity at US$100,000, and an earlier close of the stock was approved at 15:00.
  assert.equal(engine.check(AAPL_BUY, inputs()).approved, true);
  assert.equal(engine.checkClose(position(0), OPEN_MARKET(2001)).approved, true);
  assert.equal(blockedAt(await engine.placeClose(opened, broker, position(1), OPEN_MARKET(2001))),
    `9: One order per stock an hour: an order for it was approved at ${NOW.toISOString()}`);
  engine.setFlatten(true, 'the dashboard');
  assert.equal((await engine.placeClose(opened, broker, position(1), OPEN_MARKET(2001), 'flatten')).approved, true);
  engine.setFlatten(false, 'the dashboard');
  // Equity read 10% under the peak halts buys; the halt's close is forced and passes the brakes.
  engine.markEquity({ ...account(), at: '2026-12-04T14:59:50Z', equityCents: 9_000_000 });
  assert.equal((await engine.placeClose(opened, broker, position(2), OPEN_MARKET(2001))).approved, true);
  assert.deepEqual(store.events(2).map(event => [event.kind, event.gate, event.limit]), [['approve', 7, 'forced close'], ['approve', 1, 'flatten close']]);
  assert.deepEqual(broker.sent, ['close 3384520392', 'close 3384520393']);
});

// Intent: the captain's churn brakes count only orders that may have been sent. A flatten close or a
// drawdown forced close refused before it was written, such as one still waiting for a person's
// approval on a Real engine, holds no stock, and neither counts toward the day's orders.
test('Spec churn brakes: a flatten close and a forced close refused before they were sent hold no stock', async t => {
  const { engine, store, dir, keep } = engineFor(t);
  const journal = keep(openJournal(join(dir, 'journal.sqlite')));
  const opened = { submitClose: journal.submitClose, openedAt: () => null };
  const broker = recordingBroker();
  const waiting = async () => 'Waiting for approval on the dashboard';
  engine.setFlatten(true, 'the dashboard');
  assert.equal((await engine.placeClose(opened, broker, heldPosition(0), OPEN_MARKET(2001), 'flatten', waiting)).approved, false);
  engine.setFlatten(false, 'the dashboard');
  // With nothing sent, the stock's ordinary close passes the one-order-an-hour brake.
  assert.equal(engine.checkClose(heldPosition(0), OPEN_MARKET(2001)).approved, true);
  // Equity read 10% under its peak halts buys; the halt's close is refused before it is written.
  engine.markEquity({ ...account(), at: '2026-12-04T14:59:40Z', equityCents: 10_000_000 });
  engine.markEquity({ ...account(), at: '2026-12-04T14:59:50Z', equityCents: 9_000_000 });
  assert.equal((await engine.placeClose(opened, broker, heldPosition(1), OPEN_MARKET(2002), 'ordinary', waiting)).approved, false);
  assert.deepEqual(store.events(10).filter(event => event.kind === 'approve').map(event => [event.symbol, event.limit]),
    [['S1', 'forced close not sent'], ['S0', 'close'], ['S0', 'flatten close not sent']]);
  assert.deepEqual(store.approvedOrders('S1', '2026-12-04T00:00:00Z'), []);
  assert.equal(store.ordersApprovedOn('2026-12-04'), 1);
  assert.deepEqual(broker.sent, []);
});

// Intent: the Phase 0 brief - FLATTEN blocks buys, cancels resting orders through a guarded
// placeCancel and closes open positions, beside the kill switch rather than replacing it.
test('Spec flatten: buys are blocked at gate 1, and a flatten state that cannot be read blocks them too', t => {
  const { engine, store } = engineFor(t);
  engine.setFlatten(true, 'the command line');
  assert.equal(blockedAt(engine.check(AAPL_BUY, inputs())), '1: Flatten on: set by the command line at 2026-12-04T15:00:00.000Z');
  store.set('flatten', 'on');
  assert.equal(blockedAt(engine.check(AAPL_BUY, inputs())), '1: Flatten state cannot be read');
  engine.setFlatten(false, 'the command line');
  assert.equal(blockedAt(engine.check(AAPL_BUY, inputs())), 'approved');
});

test('Spec flatten: a buy approved before flatten engages is not sent', async t => {
  const { engine, dir, keep } = engineFor(t);
  const journal = keep(openJournal(join(dir, 'journal.sqlite')));
  let writes = 0;
  const broker = { open: async (_order: OpenOrder, _requestId: string, guard?: () => void) => { engine.setFlatten(true, 'the dashboard'); guard?.(); writes++; return { orderId: 13902598 }; } };
  const placed = await engine.placeBuy(journal, broker, AAPL_BUY, inputs());
  assert.equal(placed.verdict.approved, true);
  assert.equal(placed.intent?.state, 'refused');
  assert.match(placed.intent!.detail!, /^Flatten on: set by the dashboard/);
  assert.equal(writes, 0);
});

test('Spec flatten: closes are sent past the day\'s order limit and not counted; with flatten off a flatten close is refused', async t => {
  const { engine, store, dir, keep } = engineFor(t);
  const journal = keep(openJournal(join(dir, 'journal.sqlite')));
  const broker = recordingBroker();
  await sendUnfilledBuys(engine, journal, broker, 20);
  assert.deepEqual(await engine.placeClose(journal, broker, heldPosition(0), OPEN_MARKET(2001), 'flatten'), { approved: false, gate: 1, reason: 'Flatten is not on', intent: null });
  engine.setFlatten(true, 'the dashboard');
  for (let i = 0; i < 2; i++) assert.equal((await engine.placeClose(journal, broker, heldPosition(i), OPEN_MARKET(2001 + i), 'flatten')).approved, true);
  assert.deepEqual(broker.sent.slice(20), ['close 3384520391', 'close 3384520392']);
  assert.equal(store.ordersApprovedOn('2026-12-04'), 20);
  assert.deepEqual(store.events(2).map(event => [event.kind, event.gate, event.limit]), Array(2).fill(['approve', 1, 'flatten close']));
  assert.equal(blockedAt(await engine.placeClose(journal, broker, heldPosition(2), OPEN_MARKET(2003))), '8: 20 orders approved today, the most is 20');
});

test('Spec flatten: a cancel is sent only under flatten, and flatten turned off before the write stops it', async t => {
  const { engine, dir, keep } = engineFor(t);
  const journal = keep(openJournal(join(dir, 'journal.sqlite')));
  const cancelled: number[] = [];
  let turnOffFirst = false;
  const broker = { cancel: async (orderId: number, _requestId: string, guard?: () => void) => {
    if (turnOffFirst) engine.setFlatten(false, 'the dashboard');
    guard?.();
    cancelled.push(orderId);
    return { accepted: true as const };
  } };
  const order = { orderId: 13902598, instrument: etoro(1001), symbol: 'AAPL' };
  assert.deepEqual(await engine.placeCancel(journal, broker, order), { approved: false, gate: 1, reason: 'Flatten is not on', intent: null });
  engine.setFlatten(true, 'the dashboard');
  const placed = await engine.placeCancel(journal, broker, order);
  assert.equal(placed.intent?.state, 'accepted');
  assert.equal(placed.intent?.subject, 'order:13902598');
  turnOffFirst = true;
  const stopped = await engine.placeCancel(journal, broker, { ...order, orderId: 13902599 });
  assert.equal(stopped.intent?.state, 'refused');
  assert.equal(stopped.intent?.detail, 'Flatten has been turned off; the cancel needs a fresh check');
  assert.deepEqual(cancelled, [13902598]);
});

test('Spec daily count: an order shown never to have been sent gives its slot back, and one whose answer was lost keeps it', async t => {
  const { engine, store, dir, keep, clock } = engineFor(t);
  const journal = keep(openJournal(join(dir, 'journal.sqlite')));
  const broker = recordingBroker();
  await sendUnfilledBuys(engine, journal, broker, 18);
  // The close's answer is lost, so it may exist: it keeps its slot and its position stays locked.
  const lost = await engine.placeClose(journal, { close: async () => { throw new Error('connection reset'); } }, heldPosition(0), OPEN_MARKET(2001));
  assert.equal(lost.intent?.state, 'unknown');
  assert.equal(store.ordersApprovedOn('2026-12-04'), 19);
  // A second close of that position, past the churn brakes' hour, is refused by the journal before
  // anything is sent.
  clock.now = new Date(NOW.getTime() + 61 * 60_000);
  await assert.rejects(engine.placeClose(journal, broker, heldPosition(0), OPEN_MARKET(2001)), NotSentError);
  clock.now = NOW;
  assert.equal(store.ordersApprovedOn('2026-12-04'), 19);
  // A close stopped by its last check at the write is not sent either.
  const stopped = await engine.placeClose(journal, { close: async (_positionId, _instrument, _requestId, beforeWrite) => {
    engine.setKillSwitch(true, 'the dashboard'); beforeWrite!(); return { orderId: 1 }; } }, heldPosition(1), OPEN_MARKET(2002));
  assert.equal(stopped.intent?.state, 'refused');
  engine.setKillSwitch(false, 'the dashboard');
  assert.equal(store.ordersApprovedOn('2026-12-04'), 19);
  assert.deepEqual(store.events(10).filter(event => event.kind === 'approve').slice(0, 3).map(event => event.limit), ['close not sent', 'close not sent', 'close']);
  // The slot given back lets the 20th order through, and no more.
  assert.equal((await engine.placeBuy(journal, broker, { ...AAPL_BUY, notionalCents: 10_000 }, inputs())).intent?.state, 'accepted');
  assert.equal(blockedAt(engine.checkClose(heldPosition(2), OPEN_MARKET(2003))), '8: 20 orders approved today, the most is 20');
  assert.equal(broker.sent.length, 19);
});

// Two processes, such as the trading loop and the dashboard, share one risk store. The stand-in
// second process tries to write its own approval at the moment the first reads the day's count.
for (const kind of ['buy', 'close'] as const) {
  test(`Spec daily count: while one writer takes the last slot with a ${kind}, another sharing the store cannot write an approval, and then finds no slot`, async t => {
    const { store, config, haltFile, dir, keep, clock } = engineFor(t);
    const journal = keep(openJournal(join(dir, 'journal.sqlite')));
    const broker = recordingBroker();
    const engine = createRiskEngine({ config, store, haltFile, now: () => clock.now });
    await sendUnfilledBuys(engine, journal, broker, 19);
    const other = keep(new DatabaseSync(join(dir, 'risk.sqlite')));
    other.exec('PRAGMA busy_timeout = 0');
    const otherWrites: string[] = [];
    const racing: RiskStore = { ...store, ordersApprovedOn: day => {
      const count = store.ordersApprovedOn(day);
      try {
        other.prepare("INSERT INTO risk_events (at, day, kind, gate, gate_name, limit_name, symbol, before_cents, after_cents) VALUES (?, ?, 'approve', 8, 'order shape', 'buy', 'MSFT', 10000, 10000)")
          .run(clock.now.toISOString(), day);
        otherWrites.push('approved');
      } catch (error) { otherWrites.push((error as Error).message); }
      return count;
    } };
    const first = createRiskEngine({ config, store: racing, haltFile, now: () => clock.now });
    const placed = kind === 'buy' ? (await first.placeBuy(journal, broker, { ...AAPL_BUY, notionalCents: 10_000 }, inputs())).intent
      : (await first.placeClose(journal, broker, heldPosition(0), OPEN_MARKET(2001))).intent;
    assert.equal(placed?.state, 'accepted');
    assert.equal(otherWrites.length, 1);
    assert.match(otherWrites[0], /database is locked/);
    const second = createRiskEngine({ config, store: keep(openRiskStore(join(dir, 'risk.sqlite'))), haltFile, now: () => clock.now });
    assert.equal((await second.placeClose(journal, broker, heldPosition(5), OPEN_MARKET(2006))).approved, false);
    assert.equal(store.ordersApprovedOn('2026-12-04'), 20);
    assert.equal(broker.sent.length, 20);
  });
}

// Two writers on their own threads share one store and journal with one slot left. Each waits after
// reading the day's count for the other to have read it, so only admission that holds the store from
// count to approval lets exactly one order reach the broker.
const LAST_SLOT_WORKER = new URL('./last-slot-worker.ts', import.meta.url);
for (const kind of ['buy', 'close'] as const) {
  test(`Spec daily count: two writers placing a ${kind} at the same moment for the last slot send one order between them, 20 in all`, async t => {
    const { store, config, haltFile, dir, keep, clock } = engineFor(t);
    const journal = keep(openJournal(join(dir, 'journal.sqlite')));
    const broker = recordingBroker();
    await sendUnfilledBuys(createRiskEngine({ config, store, haltFile, now: () => clock.now }), journal, broker, 19);
    const shared = new SharedArrayBuffer(8);
    const flags = new Int32Array(shared);
    // Each worker is registered the moment it is created and a failure or early exit of any one
    // rejects `failed`, so whatever goes wrong, including the second launch throwing, both workers
    // are stopped and release the database files before the scratch folder is removed.
    const workers: Worker[] = [];
    const messages: Promise<unknown>[][] = [];
    const answered = new Set<Worker>();
    let fail!: (error: Error) => void;
    const failed = new Promise<never>((_, reject) => { fail = reject; });
    // Stopping the workers makes them exit, which rejects `failed` after nothing awaits it any more.
    failed.catch(() => {});
    let done: { state: string; sent: string[] }[];
    try {
      for (const who of [0, 1] as const) {
        const worker = new Worker(LAST_SLOT_WORKER, { workerData: { dir, kind, who, shared, meetMs: 300 } });
        workers.push(worker);
        const waiting: ((message: unknown) => void)[] = [];
        messages.push([0, 1].map(() => new Promise(resolve => waiting.push(resolve))));
        worker.once('error', fail);
        worker.once('exit', () => { if (!answered.has(worker)) fail(new Error('worker exited before its result')); });
        worker.on('message', message => { if (message !== 'ready') answered.add(worker); waiting.shift()?.(message); });
      }
      await Promise.race([Promise.all(messages.map(seen => seen[0])), failed]);
      Atomics.store(flags, 1, 1); Atomics.notify(flags, 1);
      done = await Promise.race([Promise.all(messages.map(seen => seen[1])), failed]) as { state: string; sent: string[] }[];
    } finally {
      await Promise.all(workers.map(worker => worker.terminate()));
    }
    const states = done.map(result => result.state).sort();
    assert.equal(states[0], 'accepted');
    assert.equal(states[1], 'blocked 8: 20 orders approved today, the most is 20');
    assert.equal(store.ordersApprovedOn('2026-12-04'), 20);
    assert.equal(broker.sent.length + done.flatMap(result => result.sent).length, 20);
  });
}

// Both processes read the same account snapshot. The second sends its MSFT buy after the first's
// AAPL buy is admitted and before the first's order is saved in the journal, so only the first's
// reservation in the shared store can show it.
const ADMISSIONS: [string, (snapshot: CheckInputs['account']) => void, { blocked: string } | { clampedTo: number }][] = [
  ['the last of 8 position slots', snapshot => { snapshot.positions = Array.from({ length: 7 }, (_, i) => heldPosition(i)); }, { blocked: '6: 8 positions open, the most is 8' }],
  // US$5,000 cash less the first buy's US$4,000 leaves US$1,000.
  ['the cash left', snapshot => { snapshot.cashCents = 500_000; }, { clampedTo: 100_000 }],
  // US$46,000 held plus the first buy's US$4,000 is the US$50,000 gross cap on US$100,000.
  ['the gross headroom', snapshot => { snapshot.positions = [{ ...heldPosition(0), valueCents: 4_600_000 }]; }, { blocked: '6: Gross exposure is at 50% of equity' }],
];

for (const [name, change, expected] of ADMISSIONS) {
  test(`Spec size caps: a buy admitted by one process holds ${name} against another process sharing the store before its order is saved`, async t => {
    const { engine, config, haltFile, dir, keep, clock } = engineFor(t);
    const otherEngine = createRiskEngine({ config, store: keep(openRiskStore(join(dir, 'risk.sqlite'))), haltFile, now: () => clock.now });
    const journal = keep(openJournal(join(dir, 'journal.sqlite')));
    const otherJournal = keep(openJournal(join(dir, 'journal.sqlite')));
    const broker = recordingBroker();
    const snapshot = account();
    change(snapshot);
    // A third connection tries to start a write while the first process reads the journal.
    const probe = keep(new DatabaseSync(join(dir, 'risk.sqlite')));
    probe.exec('PRAGMA busy_timeout = 0');
    const probes: string[] = [];
    let other: Awaited<ReturnType<RiskEngine['placeBuy']>> | null = null;
    const first: Pick<Journal, 'openExposure' | 'submitOpen' | 'tradeHistory'> = {
      tradeHistory: since => journal.tradeHistory(since),
      openExposure: () => {
        try { probe.exec('BEGIN IMMEDIATE'); probe.exec('ROLLBACK'); probes.push('began'); } catch (error) { probes.push((error as Error).message); }
        return journal.openExposure();
      },
      submitOpen: async (sender, order) => {
        other = await otherEngine.placeBuy(otherJournal, broker, MSFT_BUY, msftInputs(snapshot));
        return journal.submitOpen(sender, order);
      },
    };
    const placed = await engine.placeBuy(first, broker, AAPL_BUY, { account: snapshot, stock: inputs().stock, plan: inputs().plan });
    assert.equal(placed.intent?.state, 'accepted');
    assert.equal(probes.length, 1);
    assert.match(probes[0], /database is locked/);
    const second = other as Awaited<ReturnType<RiskEngine['placeBuy']>> | null;
    if ('blocked' in expected) {
      assert.equal(blockedAt(second!.verdict), expected.blocked);
      assert.deepEqual(broker.sent, ['open AAPL']);
    } else {
      assert.deepEqual(second!.verdict.clamps.map(clamp => [clamp.gate, clamp.beforeCents, clamp.afterCents]), [[8, 400_000, expected.clampedTo]]);
      assert.deepEqual(broker.sent, ['open MSFT', 'open AAPL']);
    }
  });
}

test('Spec size caps: a buy the journal refuses before writing it gives back the cash it held, so the next buy gets it', async t => {
  const { engine, dir, keep } = engineFor(t);
  const journal = keep(openJournal(join(dir, 'journal.sqlite')));
  const broker = recordingBroker();
  const snapshot = account();
  snapshot.cashCents = 500_000;
  const refusing: Pick<Journal, 'openExposure' | 'submitOpen' | 'tradeHistory'> = {
    tradeHistory: since => journal.tradeHistory(since),
    openExposure: () => journal.openExposure(),
    submitOpen: async () => { throw new NotSentError('An unresolved intent already covers the stock'); },
  };
  await assert.rejects(engine.placeBuy(refusing, broker, AAPL_BUY, { account: snapshot, stock: inputs().stock, plan: inputs().plan }), NotSentError);
  // US$5,000 cash is all free again, so the US$4,000 MSFT buy is not cut to the US$1,000 left
  // after the refused AAPL buy.
  const placed = await engine.placeBuy(journal, broker, MSFT_BUY, msftInputs(snapshot));
  assert.deepEqual(placed.verdict.clamps, []);
  assert.deepEqual(broker.sent, ['open MSFT']);
});

test('Spec loss rules: a 2% day loss pauses buys until the next London day', t => {
  const { engine, clock } = engineFor(t);
  clock.now = new Date('2026-12-04T08:00:00Z');
  engine.markEquity({ ...account(), at: '2026-12-04T07:59:40Z' });
  clock.now = NOW;
  const input = inputs();
  input.account.equityCents = 9_800_000;
  assert.equal(blockedAt(engine.check(AAPL_BUY, input)), '7: Buys paused after a 2% day loss until the next day');
  input.account.equityCents = 9_900_000;
  assert.equal(blockedAt(engine.check(AAPL_BUY, input)), '7: Buys paused after a 2% day loss until the next day');
  clock.now = new Date('2026-12-05T00:00:30Z');
  input.plan!.date = '2026-12-05';
  input.stock.quote!.at = '2026-12-05T00:00:10Z';
  input.stock.chartScreenedAt = '2026-12-04T23:58:00Z';
  input.account.at = '2026-12-05T00:00:20Z';
  assert.equal(engine.check(AAPL_BUY, input).approved, true);
});

// Inputs for a check at the given moment of 4 December: a quote 10 s and a Jev chart check 2 min
// before it, both inside Gate 3's and Gate 5's age limits.
function checkedAt(clock: { now: Date }, iso: string) {
  clock.now = new Date(iso);
  const input = inputs();
  input.stock.quote!.at = new Date(clock.now.getTime() - 10_000).toISOString();
  input.stock.chartScreenedAt = new Date(clock.now.getTime() - 120_000).toISOString();
  return input;
}

// Inputs for a check at 15:00 London time on another day, with that day's plan and a fresh quote.
function onDay(clock: { now: Date }, day: string, equityCents: number) {
  clock.now = new Date(`${day}T15:00:00Z`);
  const input = inputs();
  input.plan!.date = day;
  input.stock.quote!.at = `${day}T14:59:50Z`;
  input.account.at = `${day}T14:59:40Z`;
  input.stock.chartScreenedAt = `${day}T14:57:00Z`;
  input.account.equityCents = equityCents;
  input.account.positions = [{ positionId: 3384520391, instrument: etoro(1004), symbol: 'MSFT', valueCents: 70_000 }];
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
  const position = { positionId: 3384520391, instrument: etoro(1004), symbol: 'MSFT', valueCents: 70_000 };
  const market = { instrument: etoro(1004), exchangeOpen: true, currentlyTradable: true };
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
  assert.deepEqual(placed.intent?.payload as OpenOrder, { symbol: 'AAPL', instrument: etoro(1001), units: 16.771488, limitRate: 238.5, stopLossRate: 233.73, takeProfitRate: 248.04 });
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
  const position = { positionId: 3384520391, instrument: etoro(1004), symbol: 'MSFT', valueCents: 70_000 };
  assert.deepEqual(engine.checkClose(position, { instrument: etoro(1004), exchangeOpen: false, currentlyTradable: true }), { approved: false, gate: 2, reason: 'Exchange closed' });
  assert.deepEqual(engine.checkClose(position, { instrument: etoro(1004), exchangeOpen: true, currentlyTradable: true }), { approved: true });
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

test('Spec spend cap: reservations not yet settled count in full, so together they cannot pass US$3', t => {
  const { store, config, clock } = engineFor(t);
  const spend = createSpendCap({ config, store, now: () => clock.now });
  const granted = Array.from({ length: 5 }, (_, i) => spend.reservePlanningCall(700_000, `call ${i}`)).map(call => call.allowed);
  // 4 x US$0.70 = US$2.80; a fifth would make US$3.50.
  assert.deepEqual(granted, [true, true, true, true, false]);
  assert.equal(spend.spentToday(), 2_800_000);
  assert.equal(spend.reservePlanningCall(200_001, 'analyst').allowed, false);
});

test('Spec spend cap: a charge larger than its reservation is recorded in full and reported, and once the day passes US$3 no call is reserved', t => {
  const { store, config, clock } = engineFor(t);
  const spend = createSpendCap({ config, store, now: () => clock.now });
  spend.record(2_800_000, 'portfolio manager');
  const call = spend.reservePlanningCall(100_000, 'analyst');
  assert.equal(call.allowed, true);
  // US$2.80 + US$0.25 = US$3.05, US$0.15 over the US$0.10 reserved.
  assert.deepEqual(spend.settle(call.reservationId!, 250_000), { chargedMicros: 250_000, overReservationMicros: 150_000, dayMicros: 3_050_000, overCap: true });
  assert.equal(spend.spentToday(), 3_050_000);
  assert.equal(spend.reservePlanningCall(1, 'analyst').allowed, false);
});

// Another process holds the ledger with a reservation of its own when this one asks. The ask must
// read the day's total only once it holds the ledger itself, so it sees that reservation.
const HOLD_LEDGER = `
const { workerData, parentPort } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(workerData.path);
db.exec('BEGIN IMMEDIATE');
db.prepare("INSERT INTO ai_spend (at, day, micros, purpose, state) VALUES (?, ?, 100000, 'research manager', 'reserved')").run(workerData.at, workerData.day);
parentPort.postMessage('held');
setTimeout(() => { db.exec('COMMIT'); db.close(); }, 300);
`;

test('Spec spend cap: a reservation asked for while another process holds the ledger counts that process\'s reservation', async t => {
  const { store, config, dir, clock } = engineFor(t);
  const spend = createSpendCap({ config, store, now: () => clock.now });
  spend.record(2_900_000, 'portfolio manager');
  const worker = new Worker(HOLD_LEDGER, { eval: true, workerData: { path: join(dir, 'risk.sqlite'), at: NOW.toISOString(), day: '2026-12-04' } });
  const exited = once(worker, 'exit');
  await once(worker, 'message');
  const call = spend.reservePlanningCall(100_000, 'analyst');
  await exited;
  // US$2.90 + the other process's US$0.10 leaves nothing for another US$0.10.
  assert.equal(call.allowed, false);
  assert.equal(spend.spentToday(), 3_000_000);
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
  const position = { positionId: 3384520391, instrument: etoro(1004), symbol: 'MSFT', valueCents: 70_000 };
  const closed = await engine.placeClose(journal, broker, position, { instrument: etoro(1004), exchangeOpen: true, currentlyTradable: true });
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

test('Spec unreadable saved state: a day saved without its starting equity, or a day that does not exist, blocks every buy', t => {
  const { engine, store } = engineFor(t);
  store.set('loss.day', '2026-12-04');
  assert.equal(blockedAt(engine.check(AAPL_BUY, inputs())), '0: Engine error: Saved loss.day and loss.dayStart do not match');
  store.set('loss.dayStart', 10_000_000);
  store.set('loss.pausedDay', '2026-02-30');
  assert.equal(blockedAt(engine.check(AAPL_BUY, inputs())), '0: Engine error: Saved loss.pausedDay cannot be read');
});

test('Spec unreadable saved state: a day and its starting equity saved with no peak block every buy, while a readable halt still exempts a close', async t => {
  const { engine, store, dir, keep } = engineFor(t);
  store.set('loss.day', '2026-12-04');
  store.set('loss.dayStart', 9_000_000);
  assert.equal(blockedAt(engine.check(AAPL_BUY, inputs())), '0: Engine error: Saved loss.day has no saved peak');
  store.set('loss.halted', true);
  const journal = keep(openJournal(join(dir, 'journal.sqlite')));
  const broker = recordingBroker();
  assert.equal((await engine.placeClose(journal, broker, heldPosition(0), OPEN_MARKET(2001))).approved, true);
  assert.equal(store.events(1)[0].limit, 'forced close');
  assert.deepEqual(broker.sent, ['close 3384520391']);
});

test('Spec unreadable saved state: a fresh store, and one restarted before any equity was marked, still approve', t => {
  const { engine } = engineFor(t);
  assert.equal(engine.check(AAPL_BUY, inputs()).approved, true);
  const restarted = engineFor(t);
  restarted.engine.restart(10_000_000);
  assert.equal(restarted.engine.check(AAPL_BUY, inputs()).approved, true);
});

test('Spec daily count: a readable halt exempts a close at the limit even when other saved loss state cannot be read; an unreadable halt does not', async t => {
  const { engine, store, dir, keep } = engineFor(t);
  const journal = keep(openJournal(join(dir, 'journal.sqlite')));
  const broker = recordingBroker();
  await sendUnfilledBuys(engine, journal, broker, 20);
  store.set('loss.halted', true);
  store.set('loss.peak', -1);
  assert.equal((await engine.placeClose(journal, broker, heldPosition(0), OPEN_MARKET(2001))).approved, true);
  assert.deepEqual([store.events(1)[0].gate, store.events(1)[0].limit], [7, 'forced close']);
  store.set('loss.halted', 'yes');
  assert.equal(blockedAt(await engine.placeClose(journal, broker, heldPosition(1), OPEN_MARKET(2002))), '8: 20 orders approved today, the most is 20');
  assert.equal(broker.sent.length, 21);
});

// A transport whose single trading slot a first write has already used, so the next order waits
// for the request budget after the engine has approved it. waitThenEngage resolves once the order
// is waiting, runs engage, and lets the wait end.
async function budgetQueue(clock = manualClock()) {
  // eToro answers an open with orderId and a close with orderForClose.orderID.
  const { request, sent } = scriptedRequest(() => ({ status: 200, body: '{"orderId":13902598,"orderForClose":{"orderID":13902599}}' }));
  const send = createTransport({ request, clock, limits: { trading: 1, data: 60 } });
  const credentials = { app: 'example-public-key', user: 'example-demo-write-key' };
  await send({ ...routes.eligibility(), credentials, body: {} });
  const broker = createEtoroBroker({ send, vault: { read: async () => credentials, write: async () => credentials } });
  const waitThenEngage = async (engage: () => void, waitMs = 60_000) => {
    while (clock.sleeping === 0) await new Promise(resolve => setImmediate(resolve));
    engage();
    clock.advance(waitMs);
  };
  return { broker, sent, waitThenEngage };
}

test('Spec loss rules: a buy waiting for the request budget when a day-loss pause or a drawdown halt is recorded, or the loss state becomes unreadable, is not sent; a close during the halt still is', { timeout: 5_000 }, async t => {
  const STOPS: [string, (engine: RiskEngine, store: RiskStore) => void, RegExp][] = [
    ['2% day loss', engine => engine.markEquity({ ...account(), at: '2026-12-04T14:59:50Z', equityCents: 9_800_000 }), /^Buys paused after a 2% day loss/],
    ['10% drawdown', engine => engine.markEquity({ ...account(), at: '2026-12-04T14:59:50Z', equityCents: 9_000_000 }), /^Halted after a 10% drawdown/],
    ['unreadable loss state', (_, store) => store.set('loss.peak', -1), /^Saved loss state cannot be read/],
    ['latest equity removed', (_, store) => { store.clear('loss.last'); store.clear('loss.lastAt'); }, /^Saved loss state cannot be read/],
  ];
  for (const [name, stop, reason] of STOPS) {
    const { engine, store, dir, keep } = engineFor(t);
    const journal = keep(openJournal(join(dir, 'journal.sqlite')));
    engine.markEquity(account());
    const { broker, sent, waitThenEngage } = await budgetQueue();
    const placing = engine.placeBuy(journal, broker, AAPL_BUY, inputs());
    await waitThenEngage(() => stop(engine, store));
    const placed = await placing;
    assert.equal(placed.verdict.approved, true, name);
    assert.equal(placed.intent?.state, 'refused', name);
    assert.match(placed.intent?.detail ?? '', reason, name);
    assert.equal(sent.length, 1, name);
    if (name !== '10% drawdown') continue;
    const closing = engine.placeClose(journal, broker, heldPosition(0), OPEN_MARKET(2001));
    await waitThenEngage(() => undefined);
    assert.equal((await closing).intent?.state, 'accepted');
    assert.equal(sent.length, 2);
  }
});

// An engine and a transport on one clock, so the minute an order waits for the request budget
// passes for the engine too.
async function sharedClock(t: Parameters<typeof engineFor>[0], start: string) {
  const time = manualClock(Date.parse(start));
  const made = engineFor(t, { get now() { return new Date(time.now()); } });
  return { ...made, time, journal: made.keep(openJournal(join(made.dir, 'journal.sqlite'), () => new Date(time.now()))), ...(await budgetQueue(time)) };
}

const sentTo = (sent: { url: URL }[]) => sent.slice(1).map(item => item.url.pathname);

test('Spec quote age: a buy approved with a 30 s old quote that then waits a minute for the request budget is not sent, and gives its slot back', { timeout: 5_000 }, async t => {
  const { engine, store, journal, broker, sent, waitThenEngage } = await sharedClock(t, '2026-12-04T15:00:00Z');
  const placing = engine.placeBuy(journal, broker, AAPL_BUY, inputs());
  await waitThenEngage(() => undefined);
  const placed = await placing;
  assert.equal(placed.verdict.approved, true);
  assert.equal(placed.intent?.state, 'refused');
  // The quote from 14:59:30 is 90 s old at 15:01:00.
  assert.equal(placed.intent?.detail, 'Quote is 90 s old at the write');
  assert.deepEqual(sentTo(sent), []);
  assert.equal(store.ordersApprovedOn('2026-12-04'), 0);
});

// Equity peaked at US$100,000 the day before and the day starts at US$96,000, a 4% drawdown.
// US$94,900 during the wait is 5.1% under the peak but 1.15% under the day's start, so it halves
// sizes without pausing buys.
for (const [name, approvedAt, during, expected] of [
  ['a buy approved at full size is not sent', 9_600_000, 9_490_000, 'refused'],
  ['a buy already halved is still sent', 9_490_000, 9_480_000, 'accepted'],
] as const) {
  test(`Spec loss rules: when a 5% drawdown is recorded while a buy waits for the request budget, ${name}`, { timeout: 5_000 }, async t => {
    // The budget's last trading request was at 14:59:10, so a buy at 15:00:00 waits 10 s.
    const { engine, journal, broker, sent, waitThenEngage, time } = await sharedClock(t, '2026-12-04T14:59:10Z');
    time.advance(50_000);
    engine.markEquity({ ...account(), at: '2026-12-03T15:00:00Z', equityCents: 10_000_000 });
    engine.markEquity({ ...account(), at: '2026-12-04T08:00:00Z', equityCents: 9_600_000 });
    const input = inputs();
    input.account.equityCents = approvedAt;
    const placing = engine.placeBuy(journal, broker, AAPL_BUY, input);
    await waitThenEngage(() => engine.markEquity({ ...account(), at: '2026-12-04T14:59:55Z', equityCents: during }), 10_000);
    const placed = await placing;
    assert.equal(placed.verdict.approved, true);
    assert.equal(placed.verdict.clamps.some(clamp => clamp.gate === 7), approvedAt < 9_500_000);
    assert.equal(placed.intent?.state, expected);
    if (expected === 'refused') assert.equal(placed.intent?.detail, 'A 5% drawdown now halves sizes; the buy needs a fresh check');
    assert.equal(sentTo(sent).length, expected === 'refused' ? 0 : 1);
  });
}

test('Spec loss rules: a portfolio reading older than the latest one cannot undo a 5% drawdown recorded while a full-size buy waits', { timeout: 5_000 }, async t => {
  const { engine, journal, broker, sent, waitThenEngage, time } = await sharedClock(t, '2026-12-04T14:59:10Z');
  time.advance(50_000);
  engine.markEquity({ ...account(), at: '2026-12-03T15:00:00Z', equityCents: 10_000_000 });
  engine.markEquity({ ...account(), at: '2026-12-04T08:00:00Z', equityCents: 9_600_000 });
  const stale = () => { const input = inputs(); input.account.equityCents = 9_600_000; return input; };
  const placing = engine.placeBuy(journal, broker, AAPL_BUY, stale());
  const seen: { staleCheck?: ReturnType<RiskEngine['check']> } = {};
  await waitThenEngage(() => {
    // A reading taken at 14:59:55 shows US$94,900, 5.1% under the peak; then a check arrives with
    // the snapshot read at 14:59:40, still at US$96,000.
    engine.markEquity({ ...account(), at: '2026-12-04T14:59:55Z', equityCents: 9_490_000 });
    seen.staleCheck = engine.check({ ...MSFT_BUY, notionalCents: 400_000 }, { ...msftInputs(stale().account), pending: [] });
  }, 10_000);
  const placed = await placing;
  assert.equal(placed.verdict.clamps.length, 0);
  assert.equal(placed.intent?.state, 'refused');
  assert.equal(placed.intent?.detail, 'A 5% drawdown now halves sizes; the buy needs a fresh check');
  assert.deepEqual(seen.staleCheck!.clamps.map(clamp => [clamp.gate, clamp.beforeCents, clamp.afterCents]), [[7, 400_000, 200_000]]);
  assert.deepEqual(sentTo(sent), []);
});

// Two saved loss states that each halve sizes: US$90,000 against a US$95,000 drawdown peak, then
// US$94,500 against a US$100,000 one. A second connection commits the second while the buy's
// guard reads the first; read key by key, the old peak with the new equity is a 0.5% drawdown.
test('Spec loss rules: a buy waiting for the request budget reads the loss state as one save, so a second connection saving another state that halves sizes mid-read never lets the full-size buy through', { timeout: 5_000 }, async t => {
  const { store, dir, config, haltFile, clock, keep, journal, broker, sent, waitThenEngage, time } = await sharedClock(t, '2026-12-04T14:59:10Z');
  // A 10% day-loss pause, so neither state pauses buys and only the halving can stop the buy.
  const wide = { ...config, dayLossPausePct: 10 };
  const engine = createRiskEngine({ config: wide, store, haltFile, now: () => clock.now });
  const other = createRiskEngine({ config: wide, store: keep(openRiskStore(join(dir, 'risk.sqlite'))), haltFile, now: () => clock.now });
  time.advance(50_000);
  engine.markEquity(reading('2026-12-03T15:00:00Z', 9_500_000));
  engine.markEquity(reading('2026-12-04T08:00:00Z', 9_500_000));
  const input = inputs();
  input.account.equityCents = 9_500_000;
  const placing = engine.placeBuy(journal, broker, AAPL_BUY, input);
  const statement = StatementSync.prototype as unknown as Record<'get' | 'all', (this: StatementSync, ...args: unknown[]) => unknown>;
  const plain = { get: statement.get, all: statement.all };
  t.after(() => Object.assign(statement, plain));
  let armed = false;
  let committed = false;
  const commitOther = () => {
    armed = false;
    other.markEquity(reading('2026-12-04T14:59:55Z', 9_450_000));
    committed = true;
  };
  statement.get = function (...args) { const row = plain.get.apply(this, args); if (armed && args[0] === 'loss.drawdownPeak') commitOther(); return row; };
  statement.all = function (...args) { const rows = plain.all.apply(this, args); if (armed && this.sourceSQL.includes("'loss.%'")) commitOther(); return rows; };
  await waitThenEngage(() => {
    engine.markEquity(reading('2026-12-04T14:59:50Z', 10_000_000));
    engine.markEquity(reading('2026-12-04T14:59:50Z', 9_000_000));
    assert.deepEqual([store.lossState().drawdownPeakCents, store.lossState().lastCents], [9_500_000, 9_000_000]);
    armed = true;
  }, 10_000);
  const placed = await placing;
  assert.equal(committed, true);
  assert.deepEqual([store.lossState().drawdownPeakCents, store.lossState().lastCents], [10_000_000, 9_450_000]);
  assert.equal(placed.verdict.clamps.length, 0);
  assert.equal(placed.intent?.state, 'refused');
  assert.equal(placed.intent?.detail, 'A 5% drawdown now halves sizes; the buy needs a fresh check');
  assert.deepEqual(sentTo(sent), []);
});

const reading = (at: string, equityCents: number) => ({ ...account(), at, equityCents });

test('Spec loss rules: a snapshot read before London midnight that arrives after it does not set the new day\'s start, so a 2% fall from that day\'s first reading still pauses buys', t => {
  const clock = { now: new Date('2026-12-04T15:00:05Z') };
  const { engine } = engineFor(t, clock);
  engine.markEquity(reading('2026-12-04T15:00:00Z', 10_000_000));
  clock.now = new Date('2026-12-05T00:05:00Z');
  // Read a minute before midnight, it arrives after; the first reading of 5 December follows it.
  engine.markEquity(reading('2026-12-04T23:59:00Z', 9_600_000));
  engine.markEquity(reading('2026-12-05T00:01:00Z', 9_900_000));
  // US$96,500 is 2.53% under the day's first reading of US$99,000 and 3.5% under the peak.
  const input = inputs();
  input.account = reading('2026-12-05T00:04:10Z', 9_650_000);
  input.plan!.date = '2026-12-05';
  input.stock.quote!.at = '2026-12-05T00:04:50Z';
  input.stock.chartScreenedAt = '2026-12-05T00:02:00Z';
  assert.equal(blockedAt(engine.check(AAPL_BUY, input)), '7: Buys paused after a 2% day loss until the next day');
});

test('Spec loss rules: a delayed reading that raises the peak to show a 10% drawdown halts, and a halved buy waiting for the request budget is not sent', { timeout: 5_000 }, async t => {
  const { engine, store, journal, broker, sent, waitThenEngage, time } = await sharedClock(t, '2026-12-04T14:59:10Z');
  time.advance(50_000);
  engine.markEquity(reading('2026-12-04T08:00:00Z', 9_100_000));
  engine.markEquity(reading('2026-12-04T10:00:00Z', 9_600_000));
  // US$90,000 is 6.25% under the US$96,000 peak and 1.1% under the day's start: halving only.
  const input = inputs();
  input.account = reading('2026-12-04T14:59:40Z', 9_000_000);
  const placing = engine.placeBuy(journal, broker, AAPL_BUY, input);
  // A reading of US$100,000 taken at noon arrives late; the latest US$90,000 is 10% under it.
  await waitThenEngage(() => engine.markEquity(reading('2026-12-04T12:00:00Z', 10_000_000)), 10_000);
  const placed = await placing;
  assert.deepEqual(placed.verdict.clamps.map(clamp => [clamp.gate, clamp.beforeCents, clamp.afterCents]), [[7, 400_000, 200_000]]);
  assert.equal(placed.intent?.state, 'refused');
  assert.equal(placed.intent?.detail, 'Halted after a 10% drawdown until restarted');
  assert.equal(store.lossHalted(), true);
  assert.deepEqual(sentTo(sent), []);
});

test('Spec loss rules: a reading taken before a restart that arrives after it does not bring back the old peak, and the same-day 2% pause still holds', t => {
  const { engine, store, clock } = engineFor(t);
  engine.markEquity(reading('2026-12-04T08:00:00Z', 10_000_000));
  engine.markEquity(reading('2026-12-04T14:00:00Z', 9_000_000));
  assert.equal(store.lossHalted(), true);
  engine.restart(9_000_000);
  clock.now = new Date('2026-12-04T15:03:00Z');
  engine.markEquity(reading('2026-12-04T15:01:00Z', 9_050_000));
  // The US$100,000 reading was taken at 13:00, before the restart, so it is no reference for the
  // US$90,500 read after it: 9.5% under that old peak must not halve sizes.
  assert.equal(engine.markEquity(reading('2026-12-04T13:00:00Z', 10_000_000)).drawdownBps, 0);
  const input = inputs();
  input.account = reading('2026-12-04T15:02:10Z', 9_000_000);
  input.stock.quote!.at = '2026-12-04T15:02:50Z';
  input.stock.chartScreenedAt = '2026-12-04T15:01:00Z';
  assert.equal(blockedAt(engine.check(AAPL_BUY, input)), '7: Buys paused after a 2% day loss until the next day');
  assert.equal(store.lossHalted(), false);
  assert.equal(store.lossState().peakCents, 9_050_000);
});

test('Spec loss rules: the day starts at its earliest reading by read time, so a buy waiting for the request budget when an earlier, higher reading arrives is paused, and so is the next check', { timeout: 5_000 }, async t => {
  const { engine, journal, broker, sent, waitThenEngage, time } = await sharedClock(t, '2026-12-04T14:59:10Z');
  time.advance(50_000);
  engine.markEquity(reading('2026-12-04T10:00:00Z', 9_650_000));
  const input = inputs();
  input.account = reading('2026-12-04T14:59:40Z', 9_650_000);
  const placing = engine.placeBuy(journal, broker, AAPL_BUY, input);
  // Read at 09:00 and arriving last, US$99,000 is the day's first reading; US$96,500 is 2.53% under it.
  await waitThenEngage(() => engine.markEquity(reading('2026-12-04T09:00:00Z', 9_900_000)), 10_000);
  const placed = await placing;
  assert.equal(placed.verdict.approved, true);
  assert.equal(placed.intent?.state, 'refused');
  assert.equal(placed.intent?.detail, 'Buys paused after a 2% day loss until the next day');
  assert.deepEqual(sentTo(sent), []);
  const next = inputs();
  next.account = reading('2026-12-04T15:00:05Z', 9_650_000);
  next.stock.quote!.at = '2026-12-04T15:00:08Z';
  assert.equal(blockedAt(engine.check(AAPL_BUY, next)), '7: Buys paused after a 2% day loss until the next day');
});

test('Spec loss rules: a low reading that arrives after a later, higher peak is judged against the readings before it, so a rise does not halt', t => {
  const { engine, store } = engineFor(t);
  engine.markEquity(reading('2026-12-04T08:00:00Z', 9_500_000));
  engine.markEquity(reading('2026-12-04T11:00:00Z', 10_000_000));
  // US$90,000 at 10:00 is 5.3% under the US$95,000 read before it; the US$100,000 came after it.
  engine.markEquity(reading('2026-12-04T10:00:00Z', 9_000_000));
  assert.equal(store.lossHalted(), false);
});

test('Spec loss rules: a peak that arrives after the trough and recovery read later still halts on that trough', t => {
  const { engine, store } = engineFor(t);
  engine.markEquity(reading('2026-12-04T09:30:00Z', 9_000_000));
  engine.markEquity(reading('2026-12-04T10:00:00Z', 9_900_000));
  // US$100,000 read at 09:00 arrives last; the US$90,000 read at 09:30 is 10% under it.
  engine.markEquity(reading('2026-12-04T09:00:00Z', 10_000_000));
  assert.equal(store.lossHalted(), true);
});

test('Spec loss rules: when an older reading reveals a halt, no close list comes from its stale positions until a fresh portfolio is read', t => {
  const { engine } = engineFor(t);
  const held = [heldPosition(0), heldPosition(1)];
  engine.markEquity({ ...reading('2026-12-04T08:00:00Z', 9_100_000), positions: [] });
  engine.markEquity({ ...reading('2026-12-04T14:00:00Z', 9_000_000), positions: held });
  // Read at noon with one position, US$100,000 arrives last; the latest US$90,000 is 10% under it.
  const revealed = engine.markEquity({ ...reading('2026-12-04T12:00:00Z', 10_000_000), positions: held.slice(0, 1) });
  assert.equal(revealed.halted, true);
  assert.deepEqual(revealed.closeAll, []);
  assert.equal(revealed.refreshPortfolio, true);
  const fresh = engine.markEquity({ ...reading('2026-12-04T14:05:00Z', 9_050_000), positions: held });
  assert.deepEqual(fresh.closeAll.map(position => position.positionId), held.map(position => position.positionId));
  assert.equal(fresh.refreshPortfolio, false);
});

test('Spec loss rules: a pause from a provisional day start is lifted when an earlier reading shows the day lost no 2%, and the same readings in order never pause', t => {
  for (const order of ['delayed', 'in order'] as const) {
    const { engine, store } = engineFor(t);
    const readings = [reading('2026-12-04T09:00:00Z', 10_000_000), reading('2026-12-04T10:00:00Z', 9_750_000)];
    // US$97,500 is 2.5% under US$100,000 but over the US$90,000 read at 08:00, the day's real start.
    const early = reading('2026-12-04T08:00:00Z', 9_000_000);
    for (const item of order === 'delayed' ? [...readings, early] : [early, ...readings]) engine.markEquity(item);
    assert.equal(store.lossState().pausedDay, null, order);
    const input = inputs();
    input.account = reading('2026-12-04T14:59:40Z', 9_750_000);
    assert.equal(engine.check(AAPL_BUY, input).approved, true, order);
  }
});

test('Spec loss rules: two different equities read at the same time cannot be ordered, so neither halts on the other nor gives the close list', t => {
  for (const [first, second] of [[9_000_000, 10_000_000], [10_000_000, 9_000_000]]) {
    const { engine, store } = engineFor(t);
    engine.markEquity(reading('2026-12-04T14:00:00Z', first));
    engine.markEquity(reading('2026-12-04T14:00:00Z', second));
    assert.equal(store.lossHalted(), false, `${first} then ${second}`);
  }
  const { engine } = engineFor(t);
  engine.markEquity(reading('2026-12-04T08:00:00Z', 10_000_000));
  assert.equal(engine.markEquity({ ...reading('2026-12-04T14:00:00Z', 9_000_000), positions: [heldPosition(0)] }).closeAll.length, 1);
  const tied = engine.markEquity({ ...reading('2026-12-04T14:00:00Z', 8_900_000), positions: [heldPosition(1)] });
  assert.equal(tied.halted, true);
  assert.deepEqual(tied.closeAll, []);
  assert.equal(tied.refreshPortfolio, true);
  // Neither the first snapshot replayed nor one with the same equity and other holdings lists
  // positions again; a strictly later portfolio does.
  for (const positions of [[heldPosition(0)], [heldPosition(0), heldPosition(1)]]) {
    const replayed = engine.markEquity({ ...reading('2026-12-04T14:00:00Z', 9_000_000), positions });
    assert.deepEqual(replayed.closeAll, [], `${positions.length} positions`);
    assert.equal(replayed.refreshPortfolio, true, `${positions.length} positions`);
  }
  const fresh = engine.markEquity({ ...reading('2026-12-04T14:05:00Z', 8_900_000), positions: [heldPosition(0), heldPosition(1)] });
  assert.equal(fresh.closeAll.length, 2);
});

test('Spec loss rules: two different equities read at the same time give the same buy decision in either arrival order, and a strictly later reading decides afresh', t => {
  for (const order of [[10_000_000, 9_400_000], [9_400_000, 10_000_000]]) {
    const { engine, store, clock } = engineFor(t, { now: new Date('2026-12-04T08:00:20Z') });
    engine.markEquity(reading('2026-12-03T15:00:00Z', 10_000_000));
    // The day's opening read twice at 08:00: US$94,000 is 6% under the US$100,000 peak of the day before.
    for (const equity of order) engine.markEquity(reading('2026-12-04T08:00:00Z', equity));
    const input = checkedAt(clock, '2026-12-04T08:00:20Z');
    input.account = reading('2026-12-04T08:00:00Z', 9_400_000);
    const tied = engine.check(AAPL_BUY, input);
    assert.equal(store.lossState().lastCents, 9_400_000, `${order}`);
    assert.equal(store.lossState().pausedDay, null, `${order}`);
    assert.equal(tied.approved, true, `${order}`);
    assert.deepEqual(tied.clamps.filter(clamp => clamp.gate === 7).map(clamp => clamp.limit), ['5% drawdown halves sizes'], `${order}`);
    const later = checkedAt(clock, '2026-12-04T09:00:20Z');
    later.account = reading('2026-12-04T09:00:00Z', 10_000_000);
    assert.deepEqual(engine.check(AAPL_BUY, later).clamps.filter(clamp => clamp.gate === 7), [], `${order}`);
  }
  for (const order of [[10_000_000, 9_400_000], [9_400_000, 10_000_000]]) {
    const { engine, store, clock } = engineFor(t, { now: new Date('2026-12-04T08:00:20Z') });
    // With no reading before them, the two 08:00 readings are not a fall from a peak.
    for (const equity of order) engine.markEquity(reading('2026-12-04T08:00:00Z', equity));
    const input = checkedAt(clock, '2026-12-04T08:00:20Z');
    input.account = reading('2026-12-04T08:00:00Z', 9_400_000);
    assert.equal(store.lossState().lastCents, 9_400_000, `${order}`);
    assert.deepEqual(engine.check(AAPL_BUY, input).clamps.filter(clamp => clamp.gate === 7), [], `${order}`);
  }
  for (const order of [[10_000_000, 9_750_000], [9_750_000, 10_000_000]]) {
    const { engine, store } = engineFor(t);
    // US$97,500 is 2.5% under US$100,000, but both opened the day at 08:00, so neither is a fall.
    for (const equity of order) engine.markEquity(reading('2026-12-04T08:00:00Z', equity));
    assert.equal(store.lossState().pausedDay, null, `${order}`);
    engine.markEquity(reading('2026-12-04T09:00:00Z', 9_790_000));
    assert.equal(store.lossState().pausedDay, '2026-12-04', `${order}`);
  }
});

test('Spec loss rules: of several restarts saved at the same time, the last sets the peak', t => {
  const restartAt = '2026-12-04T14:00:00.000Z';
  const clock = { now: new Date(restartAt) };
  const { engine, store } = engineFor(t, clock);
  for (const equity of [10_000_000, 9_000_000, 10_000_000]) engine.restart(equity);
  clock.now = new Date('2026-12-04T14:01:00Z');
  engine.markEquity(reading('2026-12-04T14:00:30Z', 9_900_000));
  // Read at 14:00:10 and arriving late, US$90,000 is 10% under the last restart's US$100,000.
  engine.markEquity(reading('2026-12-04T14:00:10Z', 9_000_000));
  assert.equal(store.lossHalted(), true);
});

test('Spec loss rules: a restart dated before a saved reading is refused, so that reading never brings back the old peak', t => {
  const clock = { now: new Date('2026-12-04T14:01:00Z') };
  const { engine, store } = engineFor(t, clock);
  engine.markEquity(reading('2026-12-04T14:00:30Z', 10_000_000));
  const before = store.lossState();
  // A clock set back, or --now, puts the restart at 14:00, before the reading saved at 14:00:30.
  clock.now = new Date('2026-12-04T14:00:00Z');
  assert.throws(() => engine.restart(9_000_000), /before the latest saved reading/);
  assert.deepEqual(store.lossState(), before);
  clock.now = new Date('2026-12-04T14:00:30Z');
  engine.restart(9_000_000);
  clock.now = new Date('2026-12-04T14:02:00Z');
  engine.markEquity(reading('2026-12-04T14:01:30Z', 9_100_000));
  // Read at 14:01:00 and arriving late, US$90,000 is 10% under the US$100,000 read at the restart's time.
  engine.markEquity(reading('2026-12-04T14:01:00Z', 9_000_000));
  assert.equal(store.lossHalted(), false);
  assert.equal(store.lossState().peakCents, 9_100_000);
});

test('Spec loss rules: a reading already saved is answered from the saved state without working the history out again', t => {
  const { store, dir } = engineFor(t);
  const asked: string[] = [];
  const counted: RiskStore = { ...store, dayReadings: day => { asked.push('day'); return store.dayReadings(day); }, sinceRestart: at => { asked.push('since'); return store.sinceRestart(at); } };
  const engine = createRiskEngine({ config: loadRiskConfig(), store: counted, haltFile: join(dir, 'none'), now: () => NOW });
  engine.markEquity(reading('2026-12-04T14:00:00Z', 10_000_000));
  // Read earlier, this one arrives late and is worked out from the history once.
  const older = engine.markEquity({ ...reading('2026-12-04T12:00:00Z', 9_900_000), positions: [heldPosition(0)] });
  assert.deepEqual(asked, ['day', 'since']);
  const replayed = engine.markEquity({ ...reading('2026-12-04T12:00:00Z', 9_900_000), positions: [heldPosition(0)] });
  assert.deepEqual(asked, ['day', 'since']);
  assert.deepEqual({ ...replayed, closeAll: older.closeAll }, older);
});

test('Spec loss rules: a reading with the restart\'s own time belongs to before the restart, so it never brings back the old peak', t => {
  const restartAt = '2026-12-04T14:00:00.000Z';
  const clock = { now: new Date(restartAt) };
  const { engine, store } = engineFor(t, clock);
  engine.markEquity(reading(restartAt, 10_000_000));
  engine.restart(9_000_000);
  engine.markEquity(reading(restartAt, 9_950_000));
  engine.markEquity(reading(restartAt, 8_500_000));
  assert.equal(store.lossState().lastCents, 9_000_000);
  clock.now = new Date('2026-12-04T14:01:00Z');
  engine.markEquity(reading('2026-12-04T14:00:30Z', 9_100_000));
  // Read at 14:00:10 and arriving late, US$90,000 is 10% under the US$100,000 read at the restart's time.
  engine.markEquity(reading('2026-12-04T14:00:10Z', 9_000_000));
  assert.equal(store.lossHalted(), false);
  assert.equal(store.lossState().peakCents, 9_100_000);
  assert.equal(store.lossState().lastCents, 9_100_000);
});

test('Spec loss rules: a delayed reading higher than the peak before the latest one raises it, so a 5.5% drawdown halves the next buy', t => {
  const { engine, clock } = engineFor(t, { now: new Date('2026-12-04T14:00:20Z') });
  engine.markEquity(reading('2026-12-04T10:00:00Z', 9_600_000));
  engine.markEquity(reading('2026-12-04T14:00:00Z', 9_450_000));
  // Read at noon and arriving late, US$100,000 puts the latest US$94,500 5.5% under it; the day
  // started at US$96,000, so the fall from the start is 1.56% and buys are not paused.
  assert.equal(engine.markEquity(reading('2026-12-04T12:00:00Z', 10_000_000)).drawdownBps, 550);
  const input = checkedAt(clock, '2026-12-04T14:00:20Z');
  input.account = reading('2026-12-04T14:00:00Z', 9_450_000);
  const verdict = engine.check(AAPL_BUY, input);
  assert.deepEqual(verdict.clamps.map(clamp => [clamp.gate, clamp.beforeCents, clamp.afterCents]), [[7, 400_000, 200_000]]);
});

test('Spec loss rules: a delayed reading reports the drawdown of the latest equity, not its own', t => {
  const { engine } = engineFor(t);
  engine.markEquity(reading('2026-12-04T10:00:00Z', 10_000_000));
  engine.markEquity(reading('2026-12-04T14:00:00Z', 9_700_000));
  // The latest US$97,000 is 3% under the US$100,000 peak; the US$99,000 read at noon is only 1% under it.
  assert.equal(engine.markEquity(reading('2026-12-04T12:00:00Z', 9_900_000)).drawdownBps, 300);
});

test('Spec loss rules: a check passed a portfolio older than the latest one still halves the buy by the latest equity', t => {
  const { engine, clock } = engineFor(t, { now: new Date('2026-12-04T14:00:30Z') });
  engine.markEquity(reading('2026-12-04T10:00:00Z', 9_600_000));
  engine.markEquity(reading('2026-12-04T14:00:20Z', 9_450_000));
  engine.markEquity(reading('2026-12-04T14:00:00Z', 10_000_000));
  // The portfolio read at 14:00:00 shows no fall, but the latest US$94,500, read 20 s after it, is
  // 5.5% under that peak.
  const input = checkedAt(clock, '2026-12-04T14:00:30Z');
  input.account = reading('2026-12-04T14:00:00Z', 10_000_000);
  const verdict = engine.check(AAPL_BUY, input);
  assert.deepEqual(verdict.clamps.map(clamp => [clamp.gate, clamp.beforeCents, clamp.afterCents]), [[7, 400_000, 200_000]]);
});

test('Spec loss rules: a reading is placed on the day it was read, so yesterday\'s equity read late does not set today\'s start', t => {
  const { engine } = engineFor(t);
  engine.markEquity(reading('2026-12-03T15:00:00Z', 10_000_000));
  // US$97,000 is 3% under yesterday's US$100,000, but today's first reading is today's start.
  const input = inputs();
  input.account = reading('2026-12-04T14:59:40Z', 9_700_000);
  assert.equal(blockedAt(engine.check(AAPL_BUY, input)), 'approved');
});

test('Spec loss rules: a restart measures the drawdown from its own equity, so a portfolio read before it shows no drawdown from the old peak', t => {
  const clock = { now: new Date('2026-12-04T14:00:00Z') };
  const { engine, store } = engineFor(t, clock);
  engine.markEquity(reading('2026-12-03T15:00:00Z', 10_000_000));
  engine.markEquity(reading('2026-12-04T13:00:00Z', 9_000_000));
  assert.equal(store.lossHalted(), true);
  engine.restart(9_000_000);
  clock.now = NOW;
  // The portfolio passed here was read at 13:00, before the 14:00 restart, so the 10% fall from
  // the old US$100,000 peak plays no part.
  assert.equal(engine.markEquity(reading('2026-12-04T13:00:00Z', 9_000_000)).drawdownBps, 0);
});

test('Spec loss rules: a reading from an earlier day that arrives late leaves today\'s start, so a later 2% fall still pauses buys', t => {
  const { engine } = engineFor(t);
  engine.markEquity(reading('2026-12-04T10:00:00Z', 10_000_000));
  engine.markEquity(reading('2026-12-03T15:00:00Z', 9_000_000));
  // US$97,900 is 2.1% under today's start of US$100,000.
  const input = inputs();
  input.account = reading('2026-12-04T14:59:40Z', 9_790_000);
  assert.equal(blockedAt(engine.check(AAPL_BUY, input)), '7: Buys paused after a 2% day loss until the next day');
});

test('Spec loss rules: a portfolio dated after the engine\'s clock is refused, so today\'s readings still set the day start and pause buys', t => {
  const { engine } = engineFor(t);
  const tomorrow = inputs();
  tomorrow.account = reading('2026-12-05T09:00:00Z', 9_700_000);
  assert.throws(() => engine.markEquity(tomorrow.account), /dated after the current time/);
  assert.equal(blockedAt(engine.check(AAPL_BUY, tomorrow)), '0: Engine error: The account reading is dated after the current time');
  engine.markEquity(reading('2026-12-04T08:00:00Z', 10_000_000));
  const input = inputs();
  input.account = reading('2026-12-04T14:59:40Z', 9_750_000);
  assert.equal(blockedAt(engine.check(AAPL_BUY, input)), '7: Buys paused after a 2% day loss until the next day');
});

test('Spec loss rules: the same portfolio reading passed to several checks is saved once', t => {
  const { engine, dir } = engineFor(t);
  for (let i = 0; i < 3; i++) engine.check(AAPL_BUY, inputs());
  const db = new DatabaseSync(join(dir, 'risk.sqlite'), { readOnly: true });
  try { assert.equal((db.prepare('SELECT COUNT(*) AS n FROM equity_readings').get() as { n: number }).n, 1); } finally { db.close(); }
});

test('Spec unreadable saved state: a saved restart time of null, or a latest equity saved without its time, blocks every buy', t => {
  const { engine, store } = engineFor(t);
  engine.restart(10_000_000);
  store.set('loss.restartAt', null);
  assert.equal(blockedAt(engine.check(AAPL_BUY, inputs())), '0: Engine error: Saved loss.restartAt cannot be read');
  store.set('loss.restartAt', '2026-12-04T15:00:00.000Z');
  store.set('loss.lastAt', null);
  assert.equal(blockedAt(engine.check(AAPL_BUY, inputs())), '0: Engine error: Saved loss.lastAt cannot be read');
  const fresh = engineFor(t);
  fresh.store.set('loss.last', 10_000_000);
  assert.equal(blockedAt(fresh.engine.check(AAPL_BUY, inputs())), '0: Engine error: Saved loss.last and loss.lastAt do not match');
});

// A buy and a close counted on 4 December that are still waiting for the request budget at
// London midnight. December London time is UTC.
for (const kind of ['buy', 'close'] as const) {
  test(`Spec daily count: a ${kind} counted on one London day and still waiting at midnight is not sent, and the old day's slot is given back`, { timeout: 5_000 }, async t => {
    const { engine, store, journal, broker, sent, waitThenEngage } = await sharedClock(t, '2026-12-04T23:59:30Z');
    const input = inputs();
    input.account.at = '2026-12-04T23:59:25Z';
    input.stock.quote!.at = '2026-12-04T23:59:20Z';
    input.stock.chartScreenedAt = '2026-12-04T23:58:00Z';
    const placing = kind === 'buy' ? engine.placeBuy(journal, broker, AAPL_BUY, input) : engine.placeClose(journal, broker, heldPosition(0), OPEN_MARKET(2001));
    await waitThenEngage(() => undefined);
    const placed = await placing;
    assert.equal(placed.intent?.state, 'refused');
    assert.equal(placed.intent?.detail, 'Approved on 2026-12-04; on 2026-12-05 the order needs a fresh check');
    assert.deepEqual(sentTo(sent), []);
    assert.equal(store.ordersApprovedOn('2026-12-04'), 0);
    assert.equal(store.ordersApprovedOn('2026-12-05'), 0);
  });
}

for (const [name, engage, expected] of [
  ['a restart lifts the halt while it waits, it is not sent', (engine: RiskEngine) => engine.restart(9_000_000), 'refused'],
  ['the halt still holds when the wait ends, it is sent uncounted', () => undefined, 'accepted'],
] as const) {
  test(`Spec daily count: when a close forced by the 10% drawdown halt waits for the request budget and ${name}`, { timeout: 5_000 }, async t => {
    const { engine, store, journal, broker, sent, waitThenEngage } = await sharedClock(t, '2026-12-04T15:00:00Z');
    engine.markEquity(account());
    engine.markEquity({ ...account(), at: '2026-12-04T14:59:50Z', equityCents: 9_000_000 });
    const closing = engine.placeClose(journal, broker, heldPosition(0), OPEN_MARKET(2001));
    await waitThenEngage(() => engage(engine));
    const closed = await closing;
    assert.equal(closed.intent?.state, expected);
    if (expected === 'refused') assert.equal(closed.intent?.detail, 'The halt this forced close was approved under has been lifted; the close needs a fresh check');
    assert.equal(sentTo(sent).length, expected === 'refused' ? 0 : 1);
    assert.equal(store.ordersApprovedOn('2026-12-04'), 0);
  });
}

// Market inputs read for one stock must never approve an order for another.
const MISMATCHED: [string, (input: CheckInputs) => void, string][] = [
  ['stock inputs for MSFT', input => { input.stock.symbol = 'MSFT'; input.stock.instrument = etoro(1004); }, '2: Market inputs are for another stock'],
  ['a quote for MSFT', input => { input.stock.quote!.instrument = etoro(1004); }, '3: Quote is for another stock'],
  ['eligibility for MSFT', input => { input.stock.eligibility!.instrument = etoro(1004); }, '8: Eligibility is for another stock'],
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
  const position = { positionId: 3384520391, instrument: etoro(1004), symbol: 'MSFT', valueCents: 70_000 };
  assert.deepEqual(engine.checkClose(position, { instrument: etoro(1001), exchangeOpen: true, currentlyTradable: true }), { approved: false, gate: 2, reason: 'Market inputs are for another stock' });
});

test('Spec dollar rate: a US stock with a dollar rate other than 1 is blocked', t => {
  const { engine } = engineFor(t);
  const input = inputs();
  input.stock.usdPerQuoteUnit = 0.5;
  assert.equal(blockedAt(engine.check(AAPL_BUY, input)), '8: A US stock is quoted in dollars and needs a dollar rate of exactly 1');
});

test('Spec cash: a hold eToro already took out of cash for an unsettled order is not taken again, and a hold for another order does not count for it', t => {
  const { engine } = engineFor(t);
  const input = inputs();
  input.account.cashCents = 500_000;
  input.account.heldOrders = [{ orderId: 13902598, cents: 350_000 }];
  input.pending = [{ instrument: etoro(1004), notionalCents: 350_000, orderId: 13902598 }];
  const verdict = engine.check(AAPL_BUY, input);
  assert.equal(verdict.approved, true);
  assert.deepEqual(verdict.clamps, []);
  // An order whose answer was lost has no order number, so no hold can be its own.
  input.pending = [{ instrument: etoro(1004), notionalCents: 350_000, orderId: null }];
  assert.deepEqual(engine.check(AAPL_BUY, input).clamps.map(clamp => [clamp.gate, clamp.beforeCents, clamp.afterCents]), [[8, 400_000, 150_000]]);
});

test('Spec cash: a hold smaller than its order\'s cost covers only what it holds', t => {
  const { engine } = engineFor(t);
  const input = inputs();
  input.account.cashCents = 500_000;
  input.account.heldOrders = [{ orderId: 13902598, cents: 175_000 }];
  input.pending = [{ instrument: etoro(1004), notionalCents: 350_000, orderId: 13902598 }];
  // US$5,000 less the US$1,750 of the order not yet held leaves US$3,250.
  assert.deepEqual(engine.check(AAPL_BUY, input).clamps.map(clamp => [clamp.gate, clamp.beforeCents, clamp.afterCents]), [[8, 400_000, 325_000]]);
});

test('Spec size caps: a holding in the same stock as an unsettled order does not stand in for it, in cash or in the position count', t => {
  const { engine } = engineFor(t);
  const input = inputs();
  input.account.cashCents = 500_000;
  // An MSFT position eToro already shows, which may be another holding or only part of the order.
  input.account.positions = [{ positionId: 3384520391, instrument: etoro(1004), symbol: 'MSFT', valueCents: 175_000 }];
  input.pending = [{ instrument: etoro(1004), notionalCents: 350_000, orderId: null }];
  assert.deepEqual(engine.check(AAPL_BUY, input).clamps.map(clamp => [clamp.gate, clamp.beforeCents, clamp.afterCents]), [[8, 400_000, 150_000]]);
  input.account.positions.push(...Array.from({ length: 6 }, (_, i) => ({ positionId: 100 + i, instrument: etoro(2000 + i), symbol: `S${i}`, valueCents: 10_000 })));
  assert.equal(blockedAt(engine.check(AAPL_BUY, input)), '6: 8 positions open, the most is 8');
});

const FILLED_LOOKUPS: Lookups = { lookupOpen: async ({ orderId }) => ({ state: 'filled', orderId, positionId: 3384520392 }), lookupClose: async () => ({ state: 'pending' }),
  portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [] }), closedPositions: async () => [] };

test('Spec unsettled orders: a filled buy keeps its stock and cash while portfolios read after the fill do not list it, until eToro says its position closed', async t => {
  const clock = { now: NOW };
  const { engine, dir, keep } = engineFor(t, clock);
  const journal = keep(openJournal(join(dir, 'journal.sqlite'), () => clock.now));
  const placed = await engine.placeBuy(journal, { open: async () => ({ orderId: 13902598 }) }, AAPL_BUY, inputs());
  assert.equal(placed.intent?.state, 'accepted');
  clock.now = new Date('2026-12-04T15:00:10Z');
  await journal.reconcile(FILLED_LOOKUPS);
  // Read 5 seconds after the fill was recorded, the portfolio still lists neither the position nor its cost.
  const later = { ...inputs(), account: { ...account(), at: '2026-12-04T15:00:15Z', cashCents: 500_000 } };
  clock.now = new Date('2026-12-04T15:00:20Z');
  later.stock.quote!.at = '2026-12-04T15:00:15Z';
  const again = await engine.placeBuy(journal, { open: async () => ({ orderId: 13902599 }) }, AAPL_BUY, later);
  assert.equal(blockedAt(again.verdict), '6: AAPL already has a position or an unsettled order');
  const msft = { ...later, stock: { ...later.stock, symbol: 'MSFT', instrument: etoro(1004), quote: { ...later.stock.quote!, instrument: etoro(1004), ask: 480.12 },
    eligibility: { ...later.stock.eligibility!, instrument: etoro(1004) } } };
  const msftBuy: Proposal = { side: 'buy', symbol: 'MSFT', instrument: etoro(1004), notionalCents: 400_000, limitRate: 480 };
  // US$5,000 cash less the US$4,000 the AAPL buy was approved at.
  const cut = await engine.placeBuy(journal, { open: async () => ({ orderId: 13902600 }) }, msftBuy, msft);
  assert.deepEqual(cut.verdict.clamps.map(clamp => [clamp.gate, clamp.beforeCents, clamp.afterCents]), [[8, 400_000, 100_000]]);
  // eToro's lookup of the AAPL order says its position closed, as a stop would close it.
  await journal.reconcile({ ...FILLED_LOOKUPS, lookupOpen: async ({ orderId }) => orderId === 13902598 ? { state: 'filled-closed', positionId: 3384520392 } : { state: 'pending', waitingForMarket: false } });
  assert.equal(journal.get(placed.intent!.id)?.state, 'filled-closed');
  // US$5,000 less the US$1,000 MSFT order still unsettled. The buy is of another stock, since the
  // churn brakes hold AAPL for 4 hours after its close.
  const { proposal: other, input: otherInput } = nthStock(1, () => later);
  const freed = await engine.placeBuy(journal, { open: async () => ({ orderId: 13902601 }) }, { ...other, notionalCents: 400_000 }, otherInput);
  assert.equal(freed.verdict.approved, true);
  assert.deepEqual(freed.verdict.clamps, []);
});

test('Spec unsettled orders: once the portfolio shows a filled buy, its cost is not counted again', async t => {
  const clock = { now: NOW };
  const { engine, dir, keep } = engineFor(t, clock);
  const journal = keep(openJournal(join(dir, 'journal.sqlite'), () => clock.now));
  await engine.placeBuy(journal, { open: async () => ({ orderId: 13902598 }) }, AAPL_BUY, inputs());
  clock.now = new Date('2026-12-04T15:00:10Z');
  await journal.reconcile(FILLED_LOOKUPS);
  clock.now = new Date('2026-12-04T15:00:30Z');
  // The portfolio lists the position by its number and its cost is already out of the cash.
  // Holdings of US$47,000 leave US$3,000 of the 50% gross; the fill must not be counted twice.
  const fresh = { ...inputs(), account: { ...account(), at: '2026-12-04T15:00:10Z', cashCents: 500_000,
    positions: [{ positionId: 3384520392, instrument: etoro(1001), symbol: 'AAPL', valueCents: 400_000 }, { positionId: 3384520391, instrument: etoro(1137), symbol: 'NVDA', valueCents: 4_300_000 }] } };
  fresh.stock = { ...fresh.stock, symbol: 'MSFT', instrument: etoro(1004), quote: { ...fresh.stock.quote!, instrument: etoro(1004), ask: 480.12, at: '2026-12-04T15:00:20Z' },
    eligibility: { ...fresh.stock.eligibility!, instrument: etoro(1004) } };
  const msftBuy: Proposal = { side: 'buy', symbol: 'MSFT', instrument: etoro(1004), notionalCents: 400_000, limitRate: 480 };
  const verdict = await engine.placeBuy(journal, { open: async () => ({ orderId: 13902600 }) }, msftBuy, fresh);
  assert.deepEqual(verdict.verdict.clamps.map(clamp => [clamp.gate, clamp.beforeCents, clamp.afterCents]), [[6, 400_000, 300_000]]);
});

test('Spec unsettled orders: a portfolio listing a filled buy by its position ID gives it one slot, so with seven holdings an unrelated buy is sent as the eighth', async t => {
  const clock = { now: NOW };
  const { engine, dir, keep } = engineFor(t, clock);
  const journal = keep(openJournal(join(dir, 'journal.sqlite'), () => clock.now));
  const setup = await engine.placeBuy(journal, { open: async () => ({ orderId: 13902598 }) }, AAPL_BUY, inputs());
  assert.equal(setup.intent?.state, 'accepted');
  clock.now = new Date('2026-12-04T15:00:10Z');
  await journal.reconcile(FILLED_LOOKUPS);
  // The setup buy is the fill eToro attributes to the position the snapshot below lists.
  assert.equal(journal.get(setup.intent!.id)?.state, 'filled');
  assert.equal(journal.get(setup.intent!.id)?.positionId, 3384520392);
  clock.now = new Date('2026-12-04T15:00:30Z');
  // Seven holdings: the AAPL fill by its own position ID and six others.
  const others = Array.from({ length: 6 }, (_, i) => ({ positionId: 100 + i, instrument: etoro(2000 + i), symbol: `S${i}`, valueCents: 10_000 }));
  const snapshot = { ...account(), at: '2026-12-04T15:00:10Z', cashCents: 500_000,
    positions: [{ positionId: 3384520392, instrument: etoro(1001), symbol: 'AAPL', valueCents: 400_000 }, ...others] };
  const input = msftInputs(snapshot);
  input.stock.quote!.at = '2026-12-04T15:00:20Z';
  const broker = recordingBroker();
  // Control: the same holdings with the AAPL position under another ID are not the fill, which then
  // keeps its own slot, so the eighth is taken and the buy is refused with nothing sent.
  const strangers = msftInputs({ ...snapshot, positions: [{ ...snapshot.positions[0], positionId: 3384520999 }, ...others] });
  strangers.stock.quote!.at = '2026-12-04T15:00:20Z';
  const refused = await engine.placeBuy(journal, broker, MSFT_BUY, strangers);
  assert.equal(blockedAt(refused.verdict), '6: 8 positions open, the most is 8');
  assert.deepEqual(broker.sent, []);
  const placed = await engine.placeBuy(journal, broker, MSFT_BUY, input);
  assert.equal(placed.verdict.approved, true);
  assert.deepEqual(placed.verdict.clamps, []);
  assert.deepEqual(broker.sent, ['open MSFT']);
});

test('Spec preview: previews of buys and closes change neither the day\'s order count nor the loss state', t => {
  const { engine, store } = engineFor(t);
  // The day's first equity reading, US$100,000, saved live.
  engine.markEquity(account());
  const before = store.lossState();
  for (let i = 0; i < 21; i++) store.preview(() => engine.check({ ...AAPL_BUY, notionalCents: 10_000 }, inputs()));
  for (let i = 0; i < 21; i++) store.preview(() => engine.checkClose(heldPosition(i), OPEN_MARKET(2001 + i)));
  // 3% under the day's first reading, read later: inside the preview it pauses buys.
  const down = () => ({ ...inputs(), account: { ...account(), at: '2026-12-04T14:59:50Z', equityCents: 9_700_000 } });
  assert.equal(blockedAt(store.preview(() => engine.check(AAPL_BUY, down()))), '7: Buys paused after a 2% day loss until the next day');
  assert.deepEqual(store.events(), []);
  assert.equal(store.ordersApprovedOn('2026-12-04'), 0);
  assert.deepEqual(store.lossState(), before);
  assert.equal(before.pausedDay, null);
  // The same reading checked live does pause buys.
  assert.equal(blockedAt(engine.check(AAPL_BUY, down())), '7: Buys paused after a 2% day loss until the next day');
  assert.equal(store.lossState().pausedDay, '2026-12-04');
});
