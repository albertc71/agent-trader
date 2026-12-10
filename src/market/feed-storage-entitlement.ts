import { readDeploymentBinding } from './deployment-binding-store.ts';
import { readFeedPolicy } from './feed-policy.ts';

export function requireFeedStorageEntitlement(dataDir: string, key: string | null): void {
  const binding = key ? readDeploymentBinding(dataDir, 'tiingo', key) : null;
  const policy = readFeedPolicy(dataDir);
  if (!key || policy.source !== 'tiingo' || !policy.generation || binding?.accountType !== 'power' || binding.generation !== policy.generation) throw new Error('Tiingo durable storage entitlement is not recorded for this credential and source generation');
}
