import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimStore } from './environment.ts';
import { readOps } from './ops/readings.ts';
import { parseOpsConfig } from './ops/monitor.ts';
import { openMarketStore } from './market/store.ts';
import { openRiskStore } from './risk/store.ts';

test('Approved offline paper plan: legacy command boundaries refuse recorded IBKR stores', () => {
  const root = mkdtempSync(join(tmpdir(), 'ibkr-command-'));
  try {
    const cases: { file: string; args: (dir: string, db: string) => string[] }[] = [
      { file: 'orders.sqlite', args: dir => ['scripts/orders.ts', 'list', '--data', dir] },
      { file: 'risk.sqlite', args: dir => ['scripts/risk.ts', 'show', '--data', dir] },
      { file: 'market.sqlite', args: (_dir, db) => ['scripts/market-poll.ts', '--db', db, '--broker-only'] },
      { file: 'market.sqlite', args: (_dir, db) => ['scripts/market-snapshot.ts', '--db', db] },
      { file: 'market.sqlite', args: (dir, db) => ['scripts/lab.ts', 'export-market', '--db', db, '--out', join(dir, 'out')] },
      { file: 'orders.sqlite', args: dir => ['scripts/lab.ts', 'parity', 'example', '--dataset', 'missing', '--data', dir] },
      { file: 'market.sqlite', args: (dir, db) => ['scripts/plan.ts', 'run', '--data', dir, '--market-db', db, '--mode', 'jev-only', '--symbol', 'NOT_A_SYMBOL'] },
      { file: 'risk.sqlite', args: (_dir, db) => ['scripts/research.ts', 'run', '--dataset', 'missing', '--spend-ledger', db] },
    ];
    for (const [i, entry] of cases.entries()) {
      const dir = join(root, String(i));
      mkdirSync(dir);
      const db = join(dir, entry.file);
      claimStore(db, 'ibkr-recorded');
      const result = spawnSync(process.execPath, entry.args(dir, db), { encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot ?? '' } });
      assert.equal(result.error, undefined, entry.args(dir, db).join(' '));
      assert.equal(result.signal, null);
      assert.ok(result.status === 1 || result.status === 2, `unexpected exit ${result.status}`);
      assert.match(result.stderr, /belongs to a recorded IBKR engine/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Approved offline paper plan: unreadable unused stores do not block legacy controls', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-controls-'));
  try {
    writeFileSync(join(dir, 'orders.sqlite'), 'not a database');
    writeFileSync(join(dir, 'market.sqlite'), 'not a database');
    for (const args of [
      ['scripts/risk.ts', 'switch', 'on', '--data', dir],
      ['scripts/risk.ts', 'flatten', 'on', '--data', dir],
      ['scripts/ops.ts', 'status', '--data', dir],
      ['scripts/plan.ts', 'show', '--data', dir],
      ['scripts/plan.ts', 'schedule', '--data', dir],
    ]) {
      const result = spawnSync(process.execPath, args, { encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot ?? '' } });
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Approved offline paper plan: later Ops readings refuse a newly stamped foreign store', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-ops-'));
  try {
    const config = parseOpsConfig(JSON.parse(readFileSync('config/ops.json', 'utf8')));
    assert.equal(readOps(dir, config, new Date('2026-12-09T15:00:00Z')).length, 0);
    claimStore(join(dir, 'market.sqlite'), 'ibkr-recorded');
    assert.throws(() => readOps(dir, config, new Date('2026-12-09T15:01:00Z')), /recorded IBKR engine/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Approved offline paper plan: foreign Ops stores cannot advance watchdog state or change risk', () => {
  const root = mkdtempSync(join(tmpdir(), 'ibkr-ops-tick-'));
  try {
    for (const file of ['market.sqlite', 'loop.sqlite', 'orders.sqlite']) for (const existingRisk of [false, true]) {
      const dir = join(root, `${file}-${existingRisk}`);
      mkdirSync(dir);
      claimStore(join(dir, file), 'ibkr-recorded');
      const riskPath = join(dir, 'risk.sqlite');
      if (existingRisk) {
        const risk = openRiskStore(riskPath);
        risk.set('killSwitch', { on: false, by: 'operator', at: '2026-12-09T15:00:00.000Z' });
        risk.close();
      }
      const beforeRisk = existingRisk ? readFileSync(riskPath) : null;
      const statePath = join(dir, 'ops-state.json');
      const state = JSON.stringify({ lastAt: '2026-12-09T15:00:00.000Z', streaks: { unreadable: 2 } });
      writeFileSync(statePath, state);
      const result = spawnSync(process.execPath, ['scripts/ops.ts', 'check', '--data', dir], { encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot ?? '' } });
      assert.equal(result.error, undefined);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /recorded IBKR engine/);
      assert.equal(readFileSync(statePath, 'utf8'), state);
      if (beforeRisk) assert.deepEqual(readFileSync(riskPath), beforeRisk);
      else assert.equal(existsSync(riskPath), false);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Approved offline paper plan: either first store initialization prevents the other owner', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-init-'));
  try {
    const foreignFirst = join(dir, 'foreign.sqlite');
    claimStore(foreignFirst, 'ibkr-recorded');
    assert.throws(() => openMarketStore(foreignFirst), /recorded IBKR engine/);
    const legacyFirst = join(dir, 'legacy.sqlite');
    const legacy = openMarketStore(legacyFirst);
    legacy.close();
    assert.throws(() => claimStore(legacyFirst, 'ibkr-recorded'), /belongs to a Demo engine/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Approved offline paper plan: a snapshot command refuses an explicitly named recorded IBKR database', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-snapshot-'));
  try {
    const db = join(dir, 'market.sqlite');
    claimStore(db, 'ibkr-recorded');
    const result = spawnSync(process.execPath, ['scripts/market-snapshot.ts', '--db', db], { encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot ?? '' } });
    assert.equal(result.error, undefined);
    assert.equal(result.signal, null);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /belongs to a recorded IBKR engine/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
