import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { NotSentError, BrokerUnconfirmedError } from '../../errors.ts';
import type { OpenOrder } from '../../adapter.ts';
import { createGatewayStandIn } from './gateway-stand-in.ts';
import { createPaperIbkrBroker } from './paper-broker.ts';
import { createPaperSession } from './paper-session.ts';
import type { IbExecution, IbOrderStatus } from './gateway.ts';
import { asLotLedger, openRecordedJournal } from './recorded-stores.ts';
import { bindOwnOrders, reconcileOwn } from './own-orders.ts';
import { ibkrKey } from './venue.ts';

const ACCOUNT = 'DU1234567';
const AAPL = { conId: 265598, symbol: 'AAPL', currency: 'USD', exchange: 'SMART' };
const order: OpenOrder = { symbol: 'AAPL', instrument: ibkrKey(265598), units: 4, limitRate: 238.5, stopLossRate: 233.74, takeProfitRate: 248.05 };
// lateFill: the stop reports a partial fill before its execution is listed; deliver lists it. lateRow: a row
// reporting the stop working again appears after the last read, at the moment the sale is dispatched. closeTwice: two
// closes started together. restart reopens the journal file, so reservations and intents come back from disk.
const EVENTS = ['disconnect', 'confirm', 'stopFill', 'lateFill', 'lateRow', 'deliver', 'restart', 'close', 'closeTwice', 'reconcile'] as const;
type Event = typeof EVENTS[number];

const status = (orderId: number, state: IbOrderStatus['status'], filled: number): IbOrderStatus => ({ orderId, permId: 7000 + orderId, status: state, filled, remaining: 4 - filled, avgFillPrice: 238.5, clientId: 3, conId: 265598, account: ACCOUNT, action: orderId === 100 ? 'BUY' : 'SELL' });
const execution = (orderId: number, side: 'BOT' | 'SLD', shares: number): IbExecution => ({ execId: `0000e0d5.65a1${orderId}.01.01`, orderId, permId: 7000 + orderId, clientId: 3, conId: 265598, account: ACCOUNT, side, shares, price: 238.5, at: '2026-12-09T15:00:01Z', commission: 1, commissionCurrency: 'USD' });

