import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import type { SessionPlan } from '../planner/schema.ts';
import { isFeedPlan } from '../planner/feed-plan-proof.ts';
import type { openFeedCopyRegistry } from './feed-copy-registry.ts';

const restored = new WeakSet<object>();

function freezeTree(value: unknown): void {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) freezeTree(child);
  Object.freeze(value);
}

export function isRestoredFeedPlan(value: unknown): value is SessionPlan {
  return !!value && typeof value === 'object' && restored.has(value);
}

export function openFeedPlanReceipts(registry: ReturnType<typeof openFeedCopyRegistry>) {
  const keyPath = registry.register('planner-receipt.key');
  const readKey = (): Buffer | null => {
    try {
      const key = readFileSync(keyPath);
      return key.length === 32 ? key : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  };
  const mac = (key: Buffer, seq: number, data: string) => createHmac('sha256', key).update(JSON.stringify(['feed-plan-v1', seq, data])).digest();
  return {
    effectMac(data: string): string | null {
      const key = readKey();
      return key ? createHmac('sha256', key).update(JSON.stringify(['feed-effect-v1', data])).digest('hex') : null;
    },
    sign(plan: SessionPlan, seq: number, data: string): string {
      if (!isFeedPlan(plan) || data !== JSON.stringify(plan) || !Number.isSafeInteger(seq) || seq <= 0) throw new Error('Only a newly verified feed plan can be saved');
      let key = readKey();
      if (!key) {
        key = randomBytes(32);
        writeFileSync(keyPath, key, { flag: 'wx', mode: 0o600 });
      }
      return mac(key, seq, data).toString('hex');
    },
    restore(seq: number, data: string, receipt: string): SessionPlan | null {
      const key = readKey();
      if (!key || !/^[0-9a-f]{64}$/.test(receipt)) return null;
      const expected = mac(key, seq, data);
      if (!timingSafeEqual(expected, Buffer.from(receipt, 'hex'))) return null;
      let plan: SessionPlan;
      try { plan = JSON.parse(data) as SessionPlan; } catch { return null; }
      if (!plan || typeof plan !== 'object') return null;
      freezeTree(plan);
      restored.add(plan);
      return plan;
    },
  };
}
