// Intent: `lab promote` and `drift` judge each stage on its own account's journal - paper on Demo,
// pilot and scale on Real - and `drift` carries on past a strategy it cannot check. `parity` reads the
// journal under --data and leaves that folder untouched when it refuses the request. Fixture rationale: the generated AAPL days, 11 Sep to
// 9 Oct 2026, with breakout entries on 7 and 8 October. The ladder decides on 8 October, so even a
// quiet 9 October must not count. The order journal records the fills; scratch Ed25519 keys stand in
// for the key store.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import type { BrokerAdapter, Candle } from '../broker/adapter.ts';
import { ETORO_VENUE } from '../broker/adapters/etoro/venue.ts';
import { claimStore } from '../environment.ts';
import { openJournal } from '../orders/journal.ts';
import { importDataset } from './data.ts';
import { loadLadder } from './ladder.ts';
import { attributedStrategy } from './registry.ts';
import type { ApprovedEntry } from './registry.ts';
import { climb, entryOf, KEYS, writeRegistry } from './test-registry.ts';

const raw = JSON.parse(readFileSync(new URL('../fixtures/generated-candles.json', import.meta.url), 'utf8')) as { cases: Record<'AAPL', { daily: Candle[] }> };
const bars = raw.cases.AAPL.daily.map(candle => ({ ...candle, date: candle.fromDate.slice(0, 10) }))
  .filter(bar => bar.date <= '2026-10-09').sort((a, b) => a.date.localeCompare(b.date));
// The backtest buys these days' opens.
const ENTRIES = [{ day: '2026-10-07', price: 203.43 }, { day: '2026-10-08', price: 226.76 }];

const chosen = { atrPeriod: 14, stopAtr: 1, targetAtr: 1.5, maxHoldBars: 3, cooldownLosses: 0, cooldownBars: 0, lookback: 5, trendPeriod: 0 };
const costs = { venue: 'etoro', notionalCents: 5000, assumed: { us: { spreadBps: 4 } } };
const PAPER: ApprovedEntry = { ...entryOf('breakout-20@1', 'a', chosen), costs };
const PILOT: ApprovedEntry = { ...entryOf('breakout-20@2', 'c', chosen), costs };

// Both strategies' buys on both entry days, each paid at the backtest's open times `paid`.
async function writeJournal(folder: string, owner: 'demo' | 'real', paid: number) {
  mkdirSync(folder, { recursive: true });
  const path = join(folder, 'orders.sqlite');
  claimStore(path, owner);
  let now = '';
  const journal = openJournal(path, () => new Date(now));
  let id = 0;
  for (const { day, price } of ENTRIES) {
    for (const entry of [PAPER, PILOT]) {
      const orderId = ++id;
      now = `${day}T14:30:00.000Z`;
      const broker = {
        async open() { return { orderId }; },
        async lookupOpen() { return { state: 'filled', orderId, positionId: 100 + orderId, fill: { price: price * paid, units: 0.2, at: `${day}T14:30:05.000Z`, conversionRate: 1, feesUsd: 0 } }; },
        async portfolio() { return { cashCents: 0, heldOrders: [], positions: [{ positionId: 100 + orderId }] }; },
        async closedPositions() { return []; },
      } as unknown as BrokerAdapter;
      await journal.submitOpen(broker, { symbol: 'AAPL', instrument: ETORO_VENUE.key(1001), units: 0.2, limitRate: price, stopLossRate: price - 5, takeProfitRate: price + 5 }, { strategyId: attributedStrategy(entry) });
      await journal.reconcile(broker);
    }
  }
  journal.close();
}

