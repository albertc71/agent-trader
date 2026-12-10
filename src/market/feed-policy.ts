import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { acquireEngineLock } from '../loop/engine-lock.ts';

export type FeedPolicy = { source: 'legacy' | 'tiingo'; generation: string | null };
const FILE = 'feed-policy.json';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function buyApprovalDecision(policy: FeedPolicy, decision: string, planId?: string): string {
  if (policy.source === 'legacy') return policy.generation ? `legacy:${policy.generation}:${decision}` : decision;
  if (!policy.generation || !planId) throw new Error('A licensed buy approval needs its feed generation and plan');
  return `feed:${policy.generation}:${planId}:${decision}`;
}

export function readFeedPolicy(dataDir: string): FeedPolicy {
  let raw: string;
  try { raw = readFileSync(join(dataDir, FILE), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { source: 'legacy', generation: null };
    throw error;
  }
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Unreadable feed policy');
  const value = parsed as Record<string, unknown>;
  if ((value.source !== 'legacy' && value.source !== 'tiingo') || typeof value.generation !== 'string' || !UUID.test(value.generation) || Object.keys(value).some(key => key !== 'source' && key !== 'generation')) {
    throw new Error('Unreadable feed policy');
  }
  return { source: value.source, generation: value.generation };
}

export function setFeedPolicy(dataDir: string, source: FeedPolicy['source']): FeedPolicy {
  if (source !== 'legacy' && source !== 'tiingo') throw new TypeError('Invalid feed source');
  mkdirSync(dataDir, { recursive: true });
  const lock = acquireEngineLock(dataDir);
  try {
    const marker = join(dataDir, 'feed-purged');
    let completedPurge = false;
    if (source === 'tiingo') {
      try {
        if (!lstatSync(marker).isFile() || readFileSync(marker, 'utf8') !== 'Feed purge completed.\n') throw new Error('Feed polling is disabled after an incomplete purge');
        completedPurge = true;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    const previous = readFeedPolicy(dataDir);
    if (previous.source === source && !completedPurge) return previous;
    const next: FeedPolicy = { source, generation: randomUUID() };
    const temp = join(dataDir, `.${FILE}.${randomUUID()}.tmp`);
    try {
      writeFileSync(temp, JSON.stringify(next), { encoding: 'utf8', flag: 'wx', flush: true });
      renameSync(temp, join(dataDir, FILE));
      if (completedPurge) renameSync(marker, join(dataDir, 'feed-account-purged'));
    } finally { rmSync(temp, { force: true }); }
    return next;
  } finally { lock.release(); }
}
