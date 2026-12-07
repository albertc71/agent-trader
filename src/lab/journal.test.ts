// Intent: the brief's append-only research journal tracking n_trials_to_date. Each trial is written
// once and never changed; n_trials_to_date adds every trial's combinations in order, rejected trials
// included, so a later trial's deflated Sharpe is charged for every earlier one; and a changed,
// removed or reordered earlier record stops every read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendTrial, priorTrials, readJournal } from './journal.ts';
import type { TrialBody } from './journal.ts';
import type { PriorTrials } from './gates.ts';

const body = (combinations: number, verdict: 'PASS' | 'REJECT', writer: string) => (prior: PriorTrials): TrialBody => ({
  combinations, verdict, writer, priorSeen: prior.count,
  combination_daily_sharpes: Array.from({ length: combinations }, (_, i) => 0.01 * (i + 1)),
});
const withDir = (run: (dir: string) => void) => {
  const dir = mkdtempSync(join(tmpdir(), 'lab-journal-'));
  try { run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};

test('Spec lab journal: two trials count 6 then 10 trials to date, the rejected one included', () => withDir(dir => {
  appendTrial(dir, body(6, 'REJECT', 'a'));
  appendTrial(dir, body(4, 'PASS', 'a'));
  const records = readJournal(dir);
  assert.deepEqual(records.map(r => [r.record.id, r.record.n_trials_before, r.record.n_trials_to_date, r.record.verdict]), [['T-000001', 0, 6, 'REJECT'], ['T-000002', 6, 10, 'PASS']]);
  assert.equal(records[1].record.prev_sha256, records[0].sha256);
  assert.deepEqual(priorTrials(records), { count: 10, dailySharpes: [0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.01, 0.02, 0.03, 0.04] });
}));

test('Spec lab journal: a changed, removed or renumbered earlier record stops the read', () => withDir(dir => {
  for (let k = 0; k < 3; k++) appendTrial(dir, body(2, 'REJECT', 'a'));
  const first = join(dir, '000001.json');
  const original = readFileSync(first, 'utf8');
  writeFileSync(first, original.replace('"verdict": "REJECT"', '"verdict": "PASS"'));
  assert.throws(() => readJournal(dir), /000002\.json does not follow the record before it/);
  writeFileSync(first, original.replace('"combinations": 2', '"combinations": 1'));
  assert.throws(() => readJournal(dir), /000001\.json does not add its trials/);
  writeFileSync(first, original);
  assert.equal(readJournal(dir).length, 3);
  renameSync(join(dir, '000002.json'), join(dir, 'kept-aside.json'));
  assert.throws(() => readJournal(dir), /000003\.json where 000002\.json belongs/);
  renameSync(join(dir, 'kept-aside.json'), join(dir, '000002.json'));
  unlinkSync(join(dir, '000003.json'));
  assert.equal(readJournal(dir).length, 2);
}));

// Two writers each appending trials, with B's whole appends run inside A's one window between reading
// the journal and creating its file. Each schedule says how many of B's appends run in each of A's
// attempts; A retries after B takes its number.
function schedules(aTrials: number, bTrials: number): number[][] {
  const out: number[][] = [];
  const walk = (prefix: number[], left: number, attempts: number) => {
    if (attempts === 0 || left === 0) { out.push([...prefix, ...new Array(Math.max(attempts, 0)).fill(0)]); return; }
    for (let take = 0; take <= left; take++) walk([...prefix, take], left - take, attempts - 1);
  };
  walk([], bTrials, aTrials + bTrials);
  return out;
}

test('Formal lab journal: with a second writer between every read and write, no record is lost, overwritten or miscounted (bounded check)', () => {
  let cases = 0;
  for (const [aTrials, bTrials] of [[1, 1], [2, 2], [3, 3]]) {
    for (const schedule of schedules(aTrials, bTrials)) {
      withDir(dir => {
        let hook = 0;
        let bDone = 0;
        const runB = () => {
          const take = schedule[hook++] ?? 0;
          for (let k = 0; k < take; k++) { appendTrial(dir, body(3, 'REJECT', 'b')); bDone++; }
        };
        for (let k = 0; k < aTrials; k++) appendTrial(dir, body(5, 'PASS', 'a'), runB);
        while (bDone < bTrials) { appendTrial(dir, body(3, 'REJECT', 'b')); bDone++; }
        const records = readJournal(dir).map(stored => stored.record);
        assert.equal(records.length, aTrials + bTrials, `schedule ${schedule}`);
        assert.deepEqual([records.filter(r => r.writer === 'a').length, records.filter(r => r.writer === 'b').length], [aTrials, bTrials]);
        let total = 0;
        for (const record of records) {
          // Each trial was built from the count of every record before its own.
          assert.equal(record.priorSeen, total, `schedule ${schedule} seq ${record.seq}`);
          total += record.writer === 'a' ? 5 : 3;
          assert.equal(record.n_trials_to_date, total);
        }
        assert.equal(total, 5 * aTrials + 3 * bTrials);
      });
      cases++;
    }
  }
  assert.ok(cases > 20, `only ${cases} schedules`);
});

test('Spec lab journal: a record another writer created first is never written over', () => withDir(dir => {
  let theirs: Buffer | null = null;
  // B creates 000001 after A read the empty journal and before A creates its file.
  const { stored, attempts } = appendTrial(dir, body(2, 'PASS', 'a'), () => {
    if (theirs) return;
    appendTrial(dir, body(7, 'REJECT', 'b'));
    theirs = readFileSync(join(dir, '000001.json'));
  });
  assert.deepEqual([stored.record.seq, stored.record.n_trials_before, attempts], [2, 7, 2]);
  assert.deepEqual(readFileSync(join(dir, '000001.json')), theirs);
}));