// Rule (review of the offline paper engine): in every serial order of these events, a sale is written only
// while the connection is confirmed, at most once per lot, and never for more than the lot holds, counting
// a stop fill Gateway has reported even when its execution is not listed yet. This is bounded testing of
// serial event sequences against a stand-in, not a model check of every interleaving of concurrent steps.
// Bounded sequences were chosen over a written event-order spec because the rule lives in the real broker, ledger and
// stand-in dispatch together, and a spec of them would restate the code; each guard has a break that fails it.
function run(sequence: readonly Event[]) {
  const folder = mkdtempSync(join(tmpdir(), 'ibkr-sequence-'));
  const file = join(folder, 'lots.sqlite');
  let lots = openRecordedJournal(file);
  let ledger = asLotLedger(lots);
  const pending: IbExecution[] = [];
  const standIn = createGatewayStandIn({ contracts: [AAPL] });
  let nowMs = 1_700_000_000_000;
  const clock = { now: () => nowMs, sleep: async (ms: number) => { nowMs += ms; } };
  let session = createPaperSession(ACCOUNT);
  const wire = () => { standIn.gateway.onManagedAccounts(accounts => session.onManagedAccounts(accounts)); standIn.gateway.onDisconnect(() => session.onDisconnect()); };
  const makeBroker = () => createPaperIbkrBroker({ gateway: standIn.gateway, session, ledger, clientId: 3, baseCurrency: 'USD', protection: 'verified', clock });
  wire();
  let broker = makeBroker();
  const violations: string[] = [];
  const sales: { quantity: number; confirmed: boolean; stopSold: number }[] = [];
  const base = standIn;
  const originalPlace = base.gateway.place;
  let lateRow = false;
  let lateRowAccepted = false;
  // The sale goes to the stand-in with the expectation the broker built, so the dispatch guard is the one under
  // test; a sale counts only once the stand-in accepted it.
  base.gateway.place = async (contract, orders, expect) => {
    const sell = orders[0].action === 'SELL' && orders[0].orderType === 'MKT';
    if (sell && lateRow) base.state.completed = [...base.state.completed, { ...status(101, 'Submitted', 0), orderId: 0, completed: true, clientId: undefined }];
    const stopSold = base.state.statuses.filter(item => item.orderId === 101 || item.orderId === 102).reduce((sum, item) => sum + item.filled, 0);
    await originalPlace(contract, orders, expect);
    if (!sell) return;
    sales.push({ quantity: orders[0].totalQuantity, confirmed: session.isConfirmed(), stopSold });
    if (lateRow) lateRowAccepted = true;
  };
  return (async () => {
    standIn.managedAccounts(ACCOUNT);
    await broker.open(order, 'a');
    base.state.statuses = [status(100, 'Filled', 4), status(101, 'Submitted', 0), status(102, 'Submitted', 0)];
    base.state.executions = [execution(100, 'BOT', 4)];
    bindOwnOrders(ledger, base.state.statuses, base.state.executions); reconcileOwn(ACCOUNT, base.state.executions, ledger);
    for (const event of sequence) {
      try {
        if (event === 'disconnect') standIn.disconnect();
        else if (event === 'confirm') standIn.managedAccounts(ACCOUNT);
        else if (event === 'restart') { standIn.disconnect(); lots.close(); lots = openRecordedJournal(file); ledger = asLotLedger(lots); session = createPaperSession(ACCOUNT); wire(); broker = makeBroker(); }
        else if (event === 'lateFill') {
          const stop = base.state.statuses.find(item => item.orderId === 101)!;
          if (stop.status === 'Submitted') { Object.assign(stop, status(101, 'Filled', 2)); pending.push(execution(101, 'SLD', 2)); }
        } else if (event === 'lateRow') lateRow = true;
        else if (event === 'deliver') base.state.executions.push(...pending.splice(0));
        else if (event === 'closeTwice') {
          const both = await Promise.allSettled([broker.close(100, order.instrument, 'c'), broker.close(100, order.instrument, 'd')]);
          for (const item of both) if (item.status === 'rejected') throw item.reason;
        }
        else if (event === 'stopFill') {
          const stop = base.state.statuses.find(item => item.orderId === 101)!;
          if (stop.status === 'Submitted') { Object.assign(stop, status(101, 'Filled', 4)); base.state.executions.push(execution(101, 'SLD', 4)); }
        } else if (event === 'reconcile') { if (session.isConfirmed()) { bindOwnOrders(ledger, base.state.statuses, base.state.executions); reconcileOwn(ACCOUNT, base.state.executions, ledger); } }
        else await broker.close(100, order.instrument, 'c');
      } catch (error) {
        // A refusal is the expected answer to an event that cannot be served; anything else is a defect.
        if (!(error instanceof NotSentError || error instanceof BrokerUnconfirmedError || (error instanceof Error && /not confirmed|not reconciled|not in the trusted executions|lacks trusted baseline|already open|nothing left|owns no such lot|rows disagree|changed after the sale was sized/.test(error.message)))) violations.push(`${event}: ${String(error)}`);
      }
    }
    if (lateRowAccepted) violations.push('sale accepted after a row reported the stop working again');
    if (sales.length > 1) violations.push('lot sold more than once');
    for (const sale of sales) {
      if (!sale.confirmed) violations.push('sale written while the connection was unconfirmed');
      if (sale.quantity + sale.stopSold > 4) violations.push(`sale of ${sale.quantity} after ${sale.stopSold} sold by the stop`);
    }
    lots.close();
    rmSync(folder, { recursive: true, force: true });
    return violations;
  })();
}

test('Approved offline paper plan: no serial order of up to three events from reconnect, confirm, stop fill, late partial fill, restart, close, overlapping close, late working row and reconcile sells a lot twice, unconfirmed or beyond what it holds', async () => {
  let sequences = 0;
  const walk = async (prefix: Event[], depth: number): Promise<void> => {
    const found = await run(prefix);
    assert.deepEqual(found, [], prefix.join(' > '));
    sequences++;
    if (depth === 0) return;
    for (const event of EVENTS) await walk([...prefix, event], depth - 1);
  };
  await walk([], 3);
  assert.equal(sequences, 1 + 10 + 100 + 1000);
});
