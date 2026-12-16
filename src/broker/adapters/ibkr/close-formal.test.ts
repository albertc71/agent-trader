// Bounded checks of what a close owes a lot's protection, run on the real paper engine over a stand-in Gateway.
// The rules come from the ask that a close which cancels a lot's resting stop and target and then cannot send its sale
// restores protection or alerts the person, so no lot is left unprotected unnoticed, and from VISION.md: a halt or the
// kill switch blocks every new order, closes included, while a stop or target already resting stays in force, and a
// close goes out only over a confirmed connection.
//
// Rules, each checked in every case:
// 1. Whenever a close of a lot ends without handing its sale to IBKR, at whatever step and however it stops, the lot
//    either still has its stop and target working at IBKR or is recorded as unprotected, naming each leg not working.
// 2. A close sends no cancel of a lot's stop or target unless the caller's last check passed immediately before it.
// 3. A close never cancels a lot's stop while its target still works.
// 4. Once the connection is back, a confirmed reading lists the lot as unprotected exactly when IBKR shows its stop or
//    target not working and no sale of it working, naming each leg not working; a close that stopped before trying any
//    cancel adds no record.
// 5. A close sends no cancel and no sale once the connection has dropped.
//
// Bound: one held lot of 4 shares in each of three starting states (stop and target resting, stop already ended at
// IBKR, target already ended at IBKR), stopped at each step its close takes - every Gateway request and every run of
// the caller's check - in each way a step can stop: the link drops before or after the request reaches Gateway, the
// request is refused unsent, it gets no answer before or after reaching Gateway, the caller's check refuses, or the
// link drops inside the caller's check. Not reached: two closes or a close beside a stop edit at once, a real Gateway's
// timing and its own handling of a cancel, partial fills during the close, and lots of more than one buy.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NotSentError } from '../../errors.ts';
import type { OpenOrder } from '../../adapter.ts';
import { createGatewayStandIn, preserveStandIn } from './gateway-stand-in.ts';
import type { IbGateway, IbOrderStatus } from './gateway.ts';
import { createIbkrPaperEngine } from './paper-engine.ts';
import { ibkrKey } from './venue.ts';

const ACCOUNT = 'DU1234567';
const AAPL = { conId: 265598, symbol: 'AAPL', currency: 'USD', exchange: 'SMART' };
const OPEN: OpenOrder = { symbol: 'AAPL', instrument: ibkrKey(265598), units: 4, limitRate: 238.5, stopLossRate: 233.74, takeProfitRate: 248.05 };
const SCRIPT = { contracts: [AAPL], accountValues: [{ tag: 'TradingType-S', value: 'STKNOPT', currency: '' }], summary: [{ tag: 'TotalCashValue', value: '90000.00', currency: 'USD' }, { tag: 'NetLiquidation', value: '100000.00', currency: 'USD' }] };
const pacedClock = () => { let paced = 0; return { now: () => paced, sleep: async (ms: number) => { paced += ms; } }; };

type Start = 'both resting' | 'stop ended' | 'target ended';
type CallFault = 'link lost before' | 'link lost after' | 'refused' | 'no answer before' | 'no answer after';
type CheckFault = 'caller refuses' | 'link lost in check';
const CALL_FAULTS: CallFault[] = ['link lost before', 'link lost after', 'refused', 'no answer before', 'no answer after'];
const CHECK_FAULTS: CheckFault[] = ['caller refuses', 'link lost in check'];
type Event = { call: string; orderId?: number } | { check: 'passed' | 'refused' };

