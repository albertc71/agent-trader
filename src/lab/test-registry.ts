// Signed registries and ladders for tests, written by the lab's own signing and promotion code with a
// scratch Ed25519 key pair standing in for the key store's.
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { demoteForDrift, promote, STAGES } from './ladder.ts';
import type { ParityDay, Stage } from './ladder.ts';
import { canonical } from './registry.ts';
import type { ApprovedEntry, OperatorKeys } from './registry.ts';

export const pair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { priv: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), pub: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
};
export const KEYS = pair();
export const OPERATOR: OperatorKeys = { privateKeyPem: () => KEYS.priv, publicKeyPem: () => KEYS.pub };

export const entryOf = (strategyId: string, digit: string, chosen: Record<string, number> = { atrPeriod: 3, lookback: 5, trendPeriod: 0 }): ApprovedEntry => ({
  strategyId, approvedAt: '2026-09-09T18:00:00.000Z', operator: 'operator', journal: { seq: 1, sha256: digit.repeat(64) },
  template: { id: strategyId.split('@')[0], kind: 'breakout' }, chosen, dataDigest: 'b'.repeat(64), costs: { venue: 'etoro' },
});
export const A = entryOf('breakout-20@1', 'a');
export const B = entryOf('breakout-20@2', 'c');

export function writeRegistry(path: string, entries: ApprovedEntry[], key = KEYS.priv) {
  const signature = sign(null, Buffer.from(canonical({ format: 1, entries }), 'utf8'), createPrivateKey(key)).toString('base64');
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify({ format: 1, entries, signature }));
}

export function scratch(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'live-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { registry: join(dir, 'registry', 'approved.json'), ladder: join(dir, 'registry', 'ladder.json') };
}

// Thirty days in parity tolerance after every promotion below, so pilot and scale are earned the way the
// lab earns them.
export const GOOD_DAYS: ParityDay[] = Array.from({ length: 40 }, (_, i) => ({ day: new Date(Date.UTC(2026, 10, 1 + i)).toISOString().slice(0, 10), ok: true, why: null }));
export const BAD_DAYS: ParityDay[] = ['2027-01-04', '2027-01-05', '2027-01-06'].map(day => ({ day, ok: false, why: 'AAPL: the backtest entered and live did not' }));

// Walks a strategy up to `stage` by the lab's own promotions.
export function climb(paths: { ladder: string }, registry: ApprovedEntry[], id: string, stage: Stage, from = 0) {
  for (let i = from; i < STAGES.indexOf(stage); i++) {
    promote({ path: paths.ladder, strategyId: id, operator: 'operator', now: new Date(Date.UTC(2026, 9, 1 + i, 15)), registry, days: GOOD_DAYS }, OPERATOR);
  }
}
export const drop = (paths: { ladder: string }, id: string) => demoteForDrift({ path: paths.ladder, strategyId: id, now: new Date('2027-01-07T15:00:00.000Z'), days: BAD_DAYS }, KEYS.pub);

