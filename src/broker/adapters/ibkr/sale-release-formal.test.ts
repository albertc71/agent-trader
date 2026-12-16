// Bounded check of when a lot's sale reservation is freed, run on the real paper broker, as the trading loop wraps it,
// over a stand-in Gateway. The rules come from the ask that when IBKR cancels or rejects a lot's sale with nothing
// filled, the reservation is released so a later close can sell the lot, while a sale that is still working or filled
// keeps the lot reserved; from the ask that once a person resolves a close IBKR ended part-filled, the engine can sell
// the unsold rest, sized from the units left; and from VISION.md: a close is never assumed to have gone through, or
// not, until the broker confirms it.
//
// Rules, each checked in every case:
// 1. The lookup of a lot's sale frees the lot's reservation exactly when IBKR shows that sale ended, cancelled or
//    rejected, with nothing filled and no execution of it reported, or cancelled after it filled part or all of the
//    lot with every execution of it reported with its fee; a sale that works, filled the lot, ended with a fill that
//    cannot be valued yet or cannot be read, and a lookup whose connection dropped, even after its last read, leave the
//    lot reserved, and no second sale goes out.
// 2. Once freed, the next close sends one sale of the shares the lot has left, every share when the ended sale sold
//    none, and no sale when it sold them all.
// 3. A later lookup of the ended sale never frees the reservation that next close holds: a further close is refused.
//
// Bound: one held lot of 4 shares whose first close cancelled its stop and target and sent a sale, with that sale as
// IBKR then shows it, in every combination of: how IBKR lists it (not at all, as an open order, or only as a
// completed order), its status (each of the eight IBKR order statuses), how much it filled (0, 1 or all 4 shares),
// the executions IBKR reports for it (none, one with its fee, one whose fee is not reported yet), whether a second
// row claims its order number under another permanent id, whether IBKR answers the contract read the lookup values a
// fill with, and whether the connection drops during the lookup (not at all, as its last Gateway read answers, or
// after that read, as the lookup reads its own trusted executions).
// IBKR's position in the stock always matches what the lot holds; part-sold-resale-formal.test.ts checks the close
// against a position that does not. Not reached: a real Gateway's timing and its own handling of cancels and rejects,
// lots of more than one buy, a sale that ends while a second lookup of it is running, and the journal, which holds a
// part-filled close for a person to resolve before any later close of the position (part-sold-resale.test.ts).

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { OpenOrder } from '../../adapter.ts';
import { createGatewayStandIn } from './gateway-stand-in.ts';
import type { IbExecution, IbOrderStatus, IbOrderStatusName } from './gateway.ts';
import { createIbkrLoopBroker } from './paper-loop.ts';
import { createPaperSession } from './paper-session.ts';
import { asLotLedger, openRecordedJournal } from './recorded-stores.ts';
import { ibkrKey } from './venue.ts';

const ACCOUNT = 'DU1234567';
const AAPL = { conId: 265598, symbol: 'AAPL', currency: 'USD', exchange: 'SMART' };
const OPEN: OpenOrder = { symbol: 'AAPL', instrument: ibkrKey(265598), units: 4, limitRate: 238.5, stopLossRate: 233.74, takeProfitRate: 248.05 };
const SUMMARY = [{ tag: 'TotalCashValue', value: '90000.00', currency: 'USD' }, { tag: 'NetLiquidation', value: '100000.00', currency: 'USD' }];
const pacedClock = () => { let paced = 0; return { now: () => paced, sleep: async (ms: number) => { paced += ms; } }; };
const SALE_PERM = 7300;

const STATUSES: IbOrderStatusName[] = ['PendingSubmit', 'PreSubmitted', 'Submitted', 'PendingCancel', 'Cancelled', 'ApiCancelled', 'Inactive', 'Filled'];
type Listed = 'not listed' | 'open order' | 'completed order';
type Executions = 'none' | 'with fee' | 'fee not reported';
type Drop = 'no' | 'as the last read answers' | 'after the last read';
interface Case { listed: Listed; status: IbOrderStatusName; filled: 0 | 1 | 4; executions: Executions; conflict: boolean; contract: boolean; drop: Drop }
const DROPS: Drop[] = ['no', 'as the last read answers', 'after the last read'];

// IBKR documents Cancelled, ApiCancelled and Inactive as an order that ended unexecuted or rejected; nothing else
// ended a sale with nothing sold. Only a cancel ends a sale that sold part of the lot: a rejected one sells nothing.
const ENDED_UNSOLD: IbOrderStatusName[] = ['Cancelled', 'ApiCancelled', 'Inactive'];
const CANCELLED: IbOrderStatusName[] = ['Cancelled', 'ApiCancelled'];
// A sale that sold shares is freed only once its fill can be valued, which needs the contract read.
const frees = (c: Case) => c.listed !== 'not listed' && !c.conflict && c.drop === 'no' && (
  (ENDED_UNSOLD.includes(c.status) && c.filled === 0 && c.executions === 'none')
  || (CANCELLED.includes(c.status) && c.filled > 0 && c.executions === 'with fee' && c.contract));

