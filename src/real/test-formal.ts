import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const SEED = 20261209;
export const CREDENTIALS = { app: 'example-public-key', user: 'example-private-key' };

export const pick = <T>(next: () => number, items: readonly T[]) => items[Math.floor(next() * items.length)];
export const between = (next: () => number, low: number, high: number) => low + Math.floor(next() * (high - low + 1));

export function scratch(t: { after(fn: () => void): void }, prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const open: { close(): void }[] = [];
  t.after(() => {
    for (const item of open.reverse()) { try { item.close(); } catch { /* already closed */ } }
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const keep = <T extends { close(): void }>(item: T) => { open.push(item); return item; };
  return { dir, keep };
}
