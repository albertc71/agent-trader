import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { acquireEngineLock } from '../loop/engine-lock.ts';
import { FeedClearanceError } from './clearance.ts';
import { makeDeploymentBindingRecord, verifyDeploymentBinding } from './deployment-binding.ts';
import type { BoundDeployment, DeploymentBindingRecord } from './deployment-binding.ts';
import { readFeedPolicy } from './feed-policy.ts';

const FILE = 'feed-deployment-bindings.json';
const providers = ['anthropic-api', 'typesafe', 'tiingo'] as const;
type Provider = typeof providers[number];

function readRecords(root: string): Partial<Record<Provider, DeploymentBindingRecord>> {
  const file = resolve(root, FILE);
  try {
    if (lstatSync(file).isSymbolicLink()) throw new FeedClearanceError('Deployment binding file cannot be a symbolic link');
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(key => !providers.includes(key as Provider))) {
      throw new FeedClearanceError('Deployment binding file is invalid');
    }
    return raw as Partial<Record<Provider, DeploymentBindingRecord>>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new FeedClearanceError('Deployment binding file is invalid or unreadable');
  }
}

export function hasTiingoStorageBinding(dataDir: string): boolean {
  const policy = readFeedPolicy(dataDir);
  return policy.source === 'tiingo' && !!policy.generation && readRecords(resolve(dataDir)).tiingo?.generation === policy.generation;
}

export function readDeploymentBinding(dataDir: string, provider: Provider, key: string): BoundDeployment | null {
  const record = readRecords(resolve(dataDir))[provider];
  if (record === undefined) return null;
  if (record?.provider !== provider) throw new FeedClearanceError('Deployment binding provider does not match');
  return verifyDeploymentBinding(record, key);
}

export function setDeploymentBinding(dataDir: string, provider: Provider, accountType: string, key: string, accountEvidence: string): void {
  if (!providers.includes(provider)) throw new FeedClearanceError('Unsupported deployment provider');
  if (provider === 'tiingo' && accountType !== 'power') throw new FeedClearanceError('Tiingo durable storage requires a recorded eligible paid account');
  const root = resolve(dataDir);
  mkdirSync(root, { recursive: true });
  const lock = acquireEngineLock(root);
  try {
    const records = readRecords(root);
    const record = makeDeploymentBindingRecord(provider, accountType, key, accountEvidence);
    if (provider === 'tiingo') {
      const previous = records.tiingo;
      const policy = readFeedPolicy(root);
      if (policy.source !== 'tiingo' || !policy.generation) throw new FeedClearanceError('Select Tiingo before recording storage entitlement');
      const marker = resolve(root, 'feed-account-purged');
      let purged = false;
      try { purged = lstatSync(marker).isFile() && readFileSync(marker, 'utf8') === 'Feed purge completed.\n'; }
      catch { /* Missing or unreadable marker does not establish a purge. */ }
      if (previous && previous.accountEvidence !== accountEvidence && !purged) {
        throw new FeedClearanceError('A different Tiingo account requires a completed local purge');
      }
      if (purged) rmSync(marker);
      record.generation = policy.generation;
    }
    records[provider] = record;
    const temp = resolve(root, `.${FILE}.${randomUUID()}.tmp`);
    try {
      writeFileSync(temp, JSON.stringify(records), { encoding: 'utf8', flag: 'wx' });
      renameSync(temp, resolve(root, FILE));
    } finally { rmSync(temp, { force: true }); }
  } finally { lock.release(); }
}