function* cases(): Generator<Case> {
  for (const drop of DROPS) {
    yield { listed: 'not listed', status: 'Submitted', filled: 0, executions: 'none', conflict: false, contract: true, drop };
    for (const listed of ['open order', 'completed order'] as Listed[]) for (const status of STATUSES) for (const filled of [0, 1, 4] as const)
      for (const executions of ['none', 'with fee', 'fee not reported'] as Executions[]) for (const conflict of [false, true]) for (const contract of [true, false])
        yield { listed, status, filled, executions, conflict, contract, drop };
  }
}

async function run(path: string, c: Case) {
  // IBKR's position in the stock, kept equal to what the lot holds once a sale's executions are reported.
  const positions = [{ account: ACCOUNT, conId: 265598, pos: 4, avgCost: 238.85 }];
  const standIn = createGatewayStandIn({ contracts: [AAPL], summary: SUMMARY, positions });
  const session = createPaperSession(ACCOUNT);
  standIn.gateway.onManagedAccounts(accounts => session.onManagedAccounts(accounts));
  standIn.gateway.onDisconnect(() => session.onDisconnect());
  const lots = openRecordedJournal(path);
  const ledger = asLotLedger(lots);
  // Armed, the next read of the trusted executions drops the link: the lookup reads them after its last Gateway read
  // and its last checked write, so only the check on the release itself stands between that drop and a freed lot.
  let dropOnTrustedRead = false;
  const watched = { ...ledger, trustedExecutions: () => { if (dropOnTrustedRead) { dropOnTrustedRead = false; standIn.disconnect(); } return ledger.trustedExecutions(); } };
  const broker = createIbkrLoopBroker({ gateway: standIn.gateway, session, ledger: watched, clientId: 3, baseCurrency: 'USD', protection: 'verified', clock: pacedClock() });
  // The reservation as the lot store holds it on disk, read beside the engine rather than through it.
  const reservation = () => { const db = new DatabaseSync(path, { readOnly: true }); try { const row = db.prepare('SELECT order_id FROM recorded_sales WHERE lot_id = ?').get('lot-100') as { order_id: number | null } | undefined; return row && { order_id: row.order_id }; } finally { db.close(); } };
  const sales = () => standIn.placed.filter(item => item.orders[0].orderType === 'MKT').map(item => ({ orderId: item.orders[0].orderId, units: item.orders[0].totalQuantity }));
  try {
    standIn.managedAccounts(ACCOUNT);
    await broker.open(OPEN, 'buy');
    const sellRow = (orderId: number, permId: number, status: IbOrderStatusName, filled: number): IbOrderStatus => ({ orderId, permId, status, filled, remaining: 4 - filled, avgFillPrice: filled > 0 ? 236 : 0, clientId: 3, conId: 265598, account: ACCOUNT, action: 'SELL' });
    standIn.state.statuses = [{ ...sellRow(100, 7100, 'Filled', 4), action: 'BUY', avgFillPrice: 238.5 }, sellRow(101, 7101, 'Submitted', 0), sellRow(102, 7102, 'Submitted', 0)];
    standIn.state.executions = [{ execId: '0000e0d5.65a12345.01.01', orderId: 100, permId: 7100, clientId: 3, conId: 265598, account: ACCOUNT, side: 'BOT', shares: 4, price: 238.5, at: '2026-12-09T15:00:01Z', commission: 1.4, commissionCurrency: 'USD' }];
    await broker.reading();
    const first = await broker.close(100, OPEN.instrument, 'close');
    // IBKR lists the sale working first, as it would once it received it, so the journal binds its permanent id.
    if (c.listed !== 'not listed') {
      standIn.state.statuses.push(sellRow(first.orderId, SALE_PERM, 'Submitted', 0));
      await broker.reading();
    }
    // Then IBKR shows the sale as this case has it.
    standIn.state.statuses = standIn.state.statuses.filter(item => item.orderId !== first.orderId);
    if (c.listed !== 'not listed') {
      const row = sellRow(first.orderId, SALE_PERM, c.status, c.filled);
      if (c.listed === 'open order') standIn.state.statuses.push(row);
      else standIn.state.completed.push({ ...row, orderId: 0, clientId: undefined, completed: true });
      if (c.conflict) standIn.state.statuses.push(sellRow(first.orderId, SALE_PERM + 50, c.status, c.filled));
    }
    if (c.executions !== 'none') {
      const shares = Math.max(c.filled, 1);
      const fill: IbExecution = { execId: '0000e0d5.65a12400.01.01', orderId: first.orderId, permId: SALE_PERM, clientId: 3, conId: 265598, account: ACCOUNT, side: 'SLD', shares, price: 236, at: '2026-12-09T16:00:01Z', commission: c.executions === 'with fee' ? 1 : null, commissionCurrency: c.executions === 'with fee' ? 'USD' : null };
      standIn.state.executions.push(fill);
      positions[0].pos = 4 - shares;
    }
    const contract = standIn.gateway.contract;
    if (!c.contract) standIn.gateway.contract = async () => null;
    if (c.drop !== 'no') {
      const executions = standIn.gateway.executions;
      let reads = 0;
      // The lookup reconciles once and then reads executions again for the lot, its last Gateway read.
      standIn.gateway.executions = async () => {
        const answer = await executions();
        if ((reads += 1) === 2) { if (c.drop === 'as the last read answers') standIn.disconnect(); else dropOnTrustedRead = true; }
        return answer;
      };
      await broker.lookupClose(first.orderId).catch(() => undefined);
      dropOnTrustedRead = false;
      standIn.gateway.executions = executions;
      standIn.managedAccounts(ACCOUNT);
    } else {
      await broker.lookupClose(first.orderId).catch(() => undefined);
    }
    standIn.gateway.contract = contract;
    const afterLookup = reservation();
    const second = await broker.close(100, OPEN.instrument, 'close again').then(answer => answer, () => null);
    const afterSecond = sales();
    let third: unknown = null;
    if (second) {
      await broker.lookupClose(first.orderId).catch(() => undefined);
      third = await broker.close(100, OPEN.instrument, 'close a third time').then(answer => answer, () => null);
    }
    return { firstSale: first.orderId, afterLookup, second, afterSecond, third, afterThird: sales(), finalReservation: reservation() };
  } finally {
    lots.close();
  }
}

