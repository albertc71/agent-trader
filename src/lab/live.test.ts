// Intent: the approved task "let the trading loop run approved strategies and feed the promotion
// ladder". An approved strategy trades the account only at a ladder stage that trades it (paper for Demo,
// pilot for Real); a registry or ladder that cannot be trusted lets nothing trade; and a strategy's entry
// signal is read at the last finished daily session, never from the session in progress. The operator
// keys are scratch Ed25519 pairs standing in for the key store.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { entrySignalNow, readLiveStrategies, strategiesFor } from './live.ts';
import type { FinishedBar } from './live.ts';
import { promote } from './ladder.ts';
import { canonical } from './registry.ts';
import type { ApprovedEntry, OperatorKeys } from './registry.ts';

const pair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { priv: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), pub: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
};
const KEYS = pair();
const OPERATOR: OperatorKeys = { privateKeyPem: () => KEYS.priv, publicKeyPem: () => KEYS.pub };

const entryOf = (strategyId: string, kind = 'breakout', chosen: Record<string, number> = { atrPeriod: 3, lookback: 5, trendPeriod: 0 }): ApprovedEntry => ({
  strategyId, approvedAt: '2026-09-09T18:00:00.000Z', operator: 'operator', journal: { seq: 1, sha256: 'a'.repeat(64) },
  template: { id: strategyId.split('@')[0], kind }, chosen, dataDigest: 'b'.repeat(64), costs: { venue: 'etoro' },
});
const A = entryOf('breakout-20@1');
const B = entryOf('breakout-20@2');

function writeRegistry(path: string, entries: ApprovedEntry[], key = KEYS.priv) {
  const signature = sign(null, Buffer.from(canonical({ format: 1, entries }), 'utf8'), createPrivateKey(key)).toString('base64');
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify({ format: 1, entries, signature }));
}

function scratch(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'live-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { registry: join(dir, 'registry', 'approved.json'), ladder: join(dir, 'registry', 'ladder.json') };
}

const promoteTo = (paths: { ladder: string }, registry: ApprovedEntry[], id: string, steps: number) => {
  for (let i = 0; i < steps; i++) {
    // Only the paper entry needs no parity evidence, so the tests place a strategy at paper at most.
    promote({ path: paths.ladder, strategyId: id, operator: 'operator', now: new Date(`2026-10-0${i + 1}T15:00:00.000Z`), registry, days: [] }, OPERATOR);
  }
};

test('Live strategies: Demo trades from paper and Real from pilot, and a strategy off the ladder trades neither', () => {
  const stages = new Map([['breakout-20@1', { stage: 'paper' as const }], ['breakout-20@2', { stage: 'pilot' as const }]]);
  assert.deepEqual(strategiesFor('demo', [A, B, entryOf('x@3')], stages).map(s => [s.entry.strategyId, s.stage]), [['breakout-20@1', 'paper'], ['breakout-20@2', 'pilot']]);
  assert.deepEqual(strategiesFor('real', [A, B], stages).map(s => s.entry.strategyId), ['breakout-20@2']);
  assert.deepEqual(strategiesFor('real', [A], new Map()), []);
});

test('Live strategies: a signed registry and a signed-chain ladder give the strategies at a trading stage', t => {
  const paths = scratch(t);
  writeRegistry(paths.registry, [A, B]);
  promoteTo(paths, [A, B], 'breakout-20@1', 1);
  const read = readLiveStrategies(paths, () => KEYS.pub, 'demo');
  assert.equal(read.problem, null);
  assert.deepEqual(read.strategies.map(s => [s.entry.strategyId, s.stage]), [['breakout-20@1', 'paper']]);
  assert.deepEqual(readLiveStrategies(paths, () => KEYS.pub, 'real').strategies, []);
});

test('Live strategies: no registry file approves nothing and is not a problem', t => {
  assert.deepEqual(readLiveStrategies(scratch(t), () => KEYS.pub, 'demo'), { strategies: [], problem: null });
});

test('Live strategies: a registry edited after signing, signed by another key, or a ladder naming an unapproved strategy lets nothing trade', t => {
  const paths = scratch(t);
  writeRegistry(paths.registry, [A, B]);
  promoteTo(paths, [A, B], 'breakout-20@1', 1);
  const good = readFileSync(paths.registry, 'utf8');

  writeFileSync(paths.registry, good.replace('"operator":"operator"', '"operator":"mallory"'));
  const edited = readLiveStrategies(paths, () => KEYS.pub, 'demo');
  assert.deepEqual(edited.strategies, []);
  assert.match(edited.problem!, /changed after signing/);

  writeRegistry(paths.registry, [A, B], pair().priv);
  assert.match(readLiveStrategies(paths, () => KEYS.pub, 'demo').problem!, /changed after signing/);

  writeRegistry(paths.registry, [B]);
  const orphan = readLiveStrategies(paths, () => KEYS.pub, 'demo');
  assert.deepEqual(orphan.strategies, []);
  assert.match(orphan.problem!, /breakout-20@1 is on the ladder but not in the signed registry/);

  writeRegistry(paths.registry, [A, B]);
  const ladder = JSON.parse(readFileSync(paths.ladder, 'utf8'));
  ladder.events[0].to = 'pilot';
  writeFileSync(paths.ladder, JSON.stringify(ladder));
  const tampered = readLiveStrategies(paths, () => KEYS.pub, 'demo');
  assert.deepEqual(tampered.strategies, []);
  assert.ok(tampered.problem);

  assert.match(readLiveStrategies(paths, () => { throw new Error('keyring entry lab-operator-public-key is missing'); }, 'demo').problem!, /public-key is missing/);
});

// Weekday sessions up to and including Friday 11 December 2026: nineteen flat days, then a close over
// the highest high of the five sessions before it.
function sessions(lastClose: number): FinishedBar[] {
  const bars: FinishedBar[] = [];
  const day = new Date('2026-11-16T00:00:00Z');
  while (day.toISOString().slice(0, 10) <= '2026-12-11') {
    if (day.getUTCDay() !== 0 && day.getUTCDay() !== 6) bars.push({ date: day.toISOString().slice(0, 10), open: 100, high: 101, low: 99, close: 100 });
    day.setUTCDate(day.getUTCDate() + 1);
  }
  const last = bars[bars.length - 1];
  bars[bars.length - 1] = { ...last, high: lastClose + 1, close: lastClose };
  return bars;
}

test('Entry signal: a close over the lookback high at the last finished session signals, and the session in progress is ignored', () => {
  assert.equal(entrySignalNow(A, 'US', sessions(105), '2026-12-14'), true);
  assert.equal(entrySignalNow(A, 'US', sessions(100), '2026-12-14'), false);
  // Today's forming bar is left out: a breakout that exists only in it is not a signal.
  const forming: FinishedBar = { date: '2026-12-14', open: 100, high: 130, low: 99, close: 129 };
  assert.equal(entrySignalNow(A, 'US', [...sessions(100), forming], '2026-12-14'), false);
  assert.equal(entrySignalNow(A, 'US', [...sessions(105), forming], '2026-12-14'), true);
});

test('Entry signal: a missing session after the last bar gives no signal, even when the older bars signal', () => {
  const gap = sessions(105).slice(0, -1);
  assert.equal(entrySignalNow(A, 'US', gap, '2026-12-14'), false);
  assert.equal(entrySignalNow(A, 'US', sessions(105), '2026-12-14'), true);
  // Monday's prior session is Friday; Tuesday's is Monday, whose bar is missing.
  assert.equal(entrySignalNow(A, 'US', sessions(105), '2026-12-15'), false);
});
