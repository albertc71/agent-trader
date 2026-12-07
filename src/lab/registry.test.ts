// Intent: the brief's operator-signed registry/approved.json. Only a journal trial that passed every
// gate, on survivorship-free data spanning 10 years or more (the brief's data rule), can be approved; the whole list is signed with the operator's Ed25519 key; any change to a
// signed entry, its order or its length after signing makes the registry unreadable; a strategy is
// approved once; and a stored operator key is never replaced. Keys are real Ed25519 pairs made by
// node:crypto for each test; the journal is written by the real journal module.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approve, generateOperatorKey, loadRegistry, PUBLIC_ENTRY, SIGNING_ENTRY } from './registry.ts';
import type { OperatorKeys } from './registry.ts';
import { appendTrial } from './journal.ts';
import { SERVICE } from '../secrets.ts';

const keysOf = (): OperatorKeys & { publicPem: string } => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  return { privateKeyPem: () => privatePem, publicKeyPem: () => publicPem, publicPem };
};

// The data block as the lab CLI journals it, for a dataset of 2 January 2014 to 3 December 2026.
const TEN_YEARS = { digest: 'a'.repeat(64), firstDate: '2014-01-02', lastDate: '2026-12-03', stocks: 40, delisted: 6, survivorshipFree: true };
const trial = (id: string, verdict: 'PASS' | 'REJECT', data: Record<string, unknown> = TEN_YEARS) => () => ({
  combinations: 2, verdict, combination_daily_sharpes: [0.08, 0.05],
  template: { id, kind: 'breakout' }, chosen: { lookback: 20, stopAtr: 2 }, data, costs: { stress: 2, venue: 'etoro' },
  failed: verdict === 'PASS' ? [] : ['sample-size', 'significance'],
});

function lab(run: (paths: { journal: string; registry: string }) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'lab-registry-'));
  const journal = join(dir, 'journal');
  appendTrial(journal, trial('breakout-a', 'PASS'));
  appendTrial(journal, trial('breakout-b', 'REJECT'));
  appendTrial(journal, trial('breakout-c', 'PASS'));
  try { run({ journal, registry: join(dir, 'registry', 'approved.json') }); } finally { rmSync(dir, { recursive: true, force: true }); }
}
const NOW = new Date('2026-12-07T09:00:00.000Z');

test('Spec lab registry: a passed trial is approved and signed, and reads back', () => lab(({ journal, registry }) => {
  const keys = keysOf();
  const entry = approve({ registryPath: registry, journalDir: journal, seq: 1, operator: 'Operator One', now: NOW }, keys);
  assert.deepEqual([entry.strategyId, entry.operator, entry.journal.seq, entry.chosen], ['breakout-a@1', 'Operator One', 1, { lookback: 20, stopAtr: 2 }]);
  assert.deepEqual(loadRegistry(registry, keys.publicPem).map(e => e.strategyId), ['breakout-a@1']);
}));

test('Spec lab registry: a trial that failed a gate is refused and nothing is written', () => lab(({ journal, registry }) => {
  assert.throws(() => approve({ registryPath: registry, journalDir: journal, seq: 2, operator: 'Operator One', now: NOW }, keysOf()), /did not pass every gate \(failed: sample-size, significance\)/);
  assert.equal(existsSync(registry), false);
}));

test('Spec lab registry: a passed trial on survivors-only data, or on under 10 years, is refused and nothing is written', () => lab(({ journal, registry }) => {
  appendTrial(journal, trial('breakout-d', 'PASS', { ...TEN_YEARS, delisted: 0, survivorshipFree: false }));
  // 4 December 2016 to 3 December 2026 is one day short of ten calendar years.
  appendTrial(journal, trial('breakout-e', 'PASS', { ...TEN_YEARS, firstDate: '2016-12-04' }));
  assert.throws(() => approve({ registryPath: registry, journalDir: journal, seq: 4, operator: 'Operator One', now: NOW }, keysOf()), /no delisted stock, which sees only survivors/);
  assert.throws(() => approve({ registryPath: registry, journalDir: journal, seq: 5, operator: 'Operator One', now: NOW }, keysOf()), /ran on data from 2016-12-04 to 2026-12-03; approval needs at least 10 years/);
  assert.equal(existsSync(registry), false);
}));

