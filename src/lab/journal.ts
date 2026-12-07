// The research journal: one JSON file per trial in journal/, written once and never changed, kept in
// git. A trial is one template's whole search; every setting combination it ran on real data counts
// toward n_trials_to_date, the N the deflated Sharpe ratio charges every later result for. A trial
// that is forgotten makes every later one look better than it is, so rejected trials are kept too.
//
// Files are numbered 000001.json upward. Each names the SHA-256 of the file before it and carries
// n_trials_before, the previous file's n_trials_to_date, so a removed, reordered or edited earlier
// file stops every read. An edit to the newest file is caught by git and, once approved, by the
// registry's signature over its digest.

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PriorTrials } from './gates.ts';

export interface JournalHeader {
  format: 1;
  seq: number;
  id: string;
  prev_sha256: string | null;
  n_trials_before: number;
  combinations: number;
  n_trials_to_date: number;
  // Every combination's per-day Sharpe ratio over the trial's dates, null where it had none.
  combination_daily_sharpes: (number | null)[];
  verdict: 'PASS' | 'REJECT';
}

export type JournalRecord = JournalHeader & Record<string, unknown>;

// What a trial adds to its record; the journal sets the numbering and the counts.
export type TrialBody = Pick<JournalHeader, 'combinations' | 'combination_daily_sharpes' | 'verdict'> & Record<string, unknown>;

export interface StoredRecord {
  record: JournalRecord;
  sha256: string;
  file: string;
}

const FILE = /^(\d{6})\.json$/;
const fileName = (seq: number) => `${String(seq).padStart(6, '0')}.json`;
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

// Every record, oldest first, after checking each links to the one before it.
export function readJournal(dir: string): StoredRecord[] {
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir).filter(name => FILE.test(name)).sort();
  const out: StoredRecord[] = [];
  names.forEach((name, i) => {
    if (name !== fileName(i + 1)) throw new Error(`The journal has ${name} where ${fileName(i + 1)} belongs: a record is missing`);
    const bytes = readFileSync(join(dir, name));
    let record: JournalRecord;
    try { record = JSON.parse(bytes.toString('utf8')); } catch { throw new Error(`Journal record ${name} is not JSON`); }
    const prev = out[i - 1];
    const sharpes = record.combination_daily_sharpes;
    if (record.format !== 1 || record.seq !== i + 1 || record.id !== `T-${String(i + 1).padStart(6, '0')}`) throw new Error(`Journal record ${name} does not carry its own number`);
    if (record.prev_sha256 !== (prev ? prev.sha256 : null)) throw new Error(`Journal record ${name} does not follow the record before it: an earlier record changed`);
    if (!Number.isSafeInteger(record.combinations) || record.combinations < 1 || record.n_trials_before !== (prev ? prev.record.n_trials_to_date : 0)
      || record.n_trials_to_date !== record.n_trials_before + record.combinations) throw new Error(`Journal record ${name} does not add its trials to the count before it`);
    if (!Array.isArray(sharpes) || sharpes.length !== record.combinations || !sharpes.every(v => v === null || Number.isFinite(v))) throw new Error(`Journal record ${name} does not list a Sharpe ratio for each combination`);
    if (record.verdict !== 'PASS' && record.verdict !== 'REJECT') throw new Error(`Journal record ${name} has no verdict`);
    out.push({ record, sha256: sha256(bytes), file: join(dir, name) });
  });
  return out;
}

export function priorTrials(records: readonly StoredRecord[]): PriorTrials {
  const last = records[records.length - 1];
  return {
    count: last ? last.record.n_trials_to_date : 0,
    dailySharpes: records.flatMap(stored => stored.record.combination_daily_sharpes.filter((value): value is number => value !== null)),
  };
}

export interface Appended {
  stored: StoredRecord;
  attempts: number;
}

// Writes the next record. `build` gets the trials counted so far and returns the record's body; it
// runs again if another writer took the number first, since its gates depend on that count.
// `beforeCreate` runs between reading the journal and creating the file, for tests of two writers.
export function appendTrial(dir: string, build: (prior: PriorTrials, seq: number) => TrialBody, beforeCreate: () => void = () => {}): Appended {
  mkdirSync(dir, { recursive: true });
  for (let attempt = 1; attempt <= 20; attempt++) {
    const records = readJournal(dir);
    const prior = priorTrials(records);
    const seq = records.length + 1;
    const body = build(prior, seq);
    const record = {
      format: 1, seq, id: `T-${String(seq).padStart(6, '0')}`, prev_sha256: records.length > 0 ? records[records.length - 1].sha256 : null,
      n_trials_before: prior.count, n_trials_to_date: prior.count + body.combinations, ...body,
    } as JournalRecord;
    const text = `${JSON.stringify(record, null, 2)}\n`;
    // The record is written whole under a private name, then linked to its number: a link never
    // replaces an existing file, so a record is never written over, two writers cannot share a
    // number, and no reader sees a half-written record.
    const draft = join(dir, `.draft-${randomUUID()}`);
    writeFileSync(draft, text, { flag: 'wx' });
    beforeCreate();
    try {
      linkSync(draft, join(dir, fileName(seq)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    } finally {
      unlinkSync(draft);
    }
    return { stored: { record, sha256: sha256(text), file: join(dir, fileName(seq)) }, attempts: attempt };
  }
  throw new Error('Another writer kept taking the next journal number; nothing was written');
}
