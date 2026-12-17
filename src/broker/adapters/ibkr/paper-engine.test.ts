import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createGatewayStandIn } from './gateway-stand-in.ts';
import { createIbkrPaperEngine, fenceWrites, IBKR_PAPER_DEFAULTS } from './paper-engine.ts';
import { ENVIRONMENT_DEFAULTS, claimStore, storeOwner } from '../../../environment.ts';
import { openRiskStore } from '../../../risk/store.ts';
import { openJournal } from '../../../orders/journal.ts';
import { AAPL_BUY, inputs, NOW } from '../../../risk/test-inputs.ts';
import type { CheckInputs, Proposal } from '../../../risk/engine.ts';
import { ibkrKey } from './venue.ts';
import { MAX_UNITS_PER_ORDER } from './paper-broker.ts';
import type { IbExecution, IbGateway, IbOrderStatus } from './gateway.ts';
import { openRecordedJournal } from './recorded-stores.ts';
import { createIbkrPaperRuntime } from './paper-runtime.ts';
import { EngineLockedError } from '../../../loop/engine-lock.ts';

const ACCOUNT = 'DU1234567';
const AAPL = { conId: 265598, symbol: 'AAPL', currency: 'USD', exchange: 'SMART' };
const ACCOUNT_VALUES = [{ tag: 'TradingType-S', value: 'STKNOPT', currency: '' }];
// Request pacing runs on this clock, so stand-in tests exercise the pacer without waiting on real timers.
const pacedClock = () => { let paced = 0; return { now: () => paced, sleep: async (ms: number) => { paced += ms; } }; };