// A lab folder with the signed registry, the pilot strategy climbed first so drift reaches it first,
// and `lab` run on it with the key store stood in for. Demo paid 2 percent over, Real paid the open.
async function lab(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'lab-command-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = { registry: join(dir, 'registry', 'approved.json'), ladder: join(dir, 'registry', 'ladder.json') };
  writeRegistry(paths.registry, [PAPER, PILOT]);
  climb(paths, [PAPER, PILOT], PILOT.strategyId, 'pilot');
  climb(paths, [PAPER, PILOT], PAPER.strategyId, 'paper');

  const dataset = join(dir, 'dataset');
  mkdirSync(join(dataset, 'bars'), { recursive: true });
  writeFileSync(join(dataset, 'universe.csv'), `symbol,market,first_date,last_date,delisted\nAAPL,us,${bars[0].date},${bars.at(-1)!.date},false\n`);
  writeFileSync(join(dataset, 'bars', 'AAPL.csv'), ['date,open,high,low,close,volume', ...bars.map(bar => [bar.date, bar.open, bar.high, bar.low, bar.close, bar.volume ?? 0].join(','))].join('\n'));
  assert.deepEqual(importDataset(dataset).quarantined, []);

  const folders = { demo: join(dir, 'demo-orders'), real: join(dir, 'real-orders') };
  const accounts: Record<string, string> = { 'lab-operator-public-key': KEYS.pub, 'lab-operator-signing-key': KEYS.priv };
  // LAB_SWAP replaces the ladder at the given read of the public key, which a command makes just before
  // each read of the registry or ladder.
  const standIn = `import { copyFileSync } from 'node:fs'; const keys = ${JSON.stringify(accounts)}; let reads = 0; export class Entry { constructor(service, account) { this.account = account; } getPassword() { if (this.account === 'lab-operator-public-key' && ++reads === Number(process.env.LAB_SWAP_AT)) copyFileSync(process.env.LAB_SWAP_FROM, ${JSON.stringify(paths.ladder)}); return keys[this.account]; } }`;
  const loader = join(dir, 'keyring-loader.mjs');
  writeFileSync(loader, `import { registerHooks } from 'node:module';
import { mock } from 'node:test';
mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-08T21:00:00Z') });
registerHooks({ resolve(specifier, context, next) { if (specifier === '@napi-rs/keyring') return { url: ${JSON.stringify('data:text/javascript,' + encodeURIComponent(standIn))}, shortCircuit: true }; return next(specifier, context); } });\n`);
  const invoke = (args: string[], swap?: { at: number; from: string }) => spawnSync(process.execPath, ['--import', pathToFileURL(loader).href, 'scripts/lab.ts', ...args,
    '--registry', paths.registry, '--ladder', paths.ladder, '--data', folders.demo, '--real-data', folders.real],
    { encoding: 'utf8', env: { ...process.env, ...(swap && { LAB_SWAP_AT: String(swap.at), LAB_SWAP_FROM: swap.from }) } });
  // Another validly signed ladder with both strategies at pilot since before the fills.
  const bothPilot = () => {
    const other = { registry: paths.registry, ladder: join(dir, 'other-ladder.json') };
    climb(other, [PAPER, PILOT], PILOT.strategyId, 'pilot');
    climb(other, [PAPER, PILOT], PAPER.strategyId, 'pilot');
    return other.ladder;
  };
  const stages = () => Object.fromEntries([...loadLadder(paths.ladder, KEYS.pub).stages].map(([id, at]) => [id, at.stage]));
  return { dir, dataset, folders, invoke, stages, bothPilot };
}

test('Lab command: parity refuses a mistyped strategy or an unimported dataset without creating a journal', async t => {
  const at = await lab(t);
  const mistyped = at.invoke(['parity', 'breakout-20@9', '--dataset', at.dataset]);
  assert.equal(mistyped.status, 2, mistyped.stdout);
  assert.match(mistyped.stderr, /breakout-20@9 is not in the signed registry/);
  const unimported = at.invoke(['parity', PAPER.strategyId, '--dataset', join(at.dir, 'no-such-dataset')]);
  assert.equal(unimported.status, 2, unimported.stdout);
  assert.match(unimported.stderr, /has not been imported/);
  assert.equal(existsSync(at.folders.demo), false);
});

