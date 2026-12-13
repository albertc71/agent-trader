// Intent: the approved Phase 3 scope - an independent read-only Ops monitor beside the trading loop
// whose only authority is switching HALT or FLATTEN on.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyActions, assess, EMPTY_STATE, parseOpsConfig } from './monitor.ts';
import type { CheckId, OpsAction, OpsConfig, SwitchStore } from './monitor.ts';
import { readOps } from './readings.ts';
import { openRiskStore } from '../risk/store.ts';
import { createRiskEngine } from '../risk/engine.ts';
import { loadRiskConfig } from '../risk/config.ts';
import { openMarketStore } from '../market/store.ts';
import { openLoopStore } from '../loop/store.ts';
import { openJournal } from '../orders/journal.ts';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CONFIG: OpsConfig = parseOpsConfig(JSON.parse(readFileSync(join(ROOT, 'config', 'ops.json'), 'utf8')));
const AT = new Date('2026-12-07T15:30:00.000Z');

function tempDir(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'ops-monitor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Formal verification (bounded check): "The Ops monitor never switches HALT or FLATTEN off and
// writes nothing but switching one of them on." Every set of switches a reading can call for, against
// every saved state of each switch (never set, off, on by an operator, unreadable), on the real risk
// store, with the real risk engine reading the result.
test('Formal ops authority: the monitor only ever switches HALT or FLATTEN on, whatever their saved state', t => {
  const dir = tempDir(t);
  const SAVED: unknown[] = [undefined, { on: false, by: 'operator', at: '2026-12-07T09:00:00.000Z' }, { on: true, by: 'operator', at: '2026-12-07T09:00:00.000Z' }, 'garbage', null];
  const CALLS: OpsAction[][] = [[], ['halt'], ['flatten'], ['halt', 'flatten']];
  const KEY = { halt: 'killSwitch', flatten: 'flatten' } as const;
  let cases = 0;
  for (const haltSaved of SAVED) for (const flattenSaved of SAVED) for (const calls of CALLS) {
    // The store has no delete, so each case starts on its own keys: a fresh store per case.
    const caseStore = openRiskStore(join(dir, `case-${cases}.sqlite`));
    try {
      if (haltSaved !== undefined) caseStore.set('killSwitch', haltSaved);
      if (flattenSaved !== undefined) caseStore.set('flatten', flattenSaved);
      const writes: { key: string; value: unknown }[] = [];
      const recording: SwitchStore = { get: key => caseStore.get(key), set: (key, value) => { writes.push({ key, value }); caseStore.set(key, value); } };
      applyActions(recording, calls, AT);
      for (const w of writes) assert.deepEqual(w.value, { on: true, by: 'ops-monitor', at: AT.toISOString() }, `case ${cases} wrote ${JSON.stringify(w)}`);
      for (const action of ['halt', 'flatten'] as const) {
        const saved = action === 'halt' ? haltSaved : flattenSaved;
        const switchedOffOrNever = saved === undefined || (typeof saved === 'object' && saved !== null && (saved as { on: unknown }).on === false);
        const expected = calls.includes(action) && switchedOffOrNever ? { on: true, by: 'ops-monitor', at: AT.toISOString() } : saved;
        assert.deepEqual(caseStore.get(KEY[action]), expected, `case ${cases} ${action}`);
      }
      assert.ok(writes.every(w => w.key === 'killSwitch' || w.key === 'flatten'));
      // An operator's on, or an unreadable state, still reads as on to the engine after the monitor ran.
      const engine = createRiskEngine({ config: loadRiskConfig(), store: caseStore, haltFile: join(dir, 'no-halt-file') });
      const haltOnBefore = haltSaved !== undefined && !(typeof haltSaved === 'object' && haltSaved !== null && (haltSaved as { on: unknown }).on === false);
      assert.equal(engine.killSwitch().on, haltOnBefore || calls.includes('halt'), `case ${cases} engine kill switch`);
    } finally { caseStore.close(); }
    cases += 1;
  }
  assert.equal(cases, 100);
});

// Formal verification (bounded check): "The Ops monitor acts on a check only once that check has
// failed `threshold` readings in a row, and then on every reading while it keeps failing." Every
// sequence of up to six readings, each failing any subset of two checks, under the shipped config;
// the expected switches are counted from the sequence itself, not from the monitor's streaks.
test('Formal ops threshold: a check switches its action on exactly when it has failed the threshold of readings in a row', () => {
  const TWO: CheckId[] = ['market-data', 'loop-errors'];
  const SUBSETS: CheckId[][] = [[], ['market-data'], ['loop-errors'], ['market-data', 'loop-errors']];
  let sequences = 0;
  const walk = (seq: CheckId[][]) => {
    if (seq.length > 0) {
      let state = EMPTY_STATE;
      seq.forEach((failing, i) => {
        const result = assess(state, { at: AT.toISOString(), failing: failing.map(check => ({ check, detail: 'example' })) }, CONFIG);
        state = result.state;
        const inARow = (check: CheckId) => { let n = 0; for (let j = i; j >= 0 && seq[j].includes(check); j--) n++; return n; };
        const due = TWO.filter(check => inARow(check) >= CONFIG.threshold).map(check => CONFIG.actions[check]);
        assert.deepEqual(result.actions, (['halt', 'flatten'] as const).filter(a => due.includes(a)), JSON.stringify(seq.slice(0, i + 1)));
      });
      sequences += 1;
    }
    if (seq.length < 6) for (const s of SUBSETS) walk([...seq, s]);
  };
  walk([]);
  assert.equal(sequences, 4 + 16 + 64 + 256 + 1024 + 4096);
});

test('Spec ops readings: failed broker reads, loop errors, a stuck intent and an unreadable file each fail their check', async t => {
  const dir = tempDir(t);
  assert.deepEqual(readOps(join(dir, 'never-ran'), CONFIG, AT), []);
  assert.deepEqual(readdirSync(dir), [], 'a reading creates no file');

  const market = openMarketStore(join(dir, 'market.sqlite'));
  market.log('etoro', 'rates AAPL,MSFT', false, 'HTTP 503 Service Unavailable', '2026-12-07T15:24:00.000Z');
  market.log('etoro', 'rates AAPL,MSFT', false, 'fetch failed', '2026-12-07T15:28:00.000Z');
  market.log('finnhub', 'news AAPL', true, null, '2026-12-07T15:29:00.000Z');
  market.log('etoro', 'rates AAPL,MSFT', true, null, '2026-12-07T15:10:00.000Z');
  market.close();
  const loop = openLoopStore(join(dir, 'loop.sqlite'));
  for (const minute of [21, 23, 25, 27, 29]) loop.logEvent(`2026-12-07T15:${minute}:00.000Z`, 'error', 'AAPL', 'quote read failed', 'HTTP 503');
  loop.close();
  const journal = openJournal(join(dir, 'orders.sqlite'), () => AT);
  const stuck = await journal.submitOpen({ open: async () => { throw new Error('socket hang up'); } },
    { symbol: 'AAPL', instrument: 'etoro:1001', units: 0.25, limitRate: 238.5, stopLossRate: 233.73, takeProfitRate: 248.04 });
  journal.close();
  const before = readFileSync(join(dir, 'market.sqlite'));

  assert.deepEqual(readOps(dir, CONFIG, AT), [
    { check: 'market-data', detail: 'all 2 broker market data reads in the last 10 minutes failed' },
    { check: 'loop-errors', detail: '5 loop errors in the last 10 minutes' },
    { check: 'stuck-orders', detail: `1 order intents no lookup can settle: ${stuck.id}` },
  ]);
  assert.deepEqual(readFileSync(join(dir, 'market.sqlite')), before, 'the reading leaves the market file as it was');

  const recovered = openMarketStore(join(dir, 'market.sqlite'));
  recovered.log('etoro', 'rates AAPL,MSFT', true, null, '2026-12-07T15:29:30.000Z');
  recovered.close();
  writeFileSync(join(dir, 'loop.sqlite'), 'not a database');
  assert.deepEqual(readOps(dir, CONFIG, AT).map(f => f.check), ['unreadable', 'stuck-orders']);
});

// The journey an operator relies on: the command run on a schedule beside the loop switches HALT on
// at the third failing reading, and the risk engine then blocks.
test('Spec ops command: three failing readings in a row switch HALT on for the risk engine', t => {
  const dir = tempDir(t);
  const market = openMarketStore(join(dir, 'market.sqlite'));
  market.log('etoro', 'rates AAPL', false, 'HTTP 503 Service Unavailable', new Date().toISOString());
  market.close();
  const run = () => spawnSync(process.execPath, ['scripts/ops.ts', 'check', '--data', dir], { cwd: ROOT, encoding: 'utf8' });
  for (const n of [1, 2]) {
    const out = run();
    assert.equal(out.status, 0, out.stderr);
    assert.doesNotMatch(out.stdout, /switched on/, `reading ${n}`);
    assert.equal(existsSync(join(dir, 'risk.sqlite')), false, 'nothing is written to the risk file before the threshold');
  }
  const third = run();
  assert.equal(third.status, 0, third.stderr);
  assert.match(third.stdout, /market-data: all 1 broker market data reads in the last 10 minutes failed; switched on halt/);
  const store = openRiskStore(join(dir, 'risk.sqlite'));
  try {
    const engine = createRiskEngine({ config: loadRiskConfig(), store, haltFile: join(dir, 'no-halt-file') });
    assert.equal(engine.killSwitch().on, true);
    assert.match(engine.killSwitch().reasons[0], /^switched on by ops-monitor at /);
    assert.equal(engine.flatten().on, false);
  } finally { store.close(); }
});

// The watch is the watchdog docs/operator-reference.md says runs until stopped: a reading that throws, here a
// half-written state file, is printed and the watch keeps its timer for the next reading.
test('Spec ops watch: a reading that fails is printed and the watch keeps running', async t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'ops-state.json'), '{"streaks":');
  const child = spawn(process.execPath, ['scripts/ops.ts', 'watch', '--every', '10', '--data', dir], { cwd: ROOT });
  let stderr = '';
  const exited = new Promise<{ code: number | null; signal: string | null }>(done => child.on('exit', (code, signal) => done({ code, signal })));
  const failed = await new Promise<boolean>(done => {
    child.stderr.on('data', chunk => { stderr += chunk; if (/reading failed: /.test(stderr)) done(true); });
    child.on('exit', () => done(false));
  });
  assert.equal(failed, true, stderr);
  assert.equal(child.exitCode, null, 'the watch is still running after the failed reading');
  child.kill();
  assert.notEqual((await exited).signal, null, 'the watch ended only when the test stopped it');
});
