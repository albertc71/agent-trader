import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { claimStore, EnvironmentMismatchError, storeOwner } from './environment.ts';
import type { StoreOwner } from './environment.ts';

const OWNERS: StoreOwner[] = ['demo', 'real', 'real-recorded', 'ibkr-recorded'];

test('Approved offline paper plan: each recorded IBKR store stays separate from Demo and Real', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-store-'));
  try {
    for (const owner of OWNERS) {
      const path = join(dir, `${owner}.sqlite`);
      claimStore(path, owner);
      if (owner === 'demo') {
        const db = new DatabaseSync(path);
        db.exec('CREATE TABLE example (id INTEGER PRIMARY KEY)');
        db.close();
      }
      assert.equal(storeOwner(path), owner);
      claimStore(path, owner);
      for (const other of OWNERS.filter(value => value !== owner)) {
        assert.throws(() => claimStore(path, other), EnvironmentMismatchError, `${owner} store claimed by ${other}`);
        assert.equal(storeOwner(path), owner);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Approved offline paper plan: an existing Real store is not changed to recorded IBKR', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-existing-store-'));
  try {
    const path = join(dir, 'risk.sqlite');
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE store_environment (id INTEGER PRIMARY KEY CHECK (id = 1), environment TEXT NOT NULL CHECK (environment IN ('real', 'real-recorded'))); INSERT INTO store_environment VALUES (1, 'real')");
    db.close();
    claimStore(path, 'real');
    assert.throws(() => claimStore(path, 'ibkr-recorded'), EnvironmentMismatchError);
    assert.equal(storeOwner(path), 'real');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