function engineIn(t: { after(fn: () => void): void }, script: Parameters<typeof createGatewayStandIn>[0] = {}, protection: 'verified' | 'unverified' = 'verified') {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-paper-engine-'));
  const standIn = createGatewayStandIn({
    contracts: [AAPL],
    accountValues: ACCOUNT_VALUES,
    ...script,
  });
  const engine = createIbkrPaperEngine({ dataDir: join(dir, 'data-ibkr'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', now: () => NOW, protection, clock: pacedClock() });
  t.after(() => { engine.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, engine, ...standIn };
}

const ibkrInputs = (price = 238.53, equityCents = 10_000_000): { proposal: Proposal; input: Omit<CheckInputs, 'pending' | 'history'> } => {
  const base = inputs();
  const instrument = ibkrKey(265598);
  return {
    proposal: { ...AAPL_BUY, instrument, notionalCents: Math.floor(equityCents * 5 / 100), limitRate: Number((price + 0.02).toFixed(2)) },
    input: { account: { ...base.account, equityCents, cashCents: equityCents * 0.9 }, plan: base.plan,
      stock: { ...base.stock, instrument, quote: { instrument, ask: price, bid: Number((price - 0.12).toFixed(2)), at: '2026-12-04T14:59:30Z' }, eligibility: { instrument, minimumCents: 0, maxUnits: MAX_UNITS_PER_ORDER, fractionalUnits: false } } },
  };
};
// The identity Gateway reports with each order's status; a status without it is not taken as ours.
const BUY_IDENTITY = { clientId: 3, conId: 265598, account: ACCOUNT, action: 'BUY' as const };
const SELL_IDENTITY = { ...BUY_IDENTITY, action: 'SELL' as const };
const staleAsk = { marketDataType: 1, tickType: 2, ask: 238.53, sourceTimeMs: NOW.getTime() - 1000 };

test('Approved offline paper plan: the engine keeps its own folder, port, stores and spend cap apart from Demo and Real', t => {
  assert.notEqual(IBKR_PAPER_DEFAULTS.dataDir, ENVIRONMENT_DEFAULTS.demo.dataDir);
  assert.notEqual(IBKR_PAPER_DEFAULTS.dataDir, ENVIRONMENT_DEFAULTS.real.dataDir);
  assert.ok(![ENVIRONMENT_DEFAULTS.demo.port, ENVIRONMENT_DEFAULTS.real.port].includes(IBKR_PAPER_DEFAULTS.port));
  assert.equal(IBKR_PAPER_DEFAULTS.riskConfig, ENVIRONMENT_DEFAULTS.demo.riskConfig);
  assert.deepEqual(IBKR_PAPER_DEFAULTS.keyEntries, []);
  const { dir, engine } = engineIn(t);
  for (const file of ['orders.sqlite', 'risk.sqlite', 'lots.sqlite']) assert.equal(storeOwner(join(dir, 'data-ibkr', file)), 'ibkr-recorded', file);
  assert.equal(engine.spend.reservePlanningCall(1_000_000, 'plan').allowed, true);
  assert.equal(engine.spend.reservePlanningCall(3_000_000, 'plan').allowed, false);
  engine.close();
  for (const file of ['orders.sqlite', 'risk.sqlite']) {
    const path = join(dir, 'data-ibkr', file);
    assert.throws(() => claimStore(path, 'demo'), /belongs to a recorded IBKR engine/);
    assert.throws(() => claimStore(path, 'real'), /belongs to a recorded IBKR engine/);
  }
  assert.throws(() => openRiskStore(join(dir, 'data-ibkr', 'risk.sqlite')), /recorded IBKR engine/);
  assert.throws(() => openJournal(join(dir, 'data-ibkr', 'orders.sqlite')), /recorded IBKR engine/);
  const demoStore = join(dir, 'demo-risk.sqlite');
  openRiskStore(demoStore).close();
  assert.throws(() => openRiskStore(demoStore, 'ibkr-recorded'), /belongs to a Demo engine/);
  const realRecorded = join(dir, 'real-recorded-risk.sqlite');
  claimStore(realRecorded, 'real-recorded');
  assert.throws(() => openRiskStore(realRecorded, 'ibkr-recorded'), /belongs to a recorded Real engine/);
  // Windows refuses to delete an open file, so the after hook's folder removal needs this handle closed.
  const demoRead = new DatabaseSync(demoStore, { readOnly: true });
  try {
    assert.equal(demoRead.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'store_environment'").get()!.n, 0);
  } finally { demoRead.close(); }
});

test('Approved offline paper plan: the quote gate refuses every buy while ask provenance is unverified', async t => {
  const { engine, placed, calls } = engineIn(t);
  engine.session.onManagedAccounts(ACCOUNT);
  const { proposal, input } = ibkrInputs();
  assert.deepEqual(await engine.buy(proposal, { conId: 265598, ask: staleAsk, bid: 238.4, plan: input.plan, signals: input.stock }), { admitted: false, reason: 'IBKR ask is not verified fresh' });
  assert.deepEqual(placed, []);
  assert.deepEqual(calls, []);
});

test('Approved offline paper plan: no order passes the Demo caps, and a stock whose one share breaks a limit is not sent', async t => {
  let cases = 0;
  for (const price of [3.17, 24.9, 99.99, 238.53, 487.1, 1_999.5, 4_990, 4_999.99, 5_000.01, 6_000, 25_000]) {
    const { engine, placed, managedAccounts, state } = engineIn(t, { increments: [{ lowEdge: 0, increment: 0.01 }] });
    managedAccounts(ACCOUNT);
    const { proposal, input } = ibkrInputs(price);
    const result = await engine.standIn!.risk.placeBuy(engine.standIn!.journal, engine.standIn!.broker, proposal, input);
    const capCents = Math.floor(input.account.equityCents * engine.standIn!.config.perStockPct / 100);
    if (proposal.limitRate * 100 > capCents) {
      assert.equal(result.verdict.approved, false, `price ${price}`);
      assert.deepEqual(placed, [], `price ${price}`);
    } else {
      assert.equal(result.verdict.approved, true, `price ${price}`);
      const [{ orders }] = placed;
      assert.ok(Number.isInteger(orders[0].totalQuantity) && orders[0].totalQuantity >= 1);
      assert.ok(orders[0].totalQuantity * orders[0].lmtPrice! * 100 <= capCents + 1, `price ${price}`);
      assert.equal(orders[0].tif, 'IOC');
    }
    void state; cases++;
  }
  assert.equal(cases, 11);
});

test('Approved offline paper plan: a connection that answered another account sends nothing, however the buy is approved', async t => {
  for (const answer of [null, 'U7654321', 'DU7654321', `${ACCOUNT},DU7654321`]) {
    const { engine, placed, calls, managedAccounts } = engineIn(t);
    if (answer !== null) managedAccounts(answer);
    const { proposal, input } = ibkrInputs();
    await engine.standIn!.risk.placeBuy(engine.standIn!.journal, engine.standIn!.broker, proposal, input).catch(() => {});
    assert.deepEqual(placed, [], String(answer));
    assert.ok(!calls.includes('place') && !calls.includes('nextOrderId'), String(answer));
  }
});

test('Approved offline paper plan: an unverified protection engine approves a buy on paper and sends nothing', async t => {
  const { engine, placed, managedAccounts } = engineIn(t, {}, 'unverified');
  managedAccounts(ACCOUNT);
  const { proposal, input } = ibkrInputs();
  await engine.standIn!.risk.placeBuy(engine.standIn!.journal, engine.standIn!.broker, proposal, input).catch(() => {});
  assert.deepEqual(placed, []);
});

test('Approved offline paper plan: a filled buy becomes one journal-owned lot, reconciled before it can be sold, and the sale takes only that lot', async t => {
  const { engine, placed, state, managedAccounts, cancelled } = engineIn(t, { summary: [{ tag: 'TotalCashValue', value: '99000.00', currency: 'USD' }] });
  managedAccounts(ACCOUNT);
  const { proposal, input } = ibkrInputs();
  const result = await engine.standIn!.risk.placeBuy(engine.standIn!.journal, engine.standIn!.broker, proposal, input);
  assert.equal(result.verdict.approved, true);
  const parent = placed[0].orders[0];
  const units = parent.totalQuantity;
  const status: IbOrderStatus = { orderId: parent.orderId, permId: 7100, status: 'Filled', filled: units, remaining: 0, avgFillPrice: 238.5, ...BUY_IDENTITY };
  const execution: IbExecution = { execId: '0000e0d5.65a12345.01.01', orderId: parent.orderId, permId: 7100, clientId: 3, conId: 265598, account: ACCOUNT, side: 'BOT', shares: units, price: 238.5, at: '2026-12-04T15:00:01Z', commission: 1.4, commissionCurrency: 'USD' };
  state.statuses = [status, { orderId: parent.orderId + 1, permId: 7101, status: 'Submitted', filled: 0, remaining: units, avgFillPrice: 0, ...SELL_IDENTITY }, { orderId: parent.orderId + 2, permId: 7102, status: 'Submitted', filled: 0, remaining: units, avgFillPrice: 0, ...SELL_IDENTITY }];
  state.executions = [execution];
  const lookup = () => engine.standIn!.broker.lookupOpen({ orderId: parent.orderId, instrument: proposal.instrument });
  await assert.rejects(lookup, /not reconciled|lacks trusted baseline/);
  await assert.rejects(() => engine.standIn!.broker.portfolio(), /not reconciled|lacks trusted baseline/);
  assert.equal(await engine.reconcile(), 1);
  assert.equal((await lookup()).state, 'filled');
  const portfolio = await engine.standIn!.broker.portfolio();
  assert.deepEqual(portfolio.positions, [{ positionId: parent.orderId, instrument: proposal.instrument, units, openRate: null, stopLossRate: null, takeProfitRate: null }]);
  const sale = await engine.standIn!.broker.close(parent.orderId, proposal.instrument, 'close-1');
  assert.deepEqual(cancelled, [parent.orderId + 2, parent.orderId + 1], 'the target is cancelled before the stop');
  assert.equal(placed.at(-1)!.orders[0].totalQuantity, units);
  assert.ok(sale.orderId > parent.orderId);
  assert.deepEqual(engine.standIn!.lots.bindings().map(item => item.side), ['BOT', 'SLD', 'SLD']);
});

test('Approved offline paper plan: a trusted execution Gateway later reports differently blocks the lot until a person looks', async t => {
  const { engine, placed, state, managedAccounts } = engineIn(t, { summary: [{ tag: 'TotalCashValue', value: '99000.00', currency: 'USD' }] });
  managedAccounts(ACCOUNT);
  const { proposal, input } = ibkrInputs();
  await engine.standIn!.risk.placeBuy(engine.standIn!.journal, engine.standIn!.broker, proposal, input);
  const parent = placed[0].orders[0];
  const units = parent.totalQuantity;
  const execution: IbExecution = { execId: '0000e0d5.65a12345.01.01', orderId: parent.orderId, permId: 7100, clientId: 3, conId: 265598, account: ACCOUNT, side: 'BOT', shares: units, price: 238.5, at: '2026-12-04T15:00:01Z', commission: 1.4, commissionCurrency: 'USD' };
  state.statuses = [{ orderId: parent.orderId, permId: 7100, status: 'Filled', filled: units, remaining: 0, avgFillPrice: 238.5, ...BUY_IDENTITY }];
  state.executions = [execution];
  await engine.reconcile();
  state.executions = [{ ...execution, shares: units - 1 }];
  await assert.rejects(() => engine.standIn!.broker.portfolio(), /changed since it was trusted|lacks trusted baseline/);
  await assert.rejects(() => engine.reconcile(), /Trusted execution changed|different content|lacks trusted baseline/);
});

const ready = (t: { after(fn: () => void): void }, script: Parameters<typeof createGatewayStandIn>[0] = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-paper-buy-'));
  const standIn = createGatewayStandIn({ contracts: [AAPL, { conId: 4082345, symbol: 'VOD', currency: 'GBP', exchange: 'LSE' }], quotes: { 265598: AAPL_QUOTE }, accountValues: ACCOUNT_VALUES, ...script });
  const engine = createIbkrPaperEngine({ dataDir: join(dir, 'data-ibkr'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', now: () => NOW, protection: 'verified', askGate: () => true, clock: pacedClock() });
  t.after(() => { engine.close(); rmSync(dir, { recursive: true, force: true }); });
  standIn.managedAccounts(ACCOUNT);
  return { dir, engine, ...standIn };
};
const verifiedAsk = { marketDataType: 1, tickType: 2, ask: 238.53, sourceTimeMs: NOW.getTime() - 1000 };
// The quote the stand-in answers for AAPL: a buy's ask and bid have to be these figures, not the caller's own.
const AAPL_QUOTE = { conId: 265598, ask: 238.53, bid: 238.41, marketDataType: 1, tickType: 2, sourceTimeMs: NOW.getTime() - 1000 };
const SUMMARY = [{ tag: 'TotalCashValue', value: '90000.00', currency: 'USD' }, { tag: 'NetLiquidation', value: '100000.00', currency: 'USD' }];

test('Approved offline paper plan: a buy reads the account, eligibility and instrument itself, so the caller cannot widen a cap', async t => {
  const { engine, placed } = ready(t, { summary: SUMMARY });
  const { proposal, input } = ibkrInputs(238.53, 99_999_999_900);
  const context = { conId: 265598, ask: verifiedAsk, bid: 238.41, plan: input.plan, signals: input.stock };
  const result = await engine.buy({ ...proposal, notionalCents: 10_000_000 }, context);
  assert.equal(result.admitted, true);
  const sent = placed[0].orders[0];
  const capCents = Math.floor(10_000_000 * engine.standIn!.config.perStockPct / 100);
  assert.ok(sent.totalQuantity * sent.lmtPrice! * 100 <= capCents + 1, 'sized against the account Gateway reported, not the caller\'s');
  for (const [name, change] of [
    ['another stock\'s instrument', { instrument: ibkrKey(4082345) }],
    ['a sale', { side: 'sell' as const }],
    ['a non-dollar stock', { symbol: 'VOD', instrument: ibkrKey(4082345) }],
    ['an unknown symbol', { symbol: 'NOPE' }],
  ] as const) {
    const before = placed.length;
    const refused = await engine.buy({ ...proposal, ...change }, context);
    assert.equal(refused.admitted, false, name);
    assert.equal(placed.length, before, name);
  }
});

test('Approved offline paper plan: a buy is refused when the account equity or cash cannot be read in dollars, or an unsized proposal arrives', async t => {
  for (const [name, summary] of [
    ['no equity', [SUMMARY[0]]], ['euro equity', [SUMMARY[0], { ...SUMMARY[1], currency: 'EUR' }]], ['blank equity', [SUMMARY[0], { ...SUMMARY[1], value: '' }]],
    ['no cash', [SUMMARY[1]]], ['negative cash', [{ ...SUMMARY[0], value: '-1' }, SUMMARY[1]]],
  ] as const) {
    const { engine, placed } = ready(t, { summary: [...summary] });
    const { proposal, input } = ibkrInputs();
    const outcome = await engine.buy(proposal, { conId: 265598, ask: verifiedAsk, bid: 238.41, plan: input.plan, signals: input.stock }).catch(error => ({ admitted: false as const, reason: String(error) }));
    assert.equal(outcome.admitted, false, name);
    assert.deepEqual(placed, [], name);
  }
  const { engine, placed } = ready(t, { summary: SUMMARY });
  const { proposal, input } = ibkrInputs();
  for (const notionalCents of [0, -5, Number.NaN, 0.5]) {
    const outcome = await engine.buy({ ...proposal, notionalCents }, { conId: 265598, ask: verifiedAsk, bid: 238.41, plan: input.plan, signals: input.stock }).catch(() => ({ admitted: false as const }));
    assert.ok(!outcome.admitted || ('verdict' in outcome && !outcome.verdict.approved), String(notionalCents));
  }
  assert.deepEqual(placed, []);
});

test('Approved offline paper plan: a real connection stays read-only, cannot be given verified protection and exposes no raw broker or risk engine', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-paper-real-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const real = Object.fromEntries(Object.entries(createGatewayStandIn({ contracts: [AAPL] }).gateway)) as unknown as IbGateway;
  assert.throws(() => createIbkrPaperEngine({ dataDir: join(dir, 'a'), gateway: real, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', now: () => NOW, protection: 'verified' }), /only a stand-in gateway/);
  const engine = createIbkrPaperEngine({ dataDir: join(dir, 'b'), gateway: real, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', now: () => NOW });
  assert.equal(engine.standIn, null);
  assert.deepEqual(Object.keys(engine).sort(), ['buy', 'close', 'orderFlow', 'readAccount', 'reconcile', 'session', 'settle', 'spend', 'standIn', 'tick', 'unprotected']);
  engine.close();
});

test('Approved offline paper plan: one refused store leaves the whole folder as found, and a file holding only a view is not empty', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-paper-preflight-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = join(dir, 'data-ibkr');
  mkdirSync(data);
  const demo = new DatabaseSync(join(data, 'risk.sqlite'));
  demo.exec('CREATE TABLE decisions (id INTEGER PRIMARY KEY)');
  demo.close();
  const gateway = createGatewayStandIn({ contracts: [AAPL] }).gateway;
  assert.throws(() => createIbkrPaperEngine({ dataDir: data, gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', now: () => NOW }), /belongs to a Demo engine/);
  assert.deepEqual(readdirSync(data).filter(name => name.endsWith('.sqlite')), ['risk.sqlite']);
  rmSync(join(data, 'risk.sqlite'));
  const viewOnly = new DatabaseSync(join(data, 'lots.sqlite'));
  viewOnly.exec('CREATE VIEW notes AS SELECT 1 AS n');
  viewOnly.close();
  assert.throws(() => createIbkrPaperEngine({ dataDir: data, gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', now: () => NOW }), /belongs to a Demo engine/);
  assert.deepEqual(readdirSync(data).filter(name => name.endsWith('.sqlite')), ['lots.sqlite']);
  assert.equal(storeOwner(join(data, 'lots.sqlite')), 'demo');
});

test('Approved offline paper plan: the engine\'s lots, intents and sale reservation survive a restart on the same folder', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-paper-restart-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = join(dir, 'data-ibkr');
  const open = () => createIbkrPaperEngine({ dataDir: data, gateway: createGatewayStandIn({ contracts: [AAPL] }).gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', now: () => NOW });
  const first = open();
  const intent = { clientId: 3, orderId: 100, role: 'open' as const, lotId: 'lot-100', account: ACCOUNT, contractId: 265598, side: 'BOT' as const, units: 4 };
  const binding = { account: ACCOUNT, lotId: 'lot-100', clientId: 3, orderId: 100, permId: 7100, contractId: 265598, side: 'BOT' as const };
  const trusted = { account: ACCOUNT, clientId: 3, orderId: 100, permId: 7100, contractId: 265598, execId: '0000e0d5.65a12345.01.01', side: 'BOT' as const, shares: 4 };
  first.close();
  const lots = openRecordedJournal(join(data, 'lots.sqlite'));
  lots.addIntents([intent]); lots.addBinding(binding); lots.appendTrustedExecutions(ACCOUNT, [trusted], [trusted]); lots.reserveSale('lot-100');
  lots.close();
  const second = open();
  second.close();
  const again = openRecordedJournal(join(data, 'lots.sqlite'));
  assert.deepEqual([again.intents(), again.bindings(), again.trustedExecutions()], [[intent], [binding], [trusted]]);
  again.markSale('lot-100', { ...intent, orderId: 103, role: 'sale', side: 'SLD' });
  assert.throws(() => again.reserveSale('lot-100'), /already open/);
  again.close();
});

test('Approved offline paper plan: a real connection\'s place and cancel are refused before they reach Gateway, and only a what-if passes', async () => {
  const standIn = createGatewayStandIn({ contracts: [AAPL] });
  const real = Object.fromEntries(Object.entries(standIn.gateway)) as unknown as IbGateway;
  const fenced = fenceWrites(real);
  const order = { orderId: 1, action: 'BUY' as const, orderType: 'LMT' as const, totalQuantity: 1, lmtPrice: 1, tif: 'IOC' as const, transmit: true, account: ACCOUNT, orderRef: 'r' };
  await assert.rejects(() => fenced.place(AAPL, [order]), /orders are off/);
  await assert.rejects(() => fenced.cancel(1, 3), /orders are off/);
  await assert.rejects(() => fenced.whatIf(AAPL, order), /orders are off/);
  await fenced.whatIf(AAPL, { ...order, whatIf: true, transmit: false });
  assert.deepEqual(standIn.calls, ['whatIf']);
  assert.equal(fenceWrites(standIn.gateway), standIn.gateway);
});

test('Approved offline paper plan: a buy is refused when its quote is for another contract, or the account has a working order or position this journal does not own', async t => {
  const { proposal, input } = ibkrInputs();
  const context = { conId: 265598, ask: verifiedAsk, bid: 238.41, plan: input.plan, signals: input.stock };
  const foreignOrder: IbOrderStatus = { orderId: 7, permId: 7007, status: 'Submitted', filled: 0, remaining: 5, avgFillPrice: 0, clientId: 9, conId: 265598, account: ACCOUNT, action: 'BUY' as const };
  const cases: [string, Parameters<typeof createGatewayStandIn>[0], { conId?: number }][] = [
    ['quote for another contract', {}, { conId: 4082345 }],
    ['a working order of another client', { statuses: [foreignOrder] }, {}],
    ['a position nobody journaled', { positions: [{ account: ACCOUNT, conId: 265598, pos: 3, avgCost: 200 }] }, {}],
  ];
  for (const [name, script, change] of cases) {
    const { engine, placed } = ready(t, { summary: SUMMARY, ...script });
    const outcome = await engine.buy(proposal, { ...context, ...change });
    assert.equal(outcome.admitted, false, name);
    assert.deepEqual(placed, [], name);
  }
  const { engine, placed } = ready(t, { summary: SUMMARY });
  assert.equal((await engine.buy(proposal, context)).admitted, true);
  assert.equal(placed.length, 1);
  assert.ok(placed[0].orders[0].lmtPrice! <= proposal.limitRate, 'the tick-rounded limit never exceeds the approved one');
});

test('Approved offline paper plan: a second engine on a folder in use is refused at the runtime boundary and leaves its stores alone', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-paper-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = join(dir, 'data-ibkr');
  const gateway = createGatewayStandIn({ contracts: [AAPL] }).gateway;
  const first = createIbkrPaperRuntime({ dataDir: data, gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', now: () => NOW });
  assert.throws(() => createIbkrPaperRuntime({ dataDir: data, gateway, account: ACCOUNT, clientId: 4, baseCurrency: 'USD', now: () => NOW }), EngineLockedError);
  await first.stop();
  const again = createIbkrPaperRuntime({ dataDir: data, gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', now: () => NOW });
  await again.stop();
  // A Demo store beside this engine's own three files refuses the whole folder.
  const demo = new DatabaseSync(join(data, 'trades.sqlite'));
  demo.exec('CREATE TABLE trades (id INTEGER PRIMARY KEY)');
  demo.close();
  assert.throws(() => createIbkrPaperRuntime({ dataDir: data, gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', now: () => NOW }), /belongs to a Demo engine/);
});

test('Approved offline paper plan: through the runnable buy, each cap refuses alone, and the passing case sends one order', async t => {
  const { proposal, input } = ibkrInputs();
  const context = { conId: 265598, ask: verifiedAsk, bid: 238.41, plan: input.plan, signals: input.stock };
  const cases: [string, Parameters<typeof createGatewayStandIn>[0], Partial<Proposal>, RegExp][] = [
    ['cash below one share', { summary: [{ tag: 'TotalCashValue', value: '100', currency: 'USD' }, SUMMARY[1]] }, {}, /cash left after unsettled orders/],
    ['equity too small for one share', { summary: [SUMMARY[0], { tag: 'NetLiquidation', value: '100', currency: 'USD' }] }, {}, /5% of equity per stock/],
  ];
  for (const [name, script, change, limit] of cases) {
    const { engine, placed } = ready(t, { ...script });
    const outcome = await engine.buy({ ...proposal, ...change }, context);
    assert.ok(outcome.admitted && 'verdict' in outcome && !outcome.verdict.approved, name);
    assert.match(JSON.stringify(outcome.verdict), limit, name);
    assert.deepEqual(placed, [], name);
  }
  const { engine, placed } = ready(t, { summary: SUMMARY });
  const outcome = await engine.buy(proposal, context);
  assert.ok(outcome.admitted && 'verdict' in outcome && outcome.verdict.approved);
  assert.equal(placed.length, 1);
});

test('Approved offline paper plan: a runtime tick settles an order in the shared journal from what the stand-in Gateway reports', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-paper-settle-'));
  const standIn = createGatewayStandIn({ contracts: [AAPL], summary: SUMMARY, accountValues: ACCOUNT_VALUES, quotes: { 265598: AAPL_QUOTE } });
  const runtime = createIbkrPaperRuntime({ dataDir: join(dir, 'data-ibkr'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', now: () => NOW, protection: 'verified', askGate: () => true, clock: pacedClock() });
  t.after(async () => { await runtime.stop(); rmSync(dir, { recursive: true, force: true }); });
  standIn.managedAccounts(ACCOUNT);
  const { proposal, input } = ibkrInputs();
  const { engine } = runtime;
  assert.equal((await engine.buy(proposal, { conId: 265598, ask: verifiedAsk, bid: 238.41, plan: input.plan, signals: input.stock })).admitted, true);
  const parent = standIn.placed[0].orders[0];
  const unresolved = () => engine.standIn!.journal.unresolved().length;
  assert.equal(unresolved(), 1);
  standIn.state.statuses = [{ orderId: parent.orderId, permId: 7100, status: 'Filled', filled: parent.totalQuantity, remaining: 0, avgFillPrice: 238.5, ...BUY_IDENTITY }];
  standIn.state.executions = [{ execId: '0000e0d5.65a12345.01.01', orderId: parent.orderId, permId: 7100, clientId: 3, conId: 265598, account: ACCOUNT, side: 'BOT', shares: parent.totalQuantity, price: 238.5, at: '2026-12-04T15:00:01Z', commission: 1.4, commissionCurrency: 'USD' }];
  await runtime.tick();
  assert.equal(runtime.status().error, null);
  assert.equal(unresolved(), 0);
  assert.equal(runtime.status().positions, 1);
});

test('Approved offline paper plan: a held lot is valued at a live mark and its units must match Gateway, or a further buy is refused', async t => {
  const mark = { conId: 265598, ask: 240, bid: 239.9, marketDataType: 1, tickType: 2, sourceTimeMs: NOW.getTime() - 1000 };
  const outcomes: Record<string, boolean> = {};
  for (const [name, quote, positionUnits] of [['live mark', mark, 4], ['no mark', undefined, 4], ['delayed mark', { ...mark, marketDataType: 3 }, 4], ['mark without source time', { ...mark, sourceTimeMs: null }, 4], ['mark for another contract', { ...mark, conId: 1 }, 4], ['units differ', mark, 7]] as const) {
    const { engine, placed, state } = ready(t, { summary: SUMMARY, quotes: quote ? { 265598: quote } : {}, positions: [{ account: ACCOUNT, conId: 265598, pos: positionUnits, avgCost: 238.5 }] });
    const { proposal, input } = ibkrInputs(238.53, 10_000_000);
    // The held lot and the buy are one contract, so the buy's own quote is the mark; the caller's figures are the same.
    const context = { conId: 265598, ask: { ...verifiedAsk, ask: 240 }, bid: 239.9, plan: input.plan, signals: input.stock };
    engine.standIn!.lots.addIntents([{ clientId: 3, orderId: 100, role: 'open', lotId: 'lot-100', account: ACCOUNT, contractId: 265598, side: 'BOT', units: 4 }]);
    state.statuses = [{ orderId: 100, permId: 7100, status: 'Filled', filled: 4, remaining: 0, avgFillPrice: 238.5, ...BUY_IDENTITY }];
    state.executions = [{ execId: '0000e0d5.65a12345.01.01', orderId: 100, permId: 7100, clientId: 3, conId: 265598, account: ACCOUNT, side: 'BOT', shares: 4, price: 238.5, at: '2026-12-04T15:00:01Z', commission: 1.4, commissionCurrency: 'USD' }];
    await engine.reconcile();
    const outcome = await engine.buy(proposal, context).catch((error: Error) => ({ admitted: false as const, reason: error.message }));
    outcomes[name] = outcome.admitted;
    // The Demo caps still deny a second AAPL buy once the mark reads, so no case sends an order.
    assert.equal(placed.length, 0, name);
  }
  assert.deepEqual(outcomes, { 'live mark': true, 'no mark': false, 'delayed mark': false, 'mark without source time': false, 'mark for another contract': false, 'units differ': false });
});

test('Approved offline paper plan: a refused account or config stamps nothing, and a file the engine does not own is inspected but never claimed', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-paper-siblings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const gateway = createGatewayStandIn({ contracts: [AAPL] }).gateway;
  const data = join(dir, 'data-ibkr');
  assert.throws(() => createIbkrPaperEngine({ dataDir: data, gateway, account: 'U1234567', clientId: 3, baseCurrency: 'USD', now: () => NOW }));
  assert.equal(existsSync(data), false, 'a refused account creates no folder and no store');
  mkdirSync(data);
  new DatabaseSync(join(data, 'notes.sqlite')).close();
  assert.throws(() => createIbkrPaperEngine({ dataDir: data, gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', now: () => NOW }), /notes\.sqlite belongs to a Demo engine/);
  assert.equal(storeOwner(join(data, 'notes.sqlite')), 'demo', 'an unowned file stays unstamped');
  assert.deepEqual(readdirSync(data).filter(name => name.endsWith('.sqlite')), ['notes.sqlite'], 'none of the three stores was created');
  rmSync(join(data, 'notes.sqlite'));
  createIbkrPaperEngine({ dataDir: data, gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', now: () => NOW }).close();
  const foreign = new DatabaseSync(join(data, 'other.sqlite'));
  foreign.exec('CREATE TABLE decisions (id INTEGER PRIMARY KEY)');
  foreign.close();
  assert.throws(() => createIbkrPaperEngine({ dataDir: data, gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', now: () => NOW }), /other\.sqlite belongs to a Demo engine/);
});

// One bounded event order: the connection drops and is confirmed again between two lookups of one journal round, so each later broker call would pass on its own. It is not a proof for every interleaving.
test('Approved offline paper plan: a reconnect during the journal round leaves the intent unresolved, and the status never shows the old figures as current while the next tick is pending', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-paper-reconnect-'));
  let reads = 0, armed = false, pendingStatus: ReturnType<typeof runtime.status> | null = null;
  const standIn = createGatewayStandIn({ contracts: [AAPL], summary: SUMMARY, accountValues: ACCOUNT_VALUES, quotes: { 265598: AAPL_QUOTE }, afterCall: call => { if (armed && call === 'openOrderStatuses' && ++reads === 2) { standIn.disconnect(); pendingStatus = runtime.status(); standIn.managedAccounts(ACCOUNT); } } });
  const runtime = createIbkrPaperRuntime({ dataDir: join(dir, 'data-ibkr'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', now: () => NOW, protection: 'verified', askGate: () => true, clock: pacedClock() });
  t.after(async () => { await runtime.stop(); rmSync(dir, { recursive: true, force: true }); });
  standIn.managedAccounts(ACCOUNT);
  const { proposal, input } = ibkrInputs();
  assert.equal((await runtime.engine.buy(proposal, { conId: 265598, ask: verifiedAsk, bid: 238.41, plan: input.plan, signals: input.stock })).admitted, true);
  const parent = standIn.placed[0].orders[0];
  await runtime.tick();
  assert.equal(runtime.status().readings, 'current');
  standIn.state.statuses = [{ orderId: parent.orderId, permId: 7100, status: 'Filled', filled: parent.totalQuantity, remaining: 0, avgFillPrice: 238.5, ...BUY_IDENTITY }];
  standIn.state.executions = [{ execId: '0000e0d5.65a12345.01.01', orderId: parent.orderId, permId: 7100, clientId: 3, conId: 265598, account: ACCOUNT, side: 'BOT', shares: parent.totalQuantity, price: 238.5, at: '2026-12-04T15:00:01Z', commission: 1.4, commissionCurrency: 'USD' }];
  armed = true;
  await runtime.tick();
  assert.deepEqual([pendingStatus!.readings, pendingStatus!.cashCents, pendingStatus!.connection], ['none', null, 'unconfirmed'], 'old figures are gone while the replacement tick is still pending');
  assert.match(runtime.status().error ?? '', /changed during/);
  assert.equal(runtime.engine.standIn!.journal.unresolved().length, 1, 'the stale round wrote nothing to the journal');
  armed = false;
  await runtime.tick();
  assert.equal(runtime.engine.standIn!.journal.unresolved().length, 0, 'the next round on the new connection settles it');
});

// Each cap below is tested through the runnable buy with the others far from binding, so a refusal can only come from the one under test.
const MSFT = { conId: 272093, symbol: 'MSFT', currency: 'USD', exchange: 'SMART' };
const MSFT_QUOTE = { conId: 272093, ask: 400, bid: 399.9, marketDataType: 1, tickType: 2, sourceTimeMs: NOW.getTime() - 1000 };
const BUY_CONTEXT = () => { const { input } = ibkrInputs(); return { conId: 265598, ask: verifiedAsk, bid: 238.41, plan: input.plan, signals: input.stock }; };

// Holds `lots` journal-owned MSFT lots of `units` each, trusted and matching Gateway's positions, marked at 400.
async function holdMsft(engine: ReturnType<typeof ready>['engine'], state: ReturnType<typeof ready>['state'], lots: number, units: number) {
  const statuses: IbOrderStatus[] = [], executions: IbExecution[] = [];
  engine.standIn!.lots.addIntents(Array.from({ length: lots }, (_, i) => ({ clientId: 3, orderId: 5000 + i, role: 'open' as const, lotId: `lot-${5000 + i}`, account: ACCOUNT, contractId: 272093, side: 'BOT' as const, units })));
  for (let i = 0; i < lots; i++) {
    statuses.push({ orderId: 5000 + i, permId: 75000 + i, status: 'Filled', filled: units, remaining: 0, avgFillPrice: 400, ...BUY_IDENTITY, conId: 272093 });
    executions.push({ execId: `0000e0d5.65a12345.${String(i + 1).padStart(2, '0')}.01`, orderId: 5000 + i, permId: 75000 + i, clientId: 3, conId: 272093, account: ACCOUNT, side: 'BOT', shares: units, price: 400, at: '2026-12-04T15:00:01Z', commission: 1, commissionCurrency: 'USD' });
  }
  state.statuses = statuses;
  state.executions = executions;
  await engine.reconcile();
}
const msftScript = (units: number) => ({ summary: SUMMARY, contracts: [AAPL, MSFT], quotes: { 265598: AAPL_QUOTE, 272093: MSFT_QUOTE }, positions: [{ account: ACCOUNT, conId: 272093, pos: units, avgCost: 400 }] });

test('Approved offline paper plan: gross exposure refuses a buy alone when held lots at the mark leave less than one share of room, and admits it with a little more room', async t => {
  const { proposal } = ibkrInputs();
  // 50% of $100,000 is $50,000; 124 MSFT at 400 hold $49,600, leaving $400, enough for one share at 238.53; 125 hold $50,000, leaving none.
  const outcomes: Record<string, string> = {};
  for (const [name, units] of [['room for one share', 124], ['no room', 125]] as const) {
    const { engine, state, placed } = ready(t, msftScript(units));
    await holdMsft(engine, state, 1, units);
    const outcome = await engine.buy(proposal, BUY_CONTEXT());
    assert.ok(outcome.admitted && 'verdict' in outcome, name);
    outcomes[name] = outcome.verdict.approved ? `sent ${placed.length}` : JSON.stringify(outcome.verdict);
  }
  assert.match(outcomes['room for one share'], /^sent 1$/);
  assert.match(outcomes['no room'], /Gross exposure/);
});

test('Approved offline paper plan: the position count refuses a buy alone at eight held lots and admits it at seven', async t => {
  const { proposal } = ibkrInputs();
  const outcomes: Record<string, string> = {};
  for (const [name, lots] of [['seven held', 7], ['eight held', 8]] as const) {
    const { engine, state, placed } = ready(t, msftScript(lots));
    await holdMsft(engine, state, lots, 1);
    const outcome = await engine.buy(proposal, BUY_CONTEXT());
    assert.ok(outcome.admitted && 'verdict' in outcome, name);
    outcomes[name] = outcome.verdict.approved ? `sent ${placed.length}` : JSON.stringify(outcome.verdict);
  }
  assert.equal(outcomes['seven held'], 'sent 1');
  assert.match(outcomes['eight held'], /8 positions open, the most is 8/);
});

test('Approved offline paper plan: the daily order count refuses a buy alone at twenty approvals today and admits it at nineteen', async t => {
  const { proposal } = ibkrInputs();
  const outcomes: Record<string, string> = {};
  for (const [name, approvals] of [['nineteen today', 19], ['twenty today', 20]] as const) {
    const { engine, placed } = ready(t, { summary: SUMMARY });
    for (let i = 0; i < approvals; i++) engine.standIn!.riskStore.logEvent(NOW, { kind: 'approve', gate: 8, gateName: 'orders', limit: 'buy', symbol: 'OLD' + i, beforeCents: 0, afterCents: 0, detail: null });
    const outcome = await engine.buy(proposal, BUY_CONTEXT());
    assert.ok(outcome.admitted && 'verdict' in outcome, name);
    outcomes[name] = outcome.verdict.approved ? `sent ${placed.length}` : JSON.stringify(outcome.verdict);
  }
  assert.equal(outcomes['nineteen today'], 'sent 1');
  assert.match(outcomes['twenty today'], /20 orders approved today/);
});

// The limit band is checked on the order that is sent: a limit inside the band before the tick rounds it down can fall outside after.
test('Approved offline paper plan: the limit band is checked on the tick-rounded limit, so a limit 10% under the ask that rounds below the band is refused', async t => {
  const { proposal } = ibkrInputs();
  const outcomes: Record<string, string> = {};
  // Ask 100 with a 0.7 tick: 99.5 rounds down to 99.4 (inside the 10% band); 90.0 rounds down to 89.6 (outside it) though 90.0 itself is on the band's edge.
  const quote = { ...AAPL_QUOTE, ask: 100, bid: 99.9 };
  for (const [name, limitRate] of [['rounds inside the band', 99.5], ['rounds outside the band', 90]] as const) {
    const { engine, placed } = ready(t, { summary: SUMMARY, quotes: { 265598: quote }, increments: [{ lowEdge: 0, increment: 0.7 }] });
    const context = { ...BUY_CONTEXT(), ask: { ...verifiedAsk, ask: 100 }, bid: 99.9 };
    const outcome = await engine.buy({ ...proposal, limitRate }, context);
    assert.ok(outcome.admitted && 'verdict' in outcome, name);
    outcomes[name] = outcome.verdict.approved ? `sent ${placed.length} at ${placed[0].orders[0].lmtPrice}` : JSON.stringify(outcome.verdict);
  }
  assert.match(outcomes['rounds inside the band'], /^sent 1 at 99\.4/);
  assert.match(outcomes['rounds outside the band'], /outside 10% of the ask/);
});

// a working row that shares an own order's permId under another client is a conflict, so no buy goes out on a reading that could not tell the two orders apart.
test('Approved offline paper plan: a buy is refused when a working row of another client shares the permId of one of this journal\'s own orders', async t => {
  const { proposal } = ibkrInputs();
  const outcomes: Record<string, boolean> = {};
  for (const [name, sibling] of [['no sibling', null], ['sibling under another client', { orderId: 9, permId: 75000, status: 'Submitted' as const, filled: 0, remaining: 5, avgFillPrice: 0, clientId: 9, conId: 272093, account: ACCOUNT, action: 'BUY' as const }]] as const) {
    const { engine, state, placed } = ready(t, msftScript(1));
    await holdMsft(engine, state, 1, 1);
    if (sibling) state.statuses = [...state.statuses, sibling];
    const outcome = await engine.buy(proposal, BUY_CONTEXT()).catch((error: Error) => ({ admitted: false as const, reason: error.message }));
    outcomes[name] = outcome.admitted && 'verdict' in outcome && outcome.verdict.approved;
    assert.equal(placed.length, outcomes[name] ? 1 : 0, name);
  }
  assert.deepEqual(outcomes, { 'no sibling': true, 'sibling under another client': false });
});

// a bounded event order, not a proof of every interleaving. A reconnect lands after each of the first 14 Gateway calls of a tick that settles two buys; whichever call it follows, each saved intent is either as it was or wholly settled with one opening fill, and the next tick settles both exactly once and sends nothing twice.
test('Approved offline paper plan: a reconnect after any one of the first fourteen calls of a tick that settles two buys leaves each saved intent whole, and the next tick settles each exactly once', async () => {
  const MSFT_ASK = { ...MSFT_QUOTE, ask: 400, bid: 399.9 };
  let torn = 0, wholly = 0;
  for (let k = 1; k <= 14; k++) {
    const dir = mkdtempSync(join(tmpdir(), 'ibkr-paper-order-'));
    let runtime: ReturnType<typeof createIbkrPaperRuntime> | null = null;
    try {
      let count = 0, armed = false;
      const standIn = createGatewayStandIn({ contracts: [AAPL, MSFT], summary: SUMMARY, accountValues: ACCOUNT_VALUES, quotes: { 265598: AAPL_QUOTE, 272093: MSFT_ASK }, afterCall: () => { if (armed && ++count === k) { standIn.disconnect(); standIn.managedAccounts(ACCOUNT); } } });
      runtime = createIbkrPaperRuntime({ dataDir: join(dir, 'data-ibkr'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', now: () => NOW, protection: 'verified', askGate: () => true, clock: pacedClock() });
      standIn.managedAccounts(ACCOUNT);
      const { journal } = runtime.engine.standIn!;
      const { proposal } = ibkrInputs();
      const first = await runtime.engine.buy(proposal, BUY_CONTEXT());
      const msft = { ...proposal, symbol: 'MSFT', instrument: ibkrKey(272093), limitRate: 399.9 };
      const { input } = ibkrInputs();
      const second = await runtime.engine.buy(msft, { conId: 272093, ask: { ...verifiedAsk, ask: 400 }, bid: 399.9, plan: input.plan, signals: input.stock });
      assert.ok(first.admitted && 'intent' in first && first.intent && second.admitted && 'intent' in second && second.intent, `call ${k}: both buys saved an intent`);
      const ids = [first.intent!.id, second.intent!.id];
      const orders = standIn.placed.map(item => item.orders[0]);
      assert.equal(orders.length, 2);
      standIn.state.statuses = orders.flatMap((parent, i) => [{ orderId: parent.orderId, permId: 7100 + i, status: 'Filled' as const, filled: parent.totalQuantity, remaining: 0, avgFillPrice: parent.lmtPrice!, ...BUY_IDENTITY, conId: parent.orderId === orders[0].orderId ? 265598 : 272093 }]);
      standIn.state.executions = orders.map((parent, i) => ({ execId: `0000e0d5.65a1${i}.01.01`, orderId: parent.orderId, permId: 7100 + i, clientId: 3, conId: i === 0 ? 265598 : 272093, account: ACCOUNT, side: 'BOT' as const, shares: parent.totalQuantity, price: parent.lmtPrice!, at: '2026-12-04T15:00:01Z', commission: 1, commissionCurrency: 'USD' }));
      const pristine = ids.map(id => JSON.stringify([journal.get(id)!.state, journal.get(id)!.lookups, journal.get(id)!.detail]));
      armed = true;
      await runtime.tick();
      armed = false;
      assert.match(runtime.status().error ?? '', /changed during/, `call ${k}: interrupted tick failed for the reconnect`);
      ids.forEach((id, i) => {
        const row = journal.get(id)!, opens = journal.fills().filter(fill => fill.intentId === id && fill.kind === 'open');
        const unchanged = JSON.stringify([row.state, row.lookups, row.detail]) === pristine[i] && opens.length === 0;
        const settled = row.state === 'filled' && opens.length === 1;
        assert.ok(unchanged || settled, `call ${k}, intent ${i}: whole or untouched, never half written (${row.state}, ${row.lookups} lookups, ${row.detail ?? 'no detail'}, ${opens.length} fills)`);
        if (unchanged) torn++; else wholly++;
      });
      await runtime.tick();
      assert.equal(runtime.status().error, null, `call ${k}: recovery tick succeeded`);
      assert.equal(runtime.status().readings, 'current', `call ${k}: readings are current after recovery`);
      ids.forEach((id, i) => assert.equal(journal.fills().filter(fill => fill.intentId === id && fill.kind === 'open').length, 1, `call ${k}, intent ${i}: settled exactly once`));
      assert.equal(journal.unresolved().length, 0, `call ${k}: nothing left`);
      assert.equal(standIn.placed.length, 2, `call ${k}: nothing sent twice`);
    } finally {
      await runtime?.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }
  assert.ok(torn > 0 && wholly > 0, 'the bound reaches both an untouched and a settled outcome');
});

// when protection sells part of a lot and the app sells the rest, the saved journal records each exit once, with its own units, fees and reason.
test('Approved offline paper plan: a stop that sold part of the lot and a sale of the rest are two recorded exits, once each, and a second tick adds nothing', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-paper-split-'));
  const standIn = createGatewayStandIn({ contracts: [AAPL], summary: SUMMARY, accountValues: ACCOUNT_VALUES, quotes: { 265598: AAPL_QUOTE } });
  const runtime = createIbkrPaperRuntime({ dataDir: join(dir, 'data-ibkr'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', now: () => NOW, protection: 'verified', askGate: () => true, clock: pacedClock() });
  t.after(async () => { await runtime.stop(); rmSync(dir, { recursive: true, force: true }); });
  standIn.managedAccounts(ACCOUNT);
  const { proposal } = ibkrInputs();
  const { journal, broker } = runtime.engine.standIn!;
  assert.equal((await runtime.engine.buy(proposal, BUY_CONTEXT())).admitted, true);
  const parent = standIn.placed[0].orders[0], units = parent.totalQuantity;
  const exec = (orderId: number, permId: number, side: 'BOT' | 'SLD', shares: number, price: number, at: string, serial: string): IbExecution => ({ execId: `0000e0d5.65a12${serial}.01.01`, orderId, permId, clientId: 3, conId: 265598, account: ACCOUNT, side, shares, price, at, commission: 1, commissionCurrency: 'USD' });
  standIn.state.statuses = [
    { orderId: parent.orderId, permId: 7100, status: 'Filled', filled: units, remaining: 0, avgFillPrice: 238.5, ...BUY_IDENTITY },
    { orderId: parent.orderId + 1, permId: 7101, status: 'Submitted', filled: 1, remaining: units - 1, avgFillPrice: 233.7, ...SELL_IDENTITY },
    { orderId: parent.orderId + 2, permId: 7102, status: 'Submitted', filled: 0, remaining: units, avgFillPrice: 0, ...SELL_IDENTITY },
  ];
  standIn.state.executions = [exec(parent.orderId, 7100, 'BOT', units, 238.5, '2026-12-04T15:00:01Z', '01'), exec(parent.orderId + 1, 7101, 'SLD', 1, 233.7, '2026-12-04T15:10:00Z', '02')];
  await runtime.tick();
  // Gateway stops listing the buy before the sale is sized: the journal and the lot ledger keep what they saved, and the close still goes.
  standIn.state.executions = standIn.state.executions.filter(item => item.side === 'SLD');
  const close = await journal.submitClose(broker, parent.orderId, proposal.instrument);
  assert.equal(close.state, 'accepted');
  const sale = standIn.placed.at(-1)!.orders[0];
  assert.equal(sale.totalQuantity, units - 1, 'the sale takes only what the stop left');
  standIn.state.statuses = [...standIn.state.statuses, { orderId: sale.orderId, permId: 7103, status: 'Filled', filled: units - 1, remaining: 0, avgFillPrice: 235, ...SELL_IDENTITY }];
  standIn.state.executions = [...standIn.state.executions, exec(sale.orderId, 7103, 'SLD', units - 1, 235, '2026-12-04T15:20:00Z', '03')];
  await runtime.tick();
  // Worked from the fills: 20 bought at 238.5 with a fee of 1; the stop sold 1 at 233.7 (fee 1, plus one twentieth of the
  // buy's fee), the app sold 19 at 235 (fee 1, plus nineteen twentieths of the buy's fee). Both sum to the lot's -74.30.
  const saved = () => journal.fills().filter(row => row.kind === 'close').map(row => [row.units, row.price, row.feesUsd, row.exitReason, row.realizedPnlCents]);
  const exits = saved();
  assert.deepEqual(exits, [[19, 235, 1, null, -6845], [1, 233.7, 1.05, 'venue-stop-loss', -585]], 'each exit is recorded once, with its own units, fee, reason and result, after the buy left the window');
  assert.equal(exits.reduce((sum, row) => sum + Number(row[4]), 0), -7430);
  await runtime.tick();
  assert.deepEqual(saved(), exits, 'a second tick records nothing again');
  assert.equal(journal.unresolved().length, 0);
});

// a sale that fills part of the lot and is then cancelled is looked at once more only while its fee is missing; its fill is saved exactly once.
test('Approved offline paper plan: a sale cancelled after a partial fill saves that fill once, after its fee has been reported', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-paper-partial-sale-'));
  const standIn = createGatewayStandIn({ contracts: [AAPL], summary: SUMMARY, accountValues: ACCOUNT_VALUES, quotes: { 265598: AAPL_QUOTE } });
  const runtime = createIbkrPaperRuntime({ dataDir: join(dir, 'data-ibkr'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', now: () => NOW, protection: 'verified', askGate: () => true, clock: pacedClock() });
  t.after(async () => { await runtime.stop(); rmSync(dir, { recursive: true, force: true }); });
  standIn.managedAccounts(ACCOUNT);
  const { proposal } = ibkrInputs();
  const { journal, broker } = runtime.engine.standIn!;
  assert.equal((await runtime.engine.buy(proposal, BUY_CONTEXT())).admitted, true);
  const parent = standIn.placed[0].orders[0], units = parent.totalQuantity;
  const exec = (orderId: number, permId: number, side: 'BOT' | 'SLD', shares: number, price: number, at: string, serial: string, commission: number | null): IbExecution => ({ execId: `0000e0d5.65a12${serial}.01.01`, orderId, permId, clientId: 3, conId: 265598, account: ACCOUNT, side, shares, price, at, commission, commissionCurrency: commission === null ? null : 'USD' });
  standIn.state.statuses = [
    { orderId: parent.orderId, permId: 7100, status: 'Filled', filled: units, remaining: 0, avgFillPrice: 238.5, ...BUY_IDENTITY },
    { orderId: parent.orderId + 1, permId: 7101, status: 'Submitted', filled: 0, remaining: units, avgFillPrice: 0, ...SELL_IDENTITY },
    { orderId: parent.orderId + 2, permId: 7102, status: 'Submitted', filled: 0, remaining: units, avgFillPrice: 0, ...SELL_IDENTITY },
  ];
  standIn.state.executions = [exec(parent.orderId, 7100, 'BOT', units, 238.5, '2026-12-04T15:00:01Z', '01', 1)];
  await runtime.tick();
  assert.equal((await journal.submitClose(broker, parent.orderId, proposal.instrument)).state, 'accepted');
  const sale = standIn.placed.at(-1)!.orders[0];
  standIn.state.statuses = [...standIn.state.statuses, { orderId: sale.orderId, permId: 7103, status: 'Cancelled', filled: 5, remaining: units - 5, avgFillPrice: 235, ...SELL_IDENTITY }];
  const closes = () => journal.fills().filter(row => row.kind === 'close').map(row => [row.units, row.price, row.feesUsd, row.realizedPnlCents]);
  standIn.state.executions = [...standIn.state.executions, exec(sale.orderId, 7103, 'SLD', 5, 235, '2026-12-04T15:20:00Z', '03', null)];
  await runtime.tick();
  assert.deepEqual(closes(), [], 'a fill whose fee has not come is not saved, and the close is still looked up');
  standIn.state.executions = standIn.state.executions.map(item => item.side === 'SLD' ? { ...item, commission: 1, commissionCurrency: 'USD' } : item);
  await runtime.tick();
  // 5 sold at 235 against a cost of 238.5: -17.50, less the sale's fee of 1 and a quarter of the buy's fee of 1.
  assert.deepEqual(closes(), [[5, 235, 1, -1875]]);
  await runtime.tick();
  assert.deepEqual(closes(), [[5, 235, 1, -1875]], 'a later tick does not save it again');
  assert.deepEqual(journal.unresolved().map(item => item.state), ['terminal-partial']);
});

// the engine's own reconcile judges an answer against the bindings it would write before it writes any.
test('Approved offline paper plan: the engine\'s reconcile binds nothing when an execution names another permanent id than its order row', async t => {
  const { engine, state, placed } = ready(t, { summary: SUMMARY });
  assert.equal((await engine.buy(ibkrInputs().proposal, BUY_CONTEXT())).admitted, true);
  const parent = placed[0].orders[0];
  state.statuses = [{ orderId: parent.orderId, permId: 7100, status: 'Filled', filled: parent.totalQuantity, remaining: 0, avgFillPrice: 238.5, ...BUY_IDENTITY }];
  const execution: IbExecution = { execId: '0000e0d5.65a12345.01.01', orderId: parent.orderId, permId: 7999, clientId: 3, conId: 265598, account: ACCOUNT, side: 'BOT', shares: parent.totalQuantity, price: 238.5, at: '2026-12-04T15:00:01Z', commission: 1.4, commissionCurrency: 'USD' };
  state.executions = [execution];
  await assert.rejects(() => engine.reconcile(), /contradicts the identity/);
  assert.deepEqual(engine.standIn!.lots.bindings(), [], 'no binding was written');
  assert.deepEqual(engine.standIn!.lots.trustedExecutions(), []);
  state.executions = [{ ...execution, permId: 7100 }];
  assert.equal(await engine.reconcile(), 1);
});

// a round pinned to a connection that has ended starts no Gateway call and writes nothing to the journal or the lot ledger.
test('Approved offline paper plan: a reconcile or settle round pinned to an expired token starts no Gateway call and leaves the saved rows untouched', async t => {
  const { engine, state, calls, placed, disconnect, managedAccounts } = ready(t, { summary: SUMMARY });
  assert.equal((await engine.buy(ibkrInputs().proposal, BUY_CONTEXT())).admitted, true);
  const parent = placed[0].orders[0];
  state.statuses = [{ orderId: parent.orderId, permId: 7100, status: 'Filled', filled: parent.totalQuantity, remaining: 0, avgFillPrice: 238.5, ...BUY_IDENTITY }];
  state.executions = [{ execId: '0000e0d5.65a12345.01.01', orderId: parent.orderId, permId: 7100, clientId: 3, conId: 265598, account: ACCOUNT, side: 'BOT', shares: parent.totalQuantity, price: 238.5, at: '2026-12-04T15:00:01Z', commission: 1.4, commissionCurrency: 'USD' }];
  const journal = engine.standIn!.journal;
  const saved = () => JSON.stringify([journal.unresolved().map(item => [item.state, item.lookups, item.detail]), engine.standIn!.lots.bindings(), engine.standIn!.lots.trustedExecutions()]);
  const before = saved(), callsBefore = calls.length;
  const stale = engine.session.begin();
  disconnect();
  managedAccounts(ACCOUNT);
  await assert.rejects(() => engine.reconcile(stale), /changed|not current|ended/i);
  await assert.rejects(() => engine.settle(stale), /changed|not current|ended/i);
  assert.equal(calls.length, callsBefore, 'no Gateway call started on the old token');
  assert.equal(saved(), before, 'no row was written on the old token');
  assert.equal(await engine.reconcile(), 1, 'the same round on a current token settles');
});

// Source: the approved session rules (docs/ibkr-gateway-session.md): an unknown order settles by lookup after reconnect and is never sent again. The orders
// go through the risk engine, as the app sends them, and the process stops before Gateway acknowledges.
for (const side of ['buy', 'close'] as const) {
  for (const bound of [true, false]) {
    test(`a risk-approved ${side} cut off before its acknowledgement keeps its order number and ${bound ? 'settles from the completed list' : 'stays held without a bound permanent id'}`, async t => {
      const dir = mkdtempSync(join(tmpdir(), 'ibkr-paper-cut-off-'));
      const standIn = createGatewayStandIn({ contracts: [AAPL], summary: SUMMARY, accountValues: ACCOUNT_VALUES, quotes: { 265598: AAPL_QUOTE } });
      const clock = pacedClock();
      let today = NOW;
      const open = () => createIbkrPaperEngine({ dataDir: join(dir, 'data-ibkr'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', now: () => today, protection: 'verified', askGate: () => true, clock });
      let engine = open();
      t.after(() => { engine.close(); rmSync(dir, { recursive: true, force: true }); });
      standIn.managedAccounts(ACCOUNT);
      const { proposal } = ibkrInputs();
      const exec = (orderId: number, permId: number, execSide: 'BOT' | 'SLD', shares: number, serial: string): IbExecution => ({ execId: `0000e0d5.65a14${serial}.01.01`, orderId, permId, clientId: 3, conId: 265598, account: ACCOUNT, side: execSide, shares, price: 238.5, at: '2026-12-04T15:00:01Z', commission: 1, commissionCurrency: 'USD' });
      const place = standIn.gateway.place;
      // The write reaches Gateway and no answer ever comes back.
      const cutOff = () => { standIn.gateway.place = async (contract, orders, expect) => { await place(contract, orders, expect); return new Promise<never>(() => {}); }; };
      const reached = async (count: number) => { for (const end = Date.now() + 5000; standIn.placed.length < count; await new Promise<void>(resolve => setImmediate(resolve))) assert.ok(Date.now() < end, 'the write never reached Gateway'); };
      let units = 0;
      if (side === 'buy') {
        cutOff();
        void engine.buy(proposal, BUY_CONTEXT());
        await reached(1);
      } else {
        assert.equal((await engine.buy(proposal, BUY_CONTEXT())).admitted, true);
        const parent = standIn.placed[0].orders[0];
        units = parent.totalQuantity;
        standIn.state.statuses = [
          { orderId: parent.orderId, permId: 7100, status: 'Filled', filled: units, remaining: 0, avgFillPrice: 238.5, ...BUY_IDENTITY },
          { orderId: parent.orderId + 1, permId: 7101, status: 'Submitted', filled: 0, remaining: units, avgFillPrice: 0, ...SELL_IDENTITY },
          { orderId: parent.orderId + 2, permId: 7102, status: 'Submitted', filled: 0, remaining: units, avgFillPrice: 0, ...SELL_IDENTITY },
        ];
        standIn.state.executions = [exec(parent.orderId, 7100, 'BOT', units, '01')];
        await engine.tick();
        cutOff();
        // Past the hour in which the risk engine allows one order per stock.
        today = new Date(NOW.getTime() + 2 * 3_600_000);
        const { risk, journal, broker } = engine.standIn!;
        void risk.placeClose(journal, broker, { positionId: parent.orderId, instrument: proposal.instrument, symbol: 'AAPL', valueCents: units * 23850 }, { instrument: proposal.instrument, exchangeOpen: true, currentlyTradable: true });
        await reached(2);
      }
      standIn.gateway.place = place;
      const sent = standIn.placed.at(-1)!.orders[0];
      units ||= sent.totalQuantity;
      const sells = side === 'close';
      if (bound) engine.standIn!.lots.addBinding({ account: ACCOUNT, lotId: engine.standIn!.lots.intents()[0].lotId, clientId: 3, orderId: sent.orderId, permId: 7200, contractId: 265598, side: sells ? 'SLD' : 'BOT' });
      engine.close();
      engine = open();
      standIn.managedAccounts(ACCOUNT);
      const [held, ...others] = engine.standIn!.journal.unresolved();
      assert.deepEqual([others.length, held.kind, held.state, held.orderId], [0, sells ? 'close' : 'open', 'unknown', sent.orderId]);
      standIn.state.completed = [{ orderId: 0, completed: true, permId: 7200, status: 'Filled', filled: units, remaining: 0, avgFillPrice: 238.5, conId: 265598, account: ACCOUNT, action: sells ? 'SELL' : 'BUY' }];
      standIn.state.executions = [...standIn.state.executions, exec(sent.orderId, 7200, sells ? 'SLD' : 'BOT', units, '02')];
      const writes = standIn.placed.length;
      if (bound) await engine.tick();
      else await assert.rejects(() => engine.tick(), /not reconciled yet/);
      const settled = engine.standIn!.journal.get(held.id)!;
      assert.deepEqual([settled.state, settled.orderId], [bound ? (sells ? 'closed' : 'filled') : 'unknown', sent.orderId]);
      const fills = engine.standIn!.journal.fills().filter(row => row.kind === (sells ? 'close' : 'open')).map(row => [row.units, row.price]);
      assert.deepEqual(fills, bound ? [[units, 238.5]] : []);
      assert.equal(standIn.placed.length, writes, 'nothing was sent again');
    });
  }
}
