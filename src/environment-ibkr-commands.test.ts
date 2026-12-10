import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimStore } from './environment.ts';

test('Approved offline paper plan: legacy command boundaries refuse recorded IBKR stores', () => {
  const root = mkdtempSync(join(tmpdir(), 'ibkr-command-'));
  try {
    const cases: { file: string; args: (dir: string, db: string) => string[] }[] = [
      { file: 'orders.sqlite', args: dir => ['scripts/orders.ts', 'list', '--data', dir] },
      { file: 'risk.sqlite', args: dir => ['scripts/risk.ts', 'show', '--data', dir] },
      { file: 'orders.sqlite', args: dir => ['scripts/ops.ts', 'status', '--data', dir] },
      { file: 'market.sqlite', args: (_dir, db) => ['scripts/market-poll.ts', '--db', db, '--broker-only'] },
      { file: 'market.sqlite', args: (_dir, db) => ['scripts/market-snapshot.ts', '--db', db] },
      { file: 'market.sqlite', args: (dir, db) => ['scripts/lab.ts', 'export-market', '--db', db, '--out', join(dir, 'out')] },
      { file: 'orders.sqlite', args: dir => ['scripts/lab.ts', 'parity', 'example', '--dataset', 'missing', '--data', dir] },
      { file: 'market.sqlite', args: (dir, db) => ['scripts/plan.ts', 'status', '--data', dir, '--market-db', db] },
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
