import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openRecordedJournal } from './recorded-stores.ts';
import { storeOwner } from '../../../environment.ts';

const child = fileURLToPath(new URL('./paper-engine-race-child.ts', import.meta.url));

type Outcome = { kind: string; results: { name: string; ok: boolean; error?: string }[] };

// Each contender has its own process throughout a test. Only the imports survive a round:
// every round races fresh handles in a new directory.
const children: ChildProcess[] = [];
afterEach(async () => {
  await Promise.all(children.splice(0).map(async worker => {
    if (worker.connected) {
      const exited = once(worker, 'exit');
      worker.disconnect();
      await exited;
    }
    assert.equal(worker.exitCode, 0, worker.stderr?.read()?.toString());
  }));
});

function race(dir: string, kinds: string[]): Promise<Outcome[]> {
  let ready = 0;
  return Promise.all(kinds.map((kind, index) => new Promise<Outcome>((resolve, reject) => {
    const worker = children[index] ??= fork(child, [], { silent: true });
    const exited = (code: number | null) => reject(new Error(`child ${kind} exited ${code}: ${worker.stderr?.read() ?? ''}`));
    worker.once('exit', exited);
    worker.once('error', reject);
    worker.once('message', message => {
      if (message !== 'ready') return reject(new Error(`unexpected start signal from ${kind}`));
      worker.once('message', (result: Outcome) => {
        worker.off('exit', exited);
        worker.off('error', reject);
        resolve(result);
      });
      // All appenders must already have their ledger open when the first append starts.
      if (++ready === kinds.length) {
        const startAt = Date.now() + 5;
        for (const contender of children) contender.send({ type: 'go', startAt });
      }
    });
    worker.send({ kind, dir });
  })));
}

// Rule: when an IBKR engine and a Demo-style opener start on the same new store at the same moment, exactly
// one kind of opener owns it, and every opener of the other kind is refused; no store is left half-owned.
test('Approved offline paper plan: concurrent first opens of one store give it to exactly one kind of engine', async () => {
  const winners = new Set<string>();
  for (let round = 0; round < 6; round++) {
    const dir = mkdtempSync(join(tmpdir(), 'ibkr-race-'));
    try {
      const kinds = ['ibkr', 'legacy', 'ibkr', 'legacy', 'ibkr', 'legacy'];
      const outcomes = await race(dir, round % 2 ? kinds.reverse() : kinds);
      for (const file of ['orders', 'risk']) {
        const rows = outcomes.map(item => ({ kind: item.kind, ...item.results.find(result => result.name === file)! }));
        const ok = new Set(rows.filter(row => row.ok).map(row => row.kind));
        assert.equal(ok.size, 1, `${file}: ${JSON.stringify(rows)}`);
        const [winner] = ok;
        winners.add(winner);
        for (const row of rows.filter(item => item.kind !== winner)) assert.match(row.error ?? '', /belongs to a|recorded IBKR engine/, `${file}: ${JSON.stringify(row)}`);
        assert.equal(storeOwner(join(dir, `${file}.sqlite`)), winner === 'ibkr' ? 'ibkr-recorded' : 'demo');
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  assert.ok(winners.size >= 1);
});

test('Approved offline paper plan: concurrent first opens of the lot ledger give it to exactly one kind of opener', async () => {
  for (let round = 0; round < 6; round++) {
    const dir = mkdtempSync(join(tmpdir(), 'ibkr-race-lots-'));
    try {
      const outcomes = await race(dir, ['recorded-journal', 'legacy-lots', 'recorded-journal', 'legacy-lots']);
      const rows = outcomes.map(item => ({ kind: item.kind, ...item.results[0] }));
      const ok = new Set(rows.filter(row => row.ok).map(row => row.kind));
      assert.equal(ok.size, 1, JSON.stringify(rows));
      for (const row of rows.filter(item => !ok.has(item.kind))) assert.match(row.error ?? '', /belongs to a|recorded IBKR engine|Demo|Real|store/, JSON.stringify(row));
      assert.equal(storeOwner(join(dir, 'lots.sqlite')), [...ok][0] === 'recorded-journal' ? 'ibkr-recorded' : 'demo');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

// Rule: two engines that each trust a different correction of one execution at the same moment leave exactly
// one of the two stored; the other is refused for the conflict, never stored beside it.
test('Approved offline paper plan: concurrent trust of two corrections of one execution stores exactly one', async () => {
  for (let round = 0; round < 6; round++) {
    const dir = mkdtempSync(join(tmpdir(), 'ibkr-race-append-'));
    try {
      openRecordedJournal(join(dir, 'lots.sqlite')).close();
      const outcomes = await race(dir, ['append-01', 'append-02', 'append-01', 'append-02', 'append-01', 'append-02']);
      const winners = new Set(outcomes.filter(item => item.results[0].ok).map(item => item.kind));
      assert.equal(winners.size, 1, JSON.stringify(outcomes));
      const lots = openRecordedJournal(join(dir, 'lots.sqlite'));
      try { assert.equal(lots.trustedExecutions().length, 1); } finally { lots.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});
