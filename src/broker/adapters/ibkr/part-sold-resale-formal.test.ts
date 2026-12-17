// Bounded check of the sale of a part-sold lot's unsold rest, run on the real paper broker, as the trading loop wraps
// it, over a stand-in Gateway. The rule comes from the ask that once a person resolves a close IBKR ended part-filled,
// the engine sells the unsold rest sized from the units left, while that rest was left to the person meanwhile; and
// from VISION.md: a Real engine values, limits and closes only the positions its own orders opened. A person handed the
// rest may have sold it by hand, which only IBKR's position in the stock shows, and a sale of shares the account no
// longer holds would open a short position.
//
// Rule, checked in every case: after a sale of a 4-share lot filled part of it and IBKR cancelled the rest, the next
// close of the lot sends one sale of exactly the shares left exactly when IBKR's position in the stock, in this
// engine's account, is at least the shares this engine's lots in that stock hold; otherwise it sends nothing and
// leaves the lot free, so a close after the position reads right again sells the rest once. IBKR keeps one net
// position per account and stock, so when its answer lists that position more than once, the shares held are not
// known and the close sends nothing either.
//
// Bound: every combination of how much the first sale filled (1, 2 or 3 shares), IBKR's position row for this account
// and stock (none, or 0 to 8 shares), whether IBKR lists that row a second time (no; again with the same shares; or
// again with other shares: those this engine's lots hold, or none when the first row already says that), whether
// this engine holds a second lot of 2 shares in the same stock, which other position rows IBKR lists (none, 10 shares
// of the stock in another account, or 10 shares of another stock in this account), and how IBKR lists the ended sale
// (as an open order or only as a completed order). Not reached: a sale by hand between the position read and the
// sale's dispatch, which no read before the send can see; a lot whose earlier sale sold nothing, which the journal
// settles itself and which is sold without this check, as any first close is; and a real Gateway's own position
// timing.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { OpenOrder } from '../../adapter.ts';
import { NotSentError } from '../../errors.ts';
import { createGatewayStandIn } from './gateway-stand-in.ts';
import type { IbOrderStatus, IbOrderStatusName } from './gateway.ts';
import { createIbkrLoopBroker } from './paper-loop.ts';
import { createPaperSession } from './paper-session.ts';
import { asLotLedger, openRecordedJournal } from './recorded-stores.ts';
import { ibkrKey } from './venue.ts';

const ACCOUNT = 'DU1234567';
const OTHER_ACCOUNT = 'DU7654321';
const AAPL = { conId: 265598, symbol: 'AAPL', currency: 'USD', exchange: 'SMART' };
const MSFT = { conId: 272093, symbol: 'MSFT', currency: 'USD', exchange: 'SMART' };
const OPEN: OpenOrder = { symbol: 'AAPL', instrument: ibkrKey(265598), units: 4, limitRate: 238.5, stopLossRate: 233.74, takeProfitRate: 248.05 };
const SUMMARY = [{ tag: 'TotalCashValue', value: '90000.00', currency: 'USD' }, { tag: 'NetLiquidation', value: '100000.00', currency: 'USD' }];
const pacedClock = () => { let paced = 0; return { now: () => paced, sleep: async (ms: number) => { paced += ms; } }; };
const SALE_PERM = 7300;

type Others = 'none' | 'another account' | 'another stock';
type Again = 'no' | 'same shares' | 'other shares';
interface Case { sold: 1 | 2 | 3; position: number | null; again: Again; secondLot: boolean; others: Others; listed: 'open order' | 'completed order' }

function* cases(): Generator<Case> {
  for (const sold of [1, 2, 3] as const) for (const position of [null, 0, 1, 2, 3, 4, 5, 6, 7, 8])
    for (const again of (position === null ? ['no'] : ['no', 'same shares', 'other shares']) as Again[]) for (const secondLot of [false, true])
      for (const others of ['none', 'another account', 'another stock'] as Others[]) for (const listed of ['open order', 'completed order'] as const) yield { sold, position, again, secondLot, others, listed };
}

