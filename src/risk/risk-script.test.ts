// Intent: docs/operator-reference.md's promise that `npm run risk -- try` and `try-close` print the verdict a live check
// would give. A live check reads the order journal's closes and open times for the churn brakes
// (risk gate 9), so the previews read them too.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openJournal } from '../orders/journal.ts';
import type { Lookups } from '../orders/journal.ts';
import { parseCloseLookup, parseOpenLookup } from '../broker/adapters/etoro/broker.ts';
import { RECORDED_CLOSE_ORDER_ID, RECORDED_OPEN_ORDER, RECORDED_POSITION_ID, recordedCloseLookup, recordedOpenLookup } from '../broker/adapters/etoro/recorded-lookups.ts';
import { AAPL_BUY, etoro, inputs } from './test-inputs.ts';

const SCRIPT = fileURLToPath(new URL('../../scripts/risk.ts', import.meta.url));

function risk(dir: string, now: string, ...args: string[]): string {
  return execFileSync(process.execPath, [SCRIPT, ...args, '--data', dir, '--now', now], { encoding: 'utf8' });
}

test('Spec risk previews: try and try-close read the journal\'s close and open times, as a live check does', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-risk-script-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // The recorded Demo buy of AAPL, filled at 02:05:06.983 UTC on 4 Dec 2026, and the app's own close of
  // it, filled at 02:21:02.947.
  const journal = openJournal(join(dir, 'orders.sqlite'));
  const demo: Lookups = {
    lookupOpen: async expected => parseOpenLookup(recordedOpenLookup, { ...expected, instrumentId: RECORDED_OPEN_ORDER.instrumentId }),
    lookupClose: async id => parseCloseLookup(recordedCloseLookup, id),
    portfolio: async () => ({ cashCents: 10_001_762, heldOrders: [], positions: [] }),
    closedPositions: async () => [],
  };
  await journal.submitOpen({ open: async () => ({ orderId: RECORDED_OPEN_ORDER.orderId }) },
    { symbol: 'AAPL', instrument: 'etoro:1001', units: 0.25, limitRate: RECORDED_OPEN_ORDER.limitRate, stopLossRate: 231.73, takeProfitRate: 245.53 });
  await journal.reconcile(demo);
  await journal.submitClose({ close: async () => ({ orderId: RECORDED_CLOSE_ORDER_ID }) }, RECORDED_POSITION_ID, 'etoro:1001');
  await journal.reconcile(demo);
  journal.close();

  // At 02:15 the position is ten minutes old: the app may not close it yet.
  writeFileSync(join(dir, 'close.json'), JSON.stringify({
    position: { positionId: RECORDED_POSITION_ID, instrument: etoro(1001), symbol: 'AAPL', valueCents: 5_960 },
    market: { instrument: etoro(1001), exchangeOpen: true, currentlyTradable: true },
  }));
  assert.match(risk(dir, '2026-12-04T02:15:00Z', 'try-close', join(dir, 'close.json')),
    /BLOCKED at gate 9: No own close within 60 minutes of the open: the position opened at 2026-12-04T02:05:06\.983Z/);

  // At 05:00, 2 h 39 min after the close, a buy of AAPL that every other gate passes is held.
  const given = inputs();
  writeFileSync(join(dir, 'proposal.json'), JSON.stringify({
    proposal: AAPL_BUY,
    account: { ...given.account, at: '2026-12-04T04:59:40Z' },
    stock: { ...given.stock, quote: { ...given.stock.quote, at: '2026-12-04T04:59:30Z' }, chartScreenedAt: '2026-12-04T04:57:00Z' },
    plan: given.plan,
  }));
  assert.match(risk(dir, '2026-12-04T05:00:00Z', 'try', join(dir, 'proposal.json')),
    /BLOCKED at gate 9 churn brakes: No re-entry for 4 hours after a close: the stock's position closed at 2026-12-04T02:21:02\.947Z/);
  // At 06:22, past the 4-hour wait, the same buy is approved.
  writeFileSync(join(dir, 'proposal.json'), JSON.stringify({
    proposal: AAPL_BUY,
    account: { ...given.account, at: '2026-12-04T06:21:40Z' },
    stock: { ...given.stock, quote: { ...given.stock.quote, at: '2026-12-04T06:21:30Z' }, chartScreenedAt: '2026-12-04T06:19:00Z' },
    plan: given.plan,
  }));
  assert.match(risk(dir, '2026-12-04T06:22:00Z', 'try', join(dir, 'proposal.json')), /^APPROVED cost/m);
});
