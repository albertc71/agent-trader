// registry/approved.json: the strategies an operator approved, each tied to the journal record whose
// gates it passed. The whole list is signed with the operator's Ed25519 key, kept in the system's
// key store beside this app's other keys and never in the repository. The signature shows
// only that whoever holds that key signed this exact list: any later change to an entry, the order
// or the length is refused when the registry is read. The trading loop reads it (src/lab/live.ts), and an
// approved strategy trades only at a ladder stage that trades the engine's account.

import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { KEY_STORE, SERVICE } from '../keystore.ts';
import type { EntryConstructor } from '../keystore.ts';
import { readJournal } from './journal.ts';

export const SIGNING_ENTRY = 'lab-operator-signing-key';
export const PUBLIC_ENTRY = 'lab-operator-public-key';

export interface ApprovedEntry {
  strategyId: string;
  approvedAt: string;
  operator: string;
  journal: { seq: number; sha256: string };
  template: unknown;
  chosen: Record<string, number>;
  dataDigest: string;
  costs: unknown;
}

export interface Registry {
  format: 1;
  entries: ApprovedEntry[];
  signature: string;
}

// JSON with every object's keys in sorted order, so the signed bytes do not depend on how a file was
// formatted or in what order its keys were written.
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('The registry cannot hold a number that is not finite');
  return JSON.stringify(value);
}

// What an order's attribution, a Real approval and the parity replay name a strategy by: the id plus
// the approved trial's digest. The id alone is template name and journal sequence, so two registries
// can give it to different trials; only the full name keeps one trial's fills, approvals and
// promotions from counting for another's.
export const attributedStrategy = (entry: Pick<ApprovedEntry, 'strategyId' | 'journal'>) => `${entry.strategyId}#${entry.journal.sha256}`;

const signedBytes = (entries: readonly ApprovedEntry[]) => Buffer.from(canonical({ format: 1, entries }), 'utf8');

export interface OperatorKeys {
  privateKeyPem: () => string;
  publicKeyPem: () => string;
}

function readEntry(Entry: EntryConstructor, name: string): string {
  const value = new Entry(SERVICE, name).getPassword();
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${KEY_STORE} entry ${name} is missing: run the lab keygen first`);
  return value;
}

export function credentialKeys(Entry: EntryConstructor): OperatorKeys {
  return { privateKeyPem: () => readEntry(Entry, SIGNING_ENTRY), publicKeyPem: () => readEntry(Entry, PUBLIC_ENTRY) };
}

// Makes the operator's key pair and stores both halves, refusing to replace a key already stored.
export function generateOperatorKey(Entry: EntryConstructor): { publicKeyPem: string } {
  for (const name of [SIGNING_ENTRY, PUBLIC_ENTRY]) {
    const existing = new Entry(SERVICE, name).getPassword();
    if (typeof existing === 'string' && existing !== '') throw new Error(`${KEY_STORE} entry ${name} already holds a key; it is never replaced`);
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  new Entry(SERVICE, SIGNING_ENTRY).setPassword(privatePem);
  new Entry(SERVICE, PUBLIC_ENTRY).setPassword(publicPem);
  return { publicKeyPem: publicPem };
}

// The approved entries, after checking the operator's signature over all of them. A registry that
// does not exist approves nothing.
export function loadRegistry(path: string, publicKeyPem: string): ApprovedEntry[] {
  if (!existsSync(path)) return [];
  let parsed: Registry;
  try { parsed = JSON.parse(readFileSync(path, 'utf8')); } catch { throw new Error('registry/approved.json is not JSON'); }
  if (!parsed || parsed.format !== 1 || !Array.isArray(parsed.entries) || typeof parsed.signature !== 'string') throw new Error('registry/approved.json is not a signed registry');
  const key = createPublicKey(publicKeyPem);
  let good = false;
  try { good = verify(null, signedBytes(parsed.entries), key, Buffer.from(parsed.signature, 'base64')); } catch { good = false; }
  if (!good) throw new Error('registry/approved.json does not carry the operator\'s signature over its entries: it changed after signing');
  return parsed.entries;
}

export interface ApproveRequest {
  registryPath: string;
  journalDir: string;
  seq: number;
  operator: string;
  now: Date;
}

export const MIN_DATA_YEARS = 10;

// True when the last bar falls on or after the first bar's calendar date `years` later. Calendar
// dates, not a day count: leap days make exactly ten years anything from 3,652 to 3,653 days. A 29
// February start moves to 1 March, as Date.UTC rolls it.
function spansYears(first: unknown, last: unknown, years: number): boolean {
  const date = /^(\d{4})-(\d{2})-(\d{2})$/;
  const a = typeof first === 'string' ? date.exec(first) : null;
  if (!a || typeof last !== 'string' || !date.test(last)) return false;
  const due = new Date(Date.UTC(Number(a[1]) + years, Number(a[2]) - 1, Number(a[3]))).toISOString().slice(0, 10);
  return last >= due;
}

// Adds the trial's strategy to the registry and signs the whole list again. Refuses a trial that did
// not pass every gate, ran on survivors-only data or on under ten years of bars, a journal that does
// not read back as written, and a strategy already approved. The data checks stand apart from the
// gates because a gate run on a short or survivors-only dataset can still pass.
export function approve(request: ApproveRequest, keys: OperatorKeys): ApprovedEntry {
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/.test(request.operator)) throw new Error('Name the operator approving, in letters, digits, spaces, dots, hyphens or underscores');
  const records = readJournal(request.journalDir);
  const stored = records[request.seq - 1];
  if (!stored) throw new Error(`The journal has no trial ${request.seq}`);
  const record = stored.record as Record<string, any>;
  if (record.verdict !== 'PASS') throw new Error(`Trial ${request.seq} did not pass every gate (failed: ${(record.failed ?? []).join(', ') || 'unknown'}); only a trial that passed can be approved`);
  if (record.data?.survivorshipFree !== true) throw new Error(`Trial ${request.seq} ran on data with no delisted stock, which sees only survivors; only a survivorship-free dataset can be approved`);
  if (!spansYears(record.data?.firstDate, record.data?.lastDate, MIN_DATA_YEARS)) throw new Error(`Trial ${request.seq} ran on data from ${record.data?.firstDate ?? 'an unknown date'} to ${record.data?.lastDate ?? 'an unknown date'}; approval needs at least ${MIN_DATA_YEARS} years`);
  const publicKeyPem = keys.publicKeyPem();
  const entries = loadRegistry(request.registryPath, publicKeyPem);
  const strategyId = `${record.template.id}@${request.seq}`;
  if (entries.some(entry => entry.strategyId === strategyId)) throw new Error(`${strategyId} is already approved`);
  const entry: ApprovedEntry = {
    strategyId, approvedAt: request.now.toISOString(), operator: request.operator,
    journal: { seq: request.seq, sha256: stored.sha256 },
    template: record.template, chosen: record.chosen, dataDigest: record.data?.digest, costs: record.costs,
  };
  const next = [...entries, entry];
  const privateKey = createPrivateKey(keys.privateKeyPem());
  const signature = sign(null, signedBytes(next), privateKey).toString('base64');
  if (!verify(null, signedBytes(next), createPublicKey(publicKeyPem), Buffer.from(signature, 'base64'))) {
    throw new Error('The stored signing key does not match the stored public key; nothing was written');
  }
  mkdirSync(dirname(request.registryPath), { recursive: true });
  const draft = `${request.registryPath}.draft`;
  writeFileSync(draft, `${JSON.stringify({ format: 1, entries: next, signature }, null, 2)}\n`);
  renameSync(draft, request.registryPath);
  return entry;
}