test('a lookup frees a lot\'s sale reservation only for a sale IBKR ended unfilled or cancelled after a valued part fill, the next close sells what is left once, and the ended sale never frees it again', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ibkr-sale-release-formal-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let count = 0;
  let freed = 0;
  for (const c of cases()) {
    count += 1;
    const name = `${c.listed}, ${c.status}, ${c.filled} filled, executions ${c.executions}${c.conflict ? ', a conflicting row' : ''}${c.contract ? '' : ', contract unreadable'}${c.drop === 'no' ? '' : `, link drops ${c.drop}`}`;
    const result = await run(join(root, `${count}.sqlite`), c);
    if (frees(c)) {
      freed += 1;
      // Rule 1.
      assert.equal(result.afterLookup, undefined, `${name}: the lookup left the lot reserved`);
      // Rule 2.
      const left = 4 - c.filled;
      if (left === 0) {
        assert.equal(result.second, null, `${name}: a close of a lot with nothing left went through`);
        assert.deepEqual(result.afterSecond, [{ orderId: result.firstSale, units: 4 }], `${name}: a sale of a lot with nothing left went out`);
        assert.equal(result.finalReservation, undefined, `${name}: the refused close left the lot reserved`);
        continue;
      }
      assert.ok(result.second, `${name}: the next close was refused`);
      assert.deepEqual(result.afterSecond.slice(1), [{ orderId: result.second.orderId, units: left }], `${name}: the next close did not send one sale of the lot's ${left} shares left`);
      // Rule 3.
      assert.equal(result.third, null, `${name}: a further close went through while the next close's sale stood`);
      assert.deepEqual(result.afterThird, result.afterSecond, `${name}: a further sale went out`);
      assert.deepEqual(result.finalReservation, { order_id: result.second.orderId }, `${name}: the next close's reservation was freed`);
    } else {
      // Rule 1.
      assert.deepEqual(result.afterLookup, { order_id: result.firstSale }, `${name}: the lot is no longer reserved for its first sale`);
      assert.equal(result.second, null, `${name}: a second close went through`);
      assert.deepEqual(result.afterSecond, [{ orderId: result.firstSale, units: 4 }], `${name}: a second sale went out`);
    }
  }
  assert.equal(count, DROPS.length * (1 + 2 * STATUSES.length * 3 * 3 * 2 * 2));
  // Listed two ways: each ending with nothing sold, whether or not the contract reads, and a cancel after selling 1 or
  // all 4 shares with the contract read.
  assert.equal(freed, 2 * (ENDED_UNSOLD.length * 2 + CANCELLED.length * 2));
});
