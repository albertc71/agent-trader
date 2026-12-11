import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openRecordedJournal } from './recorded-stores.ts';
import { storeOwner } from '../../../environment.ts';

const child = fileURLToPath(new URL('./paper-engine-race-child.ts', import.meta.url));

type Outcome = { kind: string; results: { name: string; ok: boolean; error?: string }[] };

function race(dir: string, kinds: string[]): Promise<Outcome[]> {
  const startAt = Date.now() + 800;
  return Promise.all(kinds.map(kind => new Promise<Outcome>((resolve, reject) => {
    const process = spawn('node', [child, kind, dir, String(startAt)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    process.stdout.on('data', chunk => { out += chunk; });
    process.stderr.on('data', chunk => { err += chunk; });
    process.on('close', code => code === 0 ? resolve(JSON.parse(out) as Outcome) : reject(new Error(`child ${kind} exited ${code}: ${err}`)));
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
