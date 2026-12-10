import { createHash, timingSafeEqual } from 'node:crypto';
import { FeedClearanceError } from './clearance.ts';

export interface DeploymentBindingRecord {
  provider: string;
  accountType: string;
  credentialSha256: string;
  accountEvidence: string;
  generation?: string;
}

export interface BoundDeployment { readonly provider: string; readonly accountType: string; readonly accountEvidence: string; readonly generation?: string }
const bindings = new WeakMap<object, Buffer>();

function digest(key: string): Buffer {
  if (!key.trim()) throw new FeedClearanceError('A deployment credential is required');
  return createHash('sha256').update(key, 'utf8').digest();
}

export function makeDeploymentBindingRecord(provider: string, accountType: string, key: string, accountEvidence: string): DeploymentBindingRecord {
  if (!provider.trim() || !accountType.trim() || !accountEvidence.trim()) throw new FeedClearanceError('Deployment identity and written account evidence are required');
  return { provider, accountType, credentialSha256: digest(key).toString('hex'), accountEvidence };
}

export function verifyDeploymentBinding(record: DeploymentBindingRecord, key: string): BoundDeployment {
  if (!record || typeof record.provider !== 'string' || !record.provider.trim() || typeof record.accountType !== 'string' || !record.accountType.trim() ||
      typeof record.accountEvidence !== 'string' || !record.accountEvidence.trim() || typeof record.credentialSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(record.credentialSha256)) {
    throw new FeedClearanceError('Deployment binding is invalid');
  }
  const expected = Buffer.from(record.credentialSha256, 'hex');
  const actual = digest(key);
  if (!timingSafeEqual(expected, actual)) throw new FeedClearanceError('Deployment credential does not match its account binding');
  const binding = Object.freeze({ provider: record.provider, accountType: record.accountType, accountEvidence: record.accountEvidence, ...(record.generation ? { generation: record.generation } : {}) });
  bindings.set(binding, actual);
  return binding;
}

export function requireBoundDeployment(binding: BoundDeployment, provider: string, key: string): BoundDeployment {
  const expected = binding && bindings.get(binding);
  if (!expected || binding.provider !== provider || !timingSafeEqual(expected, digest(key))) {
    throw new FeedClearanceError('The actual deployment credential is not bound to this account');
  }
  return binding;
}
