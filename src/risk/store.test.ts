// Intent: buy reservations name their instrument by its venue-scoped key, and a risk store saved by
// the eToro-only build keeps every reservation, each under its etoro: key, after the upgrade.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openRiskStore } from './store.ts';

test('Spec risk store upgrade: reservations saved under eToro ids are kept, unbound and bound alike, under their etoro: keys', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-risk-store-'));
  // Windows refuses to remove an open database, so each is closed before the folder goes.
  const open: { close(): void }[] = [];
  t.after(() => { for (const item of open.reverse()) item.close(); rmSync(dir, { recursive: true, force: true }); });
  const path = join(dir, 'risk.sqlite');
  // The table and rows as the eToro-only build created and reserved them.
  const old = new DatabaseSync(path);
  old.exec('CREATE TABLE buy_reservations (approval INTEGER PRIMARY KEY, day TEXT NOT NULL, instrument_id INTEGER NOT NULL, cents INTEGER NOT NULL CHECK (cents > 0), intent_id TEXT);');
  const reserve = old.prepare('INSERT INTO buy_reservations (approval, day, instrument_id, cents, intent_id) VALUES (?, ?, ?, ?, ?)');
  reserve.run(1, '2026-12-04', 1001, 400_000, null);
  reserve.run(2, '2026-12-04', 3001, 300_000, '9558c3ac-554e-4474-a30d-179c8131c3a9');
  reserve.run(3, '2026-12-04', 1004, 350_000, null);
  old.close();

  const store = openRiskStore(path);
  open.push(store);
  assert.deepEqual(store.openReservations('2026-12-04'), [
    { instrument: 'etoro:1001', notionalCents: 400_000, orderId: null },
    { instrument: 'etoro:1004', notionalCents: 350_000, orderId: null },
  ]);
  store.reserveBuy(4, '2026-12-04', 'alpaca:AAPL', 100_000);
  assert.deepEqual(store.openReservations('2026-12-04').map(item => item.instrument), ['etoro:1001', 'etoro:1004', 'alpaca:AAPL']);

  // The reservation bound to its order keeps that binding.
  const reader = new DatabaseSync(path);
  open.push(reader);
  assert.deepEqual({ ...reader.prepare('SELECT instrument, cents, intent_id FROM buy_reservations WHERE approval = 2').get() },
    { instrument: 'etoro:3001', cents: 300_000, intent_id: '9558c3ac-554e-4474-a30d-179c8131c3a9' });
});