// One engine holding one lot, with every Gateway request and every caller check routed through a fault plan.
async function caseOf(dir: string, start: Start, plan: { at: number; fault: CallFault | CheckFault } | null) {
  const standIn = createGatewayStandIn(SCRIPT);
  const run = { active: false, down: false, steps: [] as string[], events: [] as Event[], stopCancelledWhileTargetWorked: false, sentWhileDown: [] as string[] };
  const sale = { sent: false, permId: 7300 };
  let parent = 0;
  const statusOf = (orderId: number) => standIn.state.statuses.find(item => item.orderId === orderId)?.status;
  const faultAt = () => { const step = run.steps.length - 1; return plan !== null && plan.at === step ? plan.fault : null; };
  const drop = () => { run.down = true; standIn.disconnect(); };
  const raw = standIn.gateway as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const routed: Record<string, unknown> = { ...standIn.gateway };
  for (const name of Object.keys(raw).filter(key => typeof raw[key] === 'function' && !key.startsWith('on'))) {
    routed[name] = async (...args: unknown[]) => {
      if (!run.active) return raw[name](...args);
      run.steps.push(name);
      const fault = faultAt();
      if (fault === 'refused') throw new NotSentError(`IBKR refused the ${name} request`);
      if (fault === 'link lost before') { drop(); throw new Error(`IBKR link dropped while sending ${name}`); }
      if (fault === 'no answer before') throw new Error(`IBKR gave no answer to ${name}`);
      if (run.down && (name === 'cancel' || name === 'place')) run.sentWhileDown.push(name);
      if (name === 'cancel' && args[0] === parent + 1 && statusOf(parent + 2) === 'Submitted') run.stopCancelledWhileTargetWorked = true;
      run.events.push({ call: name, orderId: typeof args[0] === 'number' ? args[0] : undefined });
      const value = await raw[name](...args);
      // IBKR lists a sale it received; the stand-in does not on its own.
      if (name === 'place') {
        const orders = args[1] as { orderId: number; action: string }[];
        if (orders[0].action === 'SELL') { sale.sent = true; standIn.state.statuses.push({ orderId: orders[0].orderId, permId: sale.permId, status: 'Submitted', filled: 0, remaining: 4, avgFillPrice: 0, clientId: 3, conId: 265598, account: ACCOUNT, action: 'SELL' }); }
      }
      if (fault === 'link lost after') drop();
      if (fault === 'no answer after') throw new Error(`IBKR gave no answer to ${name}`);
      return value;
    };
  }
  const gateway = preserveStandIn(standIn.gateway, routed) as unknown as IbGateway;
  const engine = createIbkrPaperEngine({ dataDir: join(dir, 'data-ibkr'), gateway, account: ACCOUNT, clientId: 3, baseCurrency: 'USD', protection: 'verified', clock: pacedClock() });
  try {
    standIn.managedAccounts(ACCOUNT);
    const { broker, journal } = engine.standIn!;
    await journal.submitOpen(broker, OPEN);
    parent = standIn.placed[0].orders[0].orderId;
    const row = (orderId: number, permId: number, status: IbOrderStatus['status'], action: 'BUY' | 'SELL'): IbOrderStatus =>
      ({ orderId, permId, status, filled: status === 'Filled' ? 4 : 0, remaining: status === 'Filled' ? 0 : 4, avgFillPrice: status === 'Filled' ? 238.5 : 0, clientId: 3, conId: 265598, account: ACCOUNT, action });
    standIn.state.statuses = [row(parent, 7100, 'Filled', 'BUY'), row(parent + 1, 7101, start === 'stop ended' ? 'Cancelled' : 'Submitted', 'SELL'), row(parent + 2, 7102, start === 'target ended' ? 'Cancelled' : 'Submitted', 'SELL')];
    standIn.state.executions = [{ execId: '0000e0d5.65a12345.01.01', orderId: parent, permId: 7100, clientId: 3, conId: 265598, account: ACCOUNT, side: 'BOT', shares: 4, price: 238.5, at: '2026-12-09T15:00:01Z', commission: 1.4, commissionCurrency: 'USD' }];
    await engine.tick();
    const recordedBefore = engine.unprotected().map(item => ({ lotId: item.lotId, missing: item.missing }));

    const check = () => {
      run.steps.push('check');
      const fault = faultAt();
      if (fault === 'caller refuses') { run.events.push({ check: 'refused' }); throw new NotSentError('The caller refused the write'); }
      if (fault === 'link lost in check') drop();
      run.events.push({ check: 'passed' });
    };
    run.active = true;
    let handed = false;
    try { await broker.close(parent, OPEN.instrument, 'close', check); handed = true; } catch { /* each way a close can end is judged below */ }
    run.active = false;
    const working = (orderId: number) => statusOf(orderId) === 'Submitted';
    const notWorking = () => [working(parent + 1) ? [] : ['stop'], working(parent + 2) ? [] : ['target']].flat();
    const records = () => engine.unprotected().map(item => ({ lotId: item.lotId, missing: item.missing }));
    const afterClose = records();
    const missingAfterClose = notWorking();

    standIn.managedAccounts(ACCOUNT);
    await engine.tick();
    const saleWorking = sale.sent && standIn.state.statuses.some(item => item.permId === sale.permId && item.status === 'Submitted');
    return {
      steps: run.steps, events: run.events, handed, recordedBefore, afterClose, missingAfterClose,
      stopCancelledWhileTargetWorked: run.stopCancelledWhileTargetWorked, sentWhileDown: run.sentWhileDown,
      triedCancel: run.steps.includes('cancel'),
      recordedAfterReading: records(),
      missingAfterReading: saleWorking ? [] : notWorking(),
    };
  } finally {
    await engine.close();
  }
}

