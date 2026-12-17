import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { claimStore, storeOwner } from '../environment.ts';
import { acquireEngineLock } from '../loop/engine-lock.ts';
import { openJournal, openPracticeJournalForOperator } from './journal.ts';
import { AAPL, tempDir } from './test-journal.ts';

const engines = [
  { name: 'ibkr-paper', owner: 'ibkr-recorded', folder: 'data-ibkr', instrument: 'ibkr:265598', venue: 'IBKR' },
  { name: 'saxo-sim', owner: 'saxo-sim', folder: 'data-saxo-sim', instrument: 'saxo:211', venue: 'Saxo' },
] as const;
const lost = async (): Promise<never> => { throw new Error('No answer'); };
const confirmed = ['--operator', 'ops', '--reason', 'Checked history', '--confirm'];

function orders(cwd: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [resolve('scripts/orders.ts'), ...args], { cwd, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  if (result.status !== 0) assert.equal(result.stdout, '', args.join(' '));
  return result;
}

// For each selector, exercise every command on a genuine journal of each owner, with an eligible
// intent even in the wrong journals. A missing intent is not evidence of an owner refusal.
test('bounded: the three orders commands address only the selected practice engine, across all six owners', async t => {
  for (const engine of engines) for (const owner of ['demo', 'real', 'real-recorded', 'ibkr-recorded', 'ibkr-real-recorded', 'saxo-sim'] as const) {
    const dir = tempDir(t);
    const file = join(dir, 'orders.sqlite');
    claimStore(file, owner);
    const isolated = owner === 'real' || owner === 'real-recorded' || owner === 'demo' ? undefined : owner;
    const journal = openJournal(file, undefined, { owner: isolated });
    const close = await journal.submitClose({ close: lost }, 31, owner === 'saxo-sim' ? 'saxo:211' : isolated ? 'ibkr:265598' : 'etoro:1001');
    journal.close();
    const before = readFileSync(file);
    for (const args of [['list'], ['resolve', close.id, ...confirmed], ['audit']]) {
      const result = orders(dir, ...args, '--engine', engine.name, '--data', dir);
      if (owner === engine.owner) {
        assert.equal(result.status, 0, result.stderr);
        assert.ok(result.stdout.includes(close.id), result.stdout);
      } else {
        assert.equal(result.status, 1, `${engine.name} ${owner} ${args[0]}`);
        assert.match(result.stderr, /belongs to/);
        assert.equal(existsSync(join(dir, 'engine.lock')), false);
        assert.deepEqual(readFileSync(file), before);
      }
      assert.equal(storeOwner(file), owner);
    }
  }
});

test('refusing a foreign, invalid or busy release does not checkpoint a pending WAL', async t => {
  const source = join(tempDir(t), 'orders.sqlite');
  const journal = openJournal(source, undefined, { owner: 'saxo-sim' });
  const dir = tempDir(t);
  const file = join(dir, 'orders.sqlite');
  try {
    const close = await journal.submitClose({ close: lost }, 31, 'saxo:211');
    // Copy while the connection is open: like an interrupted process, leave commits in the WAL.
    for (const suffix of ['', '-wal']) copyFileSync(source + suffix, file + suffix);
    const before = readFileSync(file);
    const wal = readFileSync(file + '-wal');
    assert.ok(wal.length > 0);
    const refused = (error: RegExp, ...args: string[]) => {
      const result = orders(dir, '--data', dir, ...args);
      assert.equal(result.status, 1);
      assert.match(result.stderr, error);
      assert.ok(before.equals(readFileSync(file)), 'database changed on refusal');
      assert.ok(wal.equals(readFileSync(file + '-wal')), 'WAL changed on refusal');
    };
    const release = ['resolve', close.id, ...confirmed];
    refused(/belongs to/, '--engine', 'ibkr-paper', ...release);
    refused(/cannot be opened/, ...release);
    refused(/Commands:/, '--engine', 'saxo-sim', 'invalid');
    refused(/--confirm is required/, '--engine', 'saxo-sim', 'resolve', close.id, '--reason', 'Checked');
    refused(/operator name is required/, '--engine', 'saxo-sim', 'resolve', close.id, '--reason', 'Checked', '--confirm', '--operator', ' ');
    assert.equal(existsSync(join(dir, 'engine.lock')), false);
    const lock = acquireEngineLock(dir);
    try {
      refused(/Another trading engine already runs/, '--engine', 'saxo-sim', ...release);
      // The file encountered under the lock might not be the one checked before taking it.
      assert.throws(() => openPracticeJournalForOperator(file, 'ibkr-recorded', 'resolve'), /belongs to/);
      assert.ok(before.equals(readFileSync(file)));
      assert.ok(wal.equals(readFileSync(file + '-wal')));
    } finally { lock.release(); }
  } finally { journal.close(); }
});

for (const engine of engines) {
  test(`${engine.name}: missing, empty, ambiguous and unselected stores are never claimed`, t => {
    const root = tempDir(t);
    const dir = join(root, engine.folder);
    mkdirSync(dir);
    const file = join(dir, 'orders.sqlite');
    assert.match(orders(root, 'resolve', 'missing', ...confirmed, '--engine', engine.name).stderr, /No order journal/);
    assert.equal(existsSync(file), false);
    assert.equal(existsSync(join(dir, 'engine.lock')), false);
    writeFileSync(file, '');
    assert.match(orders(root, 'list', '--engine', engine.name).stderr, /belongs to a Demo engine/);
    assert.equal(readFileSync(file).length, 0);
    claimStore(file, engine.owner);
    const before = readFileSync(file);
    assert.match(orders(root, 'list', '--data', dir).stderr, /cannot be opened by this command/);
    assert.match(orders(root, 'list', '--engine', 'ibkr-live', '--data', dir).stderr, /--engine must be/);
    assert.match(orders(root, 'list', '--engine', 'ibkr-live', '--engine', engine.name).stderr, /only once/);
    assert.match(orders(root, 'audit', '--engine', engine.name).stderr, /no such table/);
    assert.deepEqual(readFileSync(file), before);
    linkSync(file, join(root, 'orders.sqlite'));
    assert.match(orders(root, 'resolve', 'missing', ...confirmed, '--data', root, '--engine', engine.name).stderr, /without links/);
  });

  test(`${engine.name}: list in save order beside the engine, then release a part-filled close once with its fill intact`, async t => {
    const root = tempDir(t);
    const dir = join(root, engine.folder);
    mkdirSync(dir);
    const file = join(dir, 'orders.sqlite');
    const journal = openJournal(file, undefined, { owner: engine.owner });
    const run = (...args: string[]) => orders(root, '--engine', engine.name, ...args);
    const close = await journal.submitClose({ close: async () => ({ orderId: 70 }) }, 11, engine.instrument);
    await journal.reconcile({
      lookupOpen: async () => ({ state: 'unknown' }),
      lookupClose: async () => ({ state: 'terminal-partial', fill: { price: 40, units: 1, feesUsd: 1, conversionRate: 1, at: '2026-12-10T15:30:00Z' } }),
      portfolio: async () => ({ positions: [], heldOrders: [], cashCents: 0 }), closedPositions: async () => [],
    });
    const numbered = await journal.submitClose({ close: async () => ({ orderId: 71 }) }, 12, engine.instrument);
    void journal.submitClose({ close: () => new Promise<never>(() => {}) }, 13, engine.instrument);
    const saved = journal.unresolved().at(-1)!;
    const lock = acquireEngineLock(dir);
    try {
      const list = run('list');
      assert.equal(list.status, 0, list.stderr);
      assert.deepEqual(list.stdout.split('\n').filter(line => line.includes(' close position:')).map(line => line.split(' ')[0]), [close.id, numbered.id, saved.id]);
      assert.match(list.stdout, new RegExp(`terminal-partial order 70 .*\\n  RESOLVABLE: .*${engine.venue} is not asked again`));
      assert.doesNotMatch(list.stdout, /eToro/);
      assert.match(list.stdout, /saved order - .*\n  .*not resolvable by hand/);
      assert.match(run('resolve', close.id, ...confirmed).stderr, /Another trading engine already runs/);
      assert.match(run('audit').stdout, /No operator actions/);
    } finally { lock.release(); journal.close(); }
    for (const id of [saved.id, numbered.id]) assert.match(run('resolve', id, ...confirmed).stderr, /not resolved by hand/);
    assert.match(run('resolve', close.id, ...confirmed).stdout, /RESOLVED/);
    assert.match(run('resolve', close.id, ...confirmed).stderr, /already settled/);
    assert.match(run('audit').stdout, new RegExp(`resolve ${close.id} from terminal-partial by ops: Checked history`));
    const reopened = openJournal(file, undefined, { owner: engine.owner, recoverSaved: false });
    try {
      assert.deepEqual(reopened.unresolved().map(i => i.state), ['accepted', 'saved']);
      assert.deepEqual(reopened.fills().map(f => [f.intentId, f.units]), [[close.id, 1]]);
      assert.equal(reopened.operatorActions().length, 1);
      const action = reopened.operatorActions()[0];
      assert.deepEqual(reopened.events(close.id).filter(e => e.state === 'operator-resolved').map(e => [e.at, e.detail]),
        [[action.at, 'Resolved by ops: Checked history']]);
    } finally { reopened.close(); }
    acquireEngineLock(dir).release();
  });

  test(`bounded: ${engine.name} releases an unknown open only with confirmation, a reason and a named operator`, async t => {
    const dir = tempDir(t);
    const journal = openJournal(join(dir, 'orders.sqlite'), undefined, { owner: engine.owner });
    try {
      const open = await journal.submitOpen({ open: lost }, { ...AAPL, instrument: engine.instrument });
      const cli = (...args: string[]) => orders(dir, '--engine', engine.name, '--data', dir, ...args);
      const listed = cli('list').stdout;
      assert.match(listed, /RESOLVABLE: unknown with no order number/);
      if (engine.name === 'saxo-sim') assert.match(listed, /ExternalReference/);
      for (const confirm of [false, true]) for (const reason of [' ', 'Checked history']) for (const operator of [' ', 'ops']) {
        const result = cli('resolve', open.id, '--operator', operator, '--reason', reason, ...(confirm ? ['--confirm'] : []));
        const allowed = confirm && reason === 'Checked history' && operator === 'ops';
        assert.equal(result.status, allowed ? 0 : 1, result.stderr);
        assert.equal(journal.get(open.id)?.state, allowed ? 'operator-resolved' : 'unknown');
        assert.equal(journal.operatorActions().length, Number(allowed));
        assert.equal(journal.events(open.id).filter(e => e.state === 'operator-resolved').length, Number(allowed));
      }
    } finally { journal.close(); }
  });
}