async function run(path: string, c: Case) {
  const positions: { account: string; conId: number; pos: number; avgCost: number }[] = [];
  const standIn = createGatewayStandIn({ contracts: [AAPL, MSFT], summary: SUMMARY, positions });
  const session = createPaperSession(ACCOUNT);
  standIn.gateway.onManagedAccounts(accounts => session.onManagedAccounts(accounts));
  standIn.gateway.onDisconnect(() => session.onDisconnect());
  const lots = openRecordedJournal(path);
  const broker = createIbkrLoopBroker({ gateway: standIn.gateway, session, ledger: asLotLedger(lots), clientId: 3, baseCurrency: 'USD', protection: 'verified', clock: pacedClock() });
  const reservation = () => { const db = new DatabaseSync(path, { readOnly: true }); try { const found = db.prepare('SELECT order_id FROM recorded_sales WHERE lot_id = ?').get('lot-100') as { order_id: number | null } | undefined; return found && { order_id: found.order_id }; } finally { db.close(); } };
  const sales = () => standIn.placed.filter(item => item.orders[0].orderType === 'MKT').map(item => item.orders[0].totalQuantity);
  const row = (orderId: number, permId: number, action: 'BUY' | 'SELL', status: IbOrderStatusName, filled: number, total: number): IbOrderStatus =>
    ({ orderId, permId, status, filled, remaining: total - filled, avgFillPrice: filled > 0 ? 238.5 : 0, clientId: 3, conId: 265598, account: ACCOUNT, action });
  const ours = (4 - c.sold) + (c.secondLot ? 2 : 0);
  const setPosition = (pos: number | null, again: Again = 'no') => {
    positions.length = 0;
    if (pos !== null) positions.push({ account: ACCOUNT, conId: 265598, pos, avgCost: 238.85 });
    if (pos !== null && again !== 'no') positions.push({ account: ACCOUNT, conId: 265598, pos: again === 'same shares' ? pos : pos === ours ? 0 : ours, avgCost: 238.85 });
    if (c.others === 'another account') positions.push({ account: OTHER_ACCOUNT, conId: 265598, pos: 10, avgCost: 238.85 });
    if (c.others === 'another stock') positions.push({ account: ACCOUNT, conId: 272093, pos: 10, avgCost: 410 });
  };
  try {
    standIn.managedAccounts(ACCOUNT);
    await broker.open(OPEN, 'buy');
    standIn.state.statuses = [row(100, 7100, 'BUY', 'Filled', 4, 4), row(101, 7101, 'SELL', 'Submitted', 0, 4), row(102, 7102, 'SELL', 'Submitted', 0, 4)];
    standIn.state.executions = [{ execId: '0000e0d5.65a12345.01.01', orderId: 100, permId: 7100, clientId: 3, conId: 265598, account: ACCOUNT, side: 'BOT', shares: 4, price: 238.5, at: '2026-12-09T15:00:01Z', commission: 1.4, commissionCurrency: 'USD' }];
    if (c.secondLot) {
      // A second lot of the same stock, bought later and still protected, under order numbers 103 to 105.
      await broker.open({ ...OPEN, units: 2 }, 'buy again');
      standIn.state.statuses.push(row(103, 7103, 'BUY', 'Filled', 2, 2), row(104, 7104, 'SELL', 'Submitted', 0, 2), row(105, 7105, 'SELL', 'Submitted', 0, 2));
      standIn.state.executions.push({ execId: '0000e0d5.65a12346.01.01', orderId: 103, permId: 7103, clientId: 3, conId: 265598, account: ACCOUNT, side: 'BOT', shares: 2, price: 238.5, at: '2026-12-09T15:10:01Z', commission: 1, commissionCurrency: 'USD' });
    }
    setPosition(4 + (c.secondLot ? 2 : 0));
    await broker.reading();
    const first = await broker.close(100, OPEN.instrument, 'close');
    standIn.state.statuses.push(row(first.orderId, SALE_PERM, 'SELL', 'Submitted', 0, 4));
    await broker.reading();
    // IBKR fills part of the sale and cancels the rest.
    standIn.state.statuses = standIn.state.statuses.filter(item => item.orderId !== first.orderId);
    const ended = row(first.orderId, SALE_PERM, 'SELL', 'Cancelled', c.sold, 4);
    if (c.listed === 'open order') standIn.state.statuses.push(ended);
    else standIn.state.completed.push({ ...ended, orderId: 0, clientId: undefined, completed: true });
    standIn.state.executions.push({ execId: '0000e0d5.65a12400.01.01', orderId: first.orderId, permId: SALE_PERM, clientId: 3, conId: 265598, account: ACCOUNT, side: 'SLD', shares: c.sold, price: 236, at: '2026-12-09T16:00:01Z', commission: 1, commissionCurrency: 'USD' });
    const looked = await broker.lookupClose(first.orderId);
    assert.equal(looked.state, 'terminal-partial');
    // IBKR's position as this case has it, then the close of the rest.
    setPosition(c.position, c.again);
    const before = sales().length;
    const second = await broker.close(100, OPEN.instrument, 'close the rest').then(answer => answer, (error: unknown) => error);
    const afterSecond = sales().slice(before);
    const afterSecondReservation = reservation();
    // The position reads right again: the rest is sold, once, only if it was not already.
    setPosition(ours);
    const third = await broker.close(100, OPEN.instrument, 'close the rest again').then(answer => answer, (error: unknown) => error);
    return { ours, second, afterSecond, afterSecondReservation, third, afterThird: sales().slice(before) };
  } finally {
    lots.close();
  }
}