test('Lab command: parity and promote read paper from the Demo journal and pilot from the Real one', async t => {
  const at = await lab(t);
  await writeJournal(at.folders.demo, 'demo', 1.02);
  await writeJournal(at.folders.real, 'real', 1);

  const parity = at.invoke(['parity', PAPER.strategyId, '--dataset', at.dataset]);
  assert.equal(parity.status, 0, parity.stderr);
  assert.match(parity.stdout, /2 matched, 0 live only, 0 backtest only; mean entry difference 200\.00 bps/);

  const refused = (id: string) => {
    const run = at.invoke(['promote', id, '--operator', 'operator', '--confirm', '--dataset', at.dataset]);
    assert.equal(run.status, 2, run.stdout);
    return run.stderr.trim();
  };
  assert.equal(refused(PAPER.strategyId), 'lab: breakout-20@1 has 0 trading days in parity tolerance at paper among its latest 2; pilot needs 30 among the latest 60');
  assert.equal(refused(PILOT.strategyId), 'lab: breakout-20@2 has 2 trading days in parity tolerance at pilot among its latest 2; scale needs 30 among the latest 60');
  assert.deepEqual(at.stages(), { 'breakout-20@2': 'pilot', 'breakout-20@1': 'paper' });
});

test('Lab command: drift lowers the paper strategy on its Demo fills and keeps the pilot one on its Real fills', async t => {
  const at = await lab(t);
  await writeJournal(at.folders.demo, 'demo', 1.02);
  await writeJournal(at.folders.real, 'real', 1);
  const run = at.invoke(['drift', '--dataset', at.dataset]);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^breakout-20@2: stays at pilot$/m);
  assert.match(run.stdout, /^DEMOTED breakout-20@1 from paper to none: drift: 2 of the latest 2 trading days out of parity tolerance/m);
  assert.deepEqual(at.stages(), { 'breakout-20@2': 'pilot', 'breakout-20@1': 'none' });
});

test('Lab command: drift reports a pilot strategy it cannot check, still checks the paper one, and exits 1', async t => {
  const at = await lab(t);
  await writeJournal(at.folders.demo, 'demo', 1.02);
  const run = at.invoke(['drift', '--dataset', at.dataset]);
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stdout, /^breakout-20@2: NOT CHECKED: .*there is no Real order journal/m);
  assert.match(run.stdout, /^DEMOTED breakout-20@1 from paper to none/m);
  assert.deepEqual(at.stages(), { 'breakout-20@2': 'pilot', 'breakout-20@1': 'none' });
  assert.equal(existsSync(join(at.folders.real, 'orders.sqlite')), false);
});

// Intent: paper is judged on Demo alone, so fills read for paper must never move a pilot stage.
test('Lab command: promote and drift refuse a ladder whose stage changed while the fills were replayed', async t => {
  const at = await lab(t);
  await writeJournal(at.folders.demo, 'demo', 1.02);
  await writeJournal(at.folders.real, 'real', 1);
  const pilot = at.bothPilot();
  const moved = /breakout-20@1 moved from paper to pilot on the ladder while its fills were replayed/;

  // The third key read is the one promote's own decision follows.
  const promoted = at.invoke(['promote', PAPER.strategyId, '--operator', 'operator', '--confirm', '--dataset', at.dataset], { at: 3, from: pilot });
  assert.equal(promoted.status, 2, promoted.stdout);
  assert.match(promoted.stderr, moved);
  assert.deepEqual(at.stages(), { 'breakout-20@2': 'pilot', 'breakout-20@1': 'pilot' });
});

test('Lab command: drift does not lower a pilot on fills read for the paper stage it replaced', async t => {
  const at = await lab(t);
  await writeJournal(at.folders.demo, 'demo', 1.02);
  await writeJournal(at.folders.real, 'real', 1);
  // Reads: the registry, the ladder, the pilot strategy's decision, then the paper one's.
  const run = at.invoke(['drift', '--dataset', at.dataset], { at: 4, from: at.bothPilot() });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stdout, /^breakout-20@1: NOT CHECKED: breakout-20@1 moved from paper to pilot on the ladder/m);
  assert.deepEqual(at.stages(), { 'breakout-20@2': 'pilot', 'breakout-20@1': 'pilot' });
});