test('a close leaves every lot protected or recorded, cancels only after the caller\'s check, never the stop before the target, and sends nothing over a dropped link', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ibkr-close-formal-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let cases = 0;
  for (const start of ['both resting', 'stop ended', 'target ended'] as Start[]) {
    const clean = await caseOf(join(root, `${start}-clean`), start, null);
    assert.equal(clean.handed, true, `${start}: the close sells the lot when nothing stops it`);
    for (let at = 0; at < clean.steps.length; at += 1) {
      for (const fault of clean.steps[at] === 'check' ? CHECK_FAULTS : CALL_FAULTS) {
        cases += 1;
        const name = `${start}, ${fault} at step ${at} (${clean.steps[at]})`;
        const result = await caseOf(join(root, `${cases}`), start, { at, fault });
        // Rule 1.
        if (!result.handed && result.missingAfterClose.length > 0) {
          const record = result.afterClose.find(item => item.lotId === 'lot-100');
          assert.ok(record && result.missingAfterClose.every(leg => record.missing.includes(leg as 'stop' | 'target')), `${name}: the lot is left without its ${result.missingAfterClose.join(' and ')} and the record does not name it`);
        }
        // Rule 2.
        result.events.forEach((event, index) => {
          if ('call' in event && event.call === 'cancel') assert.deepEqual(result.events[index - 1], { check: 'passed' }, `${name}: a cancel went out without the caller's check just before it`);
        });
        // Rule 3.
        assert.equal(result.stopCancelledWhileTargetWorked, false, `${name}: the stop was cancelled while the target worked`);
        // Rule 4.
        if (!result.triedCancel) assert.deepEqual(result.afterClose, result.recordedBefore, `${name}: a close that tried no cancel changed the record`);
        assert.deepEqual(result.recordedAfterReading.map(item => item.lotId), result.missingAfterReading.length > 0 ? ['lot-100'] : [], `${name}: the reading's record does not match what IBKR shows`);
        if (result.missingAfterReading.length > 0) assert.ok(result.missingAfterReading.every(leg => result.recordedAfterReading[0].missing.includes(leg as 'stop' | 'target')), `${name}: the reading's record does not name every leg IBKR shows not working`);
        // Rule 5.
        assert.deepEqual(result.sentWhileDown, [], `${name}: a write went out after the connection dropped`);
      }
    }
  }
  assert.ok(cases > 100, `only ${cases} cases ran`);
});