test('a part-sold lot\'s rest is sold, once and sized from the shares left, only while IBKR\'s position holds every share this engine\'s lots hold in the stock', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ibkr-part-sold-resale-formal-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let count = 0;
  let sold = 0;
  for (const c of cases()) {
    count += 1;
    const name = `${c.sold} sold, position ${c.position ?? 'not listed'}${c.again === 'no' ? '' : `, listed again with ${c.again}`}${c.secondLot ? ', a second lot of 2' : ''}, other rows: ${c.others}, ended sale as ${c.listed}`;
    const result = await run(join(root, `${count}.sqlite`), c);
    const left = 4 - c.sold;
    if (c.position !== null && c.again === 'no' && c.position >= result.ours) {
      sold += 1;
      assert.ok(result.second && !(result.second instanceof Error), `${name}: the close of the rest was refused: ${String(result.second)}`);
      assert.deepEqual(result.afterSecond, [left], `${name}: the close did not send one sale of the ${left} shares left`);
      assert.deepEqual(result.afterSecondReservation, { order_id: (result.second as { orderId: number }).orderId }, `${name}: the sale does not hold the lot`);
      assert.ok(result.third instanceof NotSentError, `${name}: a further close was not refused`);
      assert.deepEqual(result.afterThird, [left], `${name}: a further sale went out`);
    } else {
      const why = c.again === 'no' ? /fewer than/ : /more than one position row/;
      assert.ok(result.second instanceof NotSentError && why.test(result.second.message), `${name}: the close was not refused for IBKR's position: ${String(result.second)}`);
      assert.deepEqual(result.afterSecond, [], `${name}: a sale went out`);
      assert.equal(result.afterSecondReservation, undefined, `${name}: the refused close left the lot reserved`);
      assert.ok(result.third && !(result.third instanceof Error), `${name}: the close after the position read right was refused: ${String(result.third)}`);
      assert.deepEqual(result.afterThird, [left], `${name}: the close after the position read right did not send one sale of the ${left} shares left`);
    }
  }
  // Per first sale and listing of the ended sale: no position row, or 0 to 8 shares listed once, with the same shares
  // again or with other shares again.
  assert.equal(count, 3 * (1 + 9 * 3) * 2 * 3 * 2);
  // Positions 0 to 8, listed once, that hold the engine's shares (3 or 5, 2 or 4, 1 or 3): 6 + 4, 7 + 5 and 8 + 6, for
  // each other row and listing.
  assert.equal(sold, 36 * 3 * 2);
});
