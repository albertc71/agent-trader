import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createGatewayStandIn } from './gateway-stand-in.ts';
import { createIbkrPaperEngine, IBKR_PAPER_DEFAULTS } from './paper-engine.ts';
import { ENVIRONMENT_DEFAULTS, claimStore, storeOwner } from '../../../environment.ts';
import { openRiskStore } from '../../../risk/store.ts';
import { openJournal } from '../../../orders/journal.ts';
import { AAPL_BUY, inputs, NOW } from '../../../risk/test-inputs.ts';
import type { CheckInputs, Proposal } from '../../../risk/engine.ts';
import { ibkrKey } from './venue.ts';
import { MAX_UNITS_PER_ORDER } from './paper-broker.ts';
import type { IbExecution, IbOrderStatus } from './gateway.ts';

const ACCOUNT = 'DU1234567';
const AAPL = { conId: 265598, symbol: 'AAPL', currency: 'USD', exchange: 'SMART' };

function engineIn(t: { after(fn: () => void): void }, script: Parameters<typeof createGatewayStandIn>[0] = {}, protection: 'verified' | 'unverified' = 'verified') {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-paper-engine-'));
  const standIn = createGatewayStandIn({ contracts: [AAPL], ...script });
  const engine = createIbkrPaperEngine({ dataDir: join(dir, 'data-ibkr'), gateway: standIn.gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', now: () => NOW, protection });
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
  assert.equal(new DatabaseSync(demoStore, { readOnly: true }).prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'store_environment'").get()!.n, 0);
});

test('Approved offline paper plan: the quote gate refuses every buy while ask provenance is unverified', async t => {
  const { engine, placed, calls } = engineIn(t);
  engine.session.onManagedAccounts(ACCOUNT);
  const { proposal, input } = ibkrInputs();
  assert.deepEqual(await engine.buy(proposal, input, staleAsk), { admitted: false, reason: 'IBKR ask is not verified fresh' });
  assert.deepEqual(placed, []);
  assert.deepEqual(calls, []);
});

test('Approved offline paper plan: no order passes the Demo caps, and a stock whose one share breaks a limit is not sent', async t => {
  let cases = 0;
  for (const price of [3.17, 24.9, 99.99, 238.53, 487.1, 1_999.5, 4_990, 4_999.99, 5_000.01, 6_000, 25_000]) {
    const { engine, placed, managedAccounts, state } = engineIn(t, { increments: [{ lowEdge: 0, increment: 0.01 }] });
    managedAccounts(ACCOUNT);
    const { proposal, input } = ibkrInputs(price);
    const result = await engine.parts.risk.placeBuy(engine.parts.journal, engine.broker, proposal, input);
    const capCents = Math.floor(input.account.equityCents * engine.parts.config.perStockPct / 100);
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
    await engine.parts.risk.placeBuy(engine.parts.journal, engine.broker, proposal, input).catch(() => {});
    assert.deepEqual(placed, [], String(answer));
    assert.ok(!calls.includes('place') && !calls.includes('nextOrderId'), String(answer));
  }
});

test('Approved offline paper plan: an unverified protection engine approves a buy on paper and sends nothing', async t => {
  const { engine, placed, managedAccounts } = engineIn(t, {}, 'unverified');
  managedAccounts(ACCOUNT);
  const { proposal, input } = ibkrInputs();
  await engine.parts.risk.placeBuy(engine.parts.journal, engine.broker, proposal, input).catch(() => {});
  assert.deepEqual(placed, []);
});

test('Approved offline paper plan: a filled buy becomes one journal-owned lot, reconciled before it can be sold, and the sale takes only that lot', async t => {
  const { engine, placed, state, managedAccounts, cancelled } = engineIn(t, { summary: [{ tag: 'TotalCashValue', value: '99000.00', currency: 'USD' }] });
  managedAccounts(ACCOUNT);
  const { proposal, input } = ibkrInputs();
  const result = await engine.parts.risk.placeBuy(engine.parts.journal, engine.broker, proposal, input);
  assert.equal(result.verdict.approved, true);
  const parent = placed[0].orders[0];
  const units = parent.totalQuantity;
  const status: IbOrderStatus = { orderId: parent.orderId, permId: 7100, status: 'Filled', filled: units, remaining: 0, avgFillPrice: 238.5 };
  const execution: IbExecution = { execId: '0000e0d5.65a12345.01.01', orderId: parent.orderId, permId: 7100, clientId: 3, conId: 265598, account: ACCOUNT, side: 'BOT', shares: units, price: 238.5, at: '2026-12-04T15:00:01Z', commission: 1.4, commissionCurrency: 'USD' };
  state.statuses = [status]; state.executions = [execution];
  assert.equal((await engine.broker.lookupOpen({ orderId: parent.orderId, instrument: proposal.instrument })).state, 'filled');
  await assert.rejects(() => engine.broker.portfolio(), /not reconciled/);
  assert.equal(await engine.reconcile(), 1);
  const portfolio = await engine.broker.portfolio();
  assert.deepEqual(portfolio.positions, [{ positionId: parent.orderId, instrument: proposal.instrument, units, openRate: null, stopLossRate: null, takeProfitRate: null }]);
  const sale = await engine.broker.close(parent.orderId, proposal.instrument, 'close-1');
  assert.deepEqual(cancelled, [parent.orderId + 1, parent.orderId + 2]);
  assert.equal(placed.at(-1)!.orders[0].totalQuantity, units);
  assert.ok(sale.orderId > parent.orderId);
  assert.equal(engine.parts.lots.bindings().length, 1);
});

test('Approved offline paper plan: a trusted execution Gateway later reports differently blocks the lot until a person looks', async t => {
  const { engine, placed, state, managedAccounts } = engineIn(t, { summary: [{ tag: 'TotalCashValue', value: '99000.00', currency: 'USD' }] });
  managedAccounts(ACCOUNT);
  const { proposal, input } = ibkrInputs();
  await engine.parts.risk.placeBuy(engine.parts.journal, engine.broker, proposal, input);
  const parent = placed[0].orders[0];
  const units = parent.totalQuantity;
  const execution: IbExecution = { execId: '0000e0d5.65a12345.01.01', orderId: parent.orderId, permId: 7100, clientId: 3, conId: 265598, account: ACCOUNT, side: 'BOT', shares: units, price: 238.5, at: '2026-12-04T15:00:01Z', commission: 1.4, commissionCurrency: 'USD' };
  state.statuses = [{ orderId: parent.orderId, permId: 7100, status: 'Filled', filled: units, remaining: 0, avgFillPrice: 238.5 }];
  state.executions = [execution];
  await engine.broker.lookupOpen({ orderId: parent.orderId, instrument: proposal.instrument });
  await engine.reconcile();
  state.executions = [{ ...execution, shares: units - 1 }];
  await assert.rejects(() => engine.broker.portfolio(), /changed since it was trusted/);
  await assert.rejects(() => engine.reconcile(), /Trusted execution changed/);
});
