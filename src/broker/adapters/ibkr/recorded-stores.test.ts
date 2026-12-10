import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { claimStore, storeOwner } from '../../../environment.ts';
import { openJournal } from '../../../orders/journal.ts';
import { openRiskStore } from '../../../risk/store.ts';
import { openRecordedStore } from './recorded-stores.ts';

test('Approved offline paper plan: recorded journal and risk stores reject foreign owners and each other', () => {
  const root = mkdtempSync(join(tmpdir(), 'ibkr-recorded-stores-'));
  try {
    for (const kind of ['journal', 'risk'] as const) {
      const owned = join(root, `${kind}.sqlite`);
      openRecordedStore(owned, kind).close();
      assert.equal(storeOwner(owned), 'ibkr-recorded');
      openRecordedStore(owned, kind).close();
      assert.throws(() => openRecordedStore(owned, kind === 'journal' ? 'risk' : 'journal'), /Foreign or incorrect/);
      assert.throws(() => kind === 'journal' ? openJournal(owned) : openRiskStore(owned), /recorded IBKR/);
      for (const owner of ['real', 'real-recorded'] as const) {
        const foreign = join(root, `${kind}-${owner}.sqlite`);
        claimStore(foreign, owner);
        assert.throws(() => openRecordedStore(foreign, kind), /Foreign or incomplete/);
        const db = new DatabaseSync(foreign);
        try {
          db.exec('CREATE TABLE recorded_store_kind (id INTEGER PRIMARY KEY, kind TEXT NOT NULL)');
          db.prepare('INSERT INTO recorded_store_kind (id, kind) VALUES (1, ?)').run(kind);
        } finally {
          db.close();
        }
        assert.throws(() => openRecordedStore(foreign, kind), /Foreign or incorrect/);
        assert.equal(storeOwner(foreign), owner);
      }
      const unstamped = join(root, `${kind}-unstamped.sqlite`);
      const unowned = new DatabaseSync(unstamped);
      try {
        unowned.exec('CREATE TABLE sqliteX_notes (value TEXT NOT NULL)');
        unowned.prepare('INSERT INTO sqliteX_notes (value) VALUES (?)').run('existing data');
      } finally {
        unowned.close();
      }
      assert.throws(() => openRecordedStore(unstamped, kind), /Foreign or incomplete/);
      const unchanged = new DatabaseSync(unstamped, { readOnly: true });
      try {
        assert.equal(unchanged.prepare('SELECT value FROM sqliteX_notes').get()?.value, 'existing data');
      } finally {
        unchanged.close();
      }
      const legacy = join(root, `${kind}-demo.sqlite`);
      const store = kind === 'journal' ? openJournal(legacy) : openRiskStore(legacy);
      store.close();
      assert.throws(() => openRecordedStore(legacy, kind), /Foreign or incomplete/);
      assert.equal(storeOwner(legacy), 'demo');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
