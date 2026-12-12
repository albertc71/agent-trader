import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { cacheStatements } from './sqlite.ts';

const STEPS = ['write', 'rollback', 'add column'] as const;
const DEPTH = 4;

// Wildcard and explicit-column reads must match fresh statements for the full SQL text,
// even across a 256-entry cache clear or when all() precedes get() after either connection
// writes, rolls back or adds a column, and must never block the other connection's checkpoint.
test(`Formal verification (bounded, every sequence of ${DEPTH} writes, rollbacks or column additions on either connection): kept and fresh reads agree and checkpoints are never busy`, t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-sqlite-'));
  const path = join(dir, 'store.sqlite');
  const kept = new DatabaseSync(path);
  cacheStatements(kept);
  const plain = new DatabaseSync(path);
  t.after(() => {
    plain.close();
    kept.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(plain.prepare('PRAGMA journal_mode = WAL').get()!.journal_mode, 'wal');
  plain.exec('CREATE TABLE marker (n); INSERT INTO marker VALUES (0)');

  const prefix = 'SELECT'.padEnd(512);
  function checkQuery(value: number) {
    const statement = kept.prepare(`${prefix}${value} AS value`);
    assert.equal(statement.get()!.value, value);
    return statement;
  }
  const held = Array.from({ length: 256 }, (_, value) => checkQuery(value));
  for (const [value, statement] of held.entries()) assert.equal(checkQuery(value), statement);
  const overflow = checkQuery(256);
  assert.equal(checkQuery(256), overflow);
  for (const [value, statement] of held.entries()) {
    assert.notEqual(checkQuery(value), statement);
    assert.equal(statement.get()!.value, value);
  }

  const wildcard = 'SELECT * FROM items WHERE id >= ? ORDER BY id';
  const explicit = 'SELECT id, value, (SELECT COUNT(*) FROM items) AS total FROM items WHERE id >= ? ORDER BY id';

  function checkpoint() {
    // A rollback can leave an empty WAL. Give the checkpoint work even then, before
    // another call on the reader could reset the statement and hide a held read lock.
    plain.exec('UPDATE marker SET n = n + 1');
    assert.equal(plain.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()!.busy, 0);
  }

  const steps = [kept, plain].flatMap(db => STEPS.map(action => ({ db, action })));
  let compared = 0;
  function check(sequence: typeof steps) {
    plain.exec('DROP TABLE IF EXISTS items; CREATE TABLE items (id INTEGER PRIMARY KEY, value); INSERT INTO items VALUES (1, 10), (2, 20), (3, 30)');
    const heldWildcard = kept.prepare(wildcard);
    const heldExplicit = kept.prepare(explicit);
    function compare() {
      // Both connections must notice external schema changes before preparing SELECT *.
      // Calling get() on the wildcard first would hide a stale column count in all().
      assert.equal(kept.prepare(explicit), heldExplicit);
      assert.deepEqual(heldExplicit.all(2), plain.prepare(explicit).all(2));
      checkpoint();
      assert.deepEqual(kept.prepare(wildcard).all(2), plain.prepare(wildcard).all(2));
      checkpoint();
      assert.deepEqual(heldWildcard.get(1), plain.prepare(wildcard).get(1));
      checkpoint();
      assert.deepEqual(heldExplicit.get(1), plain.prepare(explicit).get(1));
      checkpoint();
    }
    compare();
    for (const [index, { db, action }] of sequence.entries()) {
      if (action === 'write') db.exec('UPDATE items SET value = value + 1');
      else if (action === 'rollback') db.exec('BEGIN; DELETE FROM items; ROLLBACK');
      else db.exec(`ALTER TABLE items ADD COLUMN extra${index} INTEGER DEFAULT ${index}`);
      compare();
    }
    compared++;
  }
  function walk(prefix: typeof steps) {
    if (prefix.length === DEPTH) return check(prefix);
    for (const step of steps) walk([...prefix, step]);
  }
  walk([]);
  assert.equal(compared, 1296);
});