test('Spec lab registry: exactly ten calendar years is enough, whatever the leap days', () => lab(({ journal, registry }) => {
  // 3 December 2016 to 3 December 2026 holds two leap days and is 3,652 days, under 10 x 365.25.
  appendTrial(journal, trial('breakout-f', 'PASS', { ...TEN_YEARS, firstDate: '2016-12-03' }));
  assert.equal(approve({ registryPath: registry, journalDir: journal, seq: 4, operator: 'Operator One', now: NOW }, keysOf()).strategyId, 'breakout-f@4');
}));

test('Spec lab registry: a strategy is approved once', () => lab(({ journal, registry }) => {
  const keys = keysOf();
  approve({ registryPath: registry, journalDir: journal, seq: 1, operator: 'Operator One', now: NOW }, keys);
  assert.throws(() => approve({ registryPath: registry, journalDir: journal, seq: 1, operator: 'Operator One', now: NOW }, keys), /breakout-a@1 is already approved/);
}));

test('Spec lab registry: a key pair that does not match writes nothing', () => lab(({ journal, registry }) => {
  const mine = keysOf(), other = keysOf();
  assert.throws(() => approve({ registryPath: registry, journalDir: journal, seq: 1, operator: 'Operator One', now: NOW }, { privateKeyPem: other.privateKeyPem, publicKeyPem: mine.publicKeyPem }), /does not match/);
  assert.equal(existsSync(registry), false);
}));

test('Formal lab registry: changing any one byte of a signed registry\'s entries, reordering them or removing one is refused (bounded check)', () => lab(({ journal, registry }) => {
  const keys = keysOf();
  approve({ registryPath: registry, journalDir: journal, seq: 1, operator: 'Operator One', now: NOW }, keys);
  approve({ registryPath: registry, journalDir: journal, seq: 3, operator: 'Operator One', now: NOW }, keys);
  const signed = readFileSync(registry, 'utf8');
  const parsed = JSON.parse(signed);
  // Every printable character inside the entries, swapped for another; a change that leaves the file
  // unreadable as JSON or as the same entries is refused either way.
  const start = signed.indexOf('"entries"'), end = signed.indexOf('"signature"');
  let tried = 0;
  for (let i = start; i < end; i++) {
    const code = signed.charCodeAt(i);
    if (code <= 32) continue;
    const changed = signed.slice(0, i) + String.fromCharCode(code === 49 ? 50 : code === 48 ? 49 : code + 1) + signed.slice(i + 1);
    writeFileSync(registry, changed);
    let entries: unknown = null;
    try { entries = loadRegistry(registry, keys.publicPem); } catch { tried++; continue; }
    // The only byte changes that may read back are ones that leave the signed values as they were.
    assert.deepEqual(entries, parsed.entries, `byte ${i} '${signed[i]}' changed a signed value and was accepted`);
    tried++;
  }
  assert.ok(tried > 500, `only ${tried} bytes tried`);
  for (const entries of [[...parsed.entries].reverse(), parsed.entries.slice(1), parsed.entries.slice(0, 1)]) {
    writeFileSync(registry, JSON.stringify({ ...parsed, entries }));
    assert.throws(() => loadRegistry(registry, keys.publicPem), /changed after signing/);
  }
  writeFileSync(registry, signed);
  assert.equal(loadRegistry(registry, keys.publicPem).length, 2);
  assert.throws(() => loadRegistry(registry, keysOf().publicPem), /changed after signing/);
}));

test('Spec lab registry: a stored operator key is never replaced', () => {
  const store = new Map<string, string>();
  class Entry {
    name: string;
    constructor(service: string, account: string) { this.name = `${service}/${account}`; }
    getPassword() { return store.get(this.name) ?? null; }
    setPassword(value: string) { store.set(this.name, value); }
  }
  const { publicKeyPem } = generateOperatorKey(Entry as never);
  assert.equal(store.get(`${SERVICE}/${PUBLIC_ENTRY}`), publicKeyPem);
  const signing = store.get(`${SERVICE}/${SIGNING_ENTRY}`);
  assert.throws(() => generateOperatorKey(Entry as never), /already holds a key/);
  assert.equal(store.get(`${SERVICE}/${SIGNING_ENTRY}`), signing);
});
