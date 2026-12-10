import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { probeRealAccount } from './real-read-probe.ts';

const origin = 'https://public-api.etoro.com';
const pnl = '/api/v1/trading/info/real/pnl';
const eligibility = '/api/v2/trading/info/eligibility';
const costs = '/api/v2/trading/info/costs';
const watchlist = ['AAPL', 'MSFT', 'NVDA', 'AMZN', 'GOOGL', 'VOD.L', 'BARC.L', 'HSBA.L', 'BP.L', 'AZN.L'];
const eligibleIds = [1001, 1002, 1005, 1006, 1007, 2045, 2067, 2192, 2083, 2075];
const cli = fileURLToPath(new URL('../../../../scripts/real-read-probe.ts', import.meta.url));
const preloader = new URL('./real-read-probe-fixture.ts', import.meta.url).href;
type Report = Awaited<ReturnType<typeof probeRealAccount>>;
type Trace = { origin: string; path: string; method: string; usedReadPair: boolean; body: unknown; protectedFromRename?: boolean };

interface RunOptions { app?: boolean; user?: boolean; extra?: string[]; existing?: boolean; shared?: boolean }

function run(scenario: string, { app = true, user = true, extra = [], existing = false, shared = false }: RunOptions = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'agent-trader-real-probe-'));
  const out = join(folder, 'result.json');
  const tracePath = join(folder, 'trace.jsonl');
  try {
    if (existing) writeFileSync(out, 'existing private result');
    if (shared) {
      const icacls = join(process.env.SystemRoot!, 'System32', 'icacls.exe');
      const grant = spawnSync(icacls, [folder, '/grant', '*S-1-1-0:(OI)(CI)(R)'], { encoding: 'utf8' });
      assert.ifError(grant.error);
      assert.equal(grant.status, 0, grant.stderr);
    }
    const result = spawnSync(process.execPath, ['--import', preloader, cli, '--out', out, ...extra], {
      env: {
        SystemRoot: process.env.SystemRoot,
        ETORO_REAL_READ_PUBLIC_KEY: app ? 'offline-public-read-key' : undefined,
        ETORO_REAL_READ_PRIVATE_KEY: user ? 'offline-private-read-key' : undefined,
        // Alternate stand-ins must not rescue a missing Real Read value.
        ...(!app || !user ? {
          ETORO_APPLICATION_KEY: 'offline-demo-public', ETORO_DEMO_READ_KEY: 'offline-demo-read',
          ETORO_REAL_WRITE_PUBLIC_KEY: 'offline-real-public-write', ETORO_REAL_WRITE_PRIVATE_KEY: 'offline-real-private-write',
        } : {}),
        ETORO_PROBE_FIXTURE_CASE: scenario,
        ETORO_PROBE_FIXTURE_TRACE: tracePath,
        ETORO_PROBE_FIXTURE_OUTPUT: out,
      }, encoding: 'utf8', timeout: 30000,
    });
    if (result.error) throw result.error;
    const trace: Trace[] = existsSync(tracePath) ? readFileSync(tracePath, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    const file = existsSync(out) ? readFileSync(out, 'utf8') : null;
    const console = `${result.stdout}${result.stderr}`;
    assert.doesNotMatch(`${console}${file ?? ''}`, /PrivateAccountMarker|offline-(?:public|private)-read-key|3384520391|34529121|35156987|13902598|2038\.26|7\.343/);
    return { exit: result.status, trace, file, console };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

function report(file: string | null): Report {
  assert.ok(file, 'the probe must write its private result');
  return JSON.parse(file);
}

function assertTrace(trace: Trace[], instrumentIds: number[], steps: number) {
  const read = (method: string, path: string, body: unknown) => ({ origin, method, path, body, usedReadPair: true });
  assert.deepEqual(trace, [read('GET', pnl, null), read('POST', eligibility, { symbols: watchlist, currency: 'USD' })].slice(0, steps).concat(
    instrumentIds.map(instrumentId => read('POST', costs, { action: 'open', transaction: 'buy', instrumentId,
      settlementType: 'real', orderType: 'mkt', leverage: 1, amount: 50, orderCurrency: 'usd' })),
  ));
}

// Intent: the Real read may use only its Read pair, with no order, Demo read, or repeated portfolio call.
test('Real read probe: bounded CLI inputs and provider failures keep every request on the approved read routes', () => {
  for (const app of [false, true]) for (const user of [false, true]) {
    const result = run('empty', { app, user });
    if (app && user) {
      assert.equal(result.exit, 0, result.console);
      assertTrace(result.trace, eligibleIds, 2);
      assert.deepEqual(report(result.file).portfolio, { positionCount: 0 });
    } else {
      assert.equal(result.exit, 2, result.console);
      assert.deepEqual(result.trace, []);
      assert.equal(result.file, null);
    }
  }
  const unsafe = run('empty', { extra: ['--arm-real-orders'] });
  assert.equal(unsafe.exit, 2, unsafe.console);
  assert.deepEqual(unsafe.trace, []);
  const existing = run('empty', { existing: true });
  assert.equal(existing.exit, 2, existing.console);
  assert.equal(existing.file, 'existing private result');
  assert.deepEqual(existing.trace, []);

  for (const [scenario, error] of [
    ['portfolio-429', { reason: 'http', status: 429 }],
    ['portfolio-401', { reason: 'http', status: 401 }],
  ] as const) {
    const result = run(scenario);
    assertTrace(result.trace, [], 1);
    assert.equal(result.exit, 1, result.console);
    const saved = report(result.file);
    assert.equal(saved.keyScope, 'not-verified');
    assert.deepEqual(saved.portfolio, { error });
  }

  const unreadable = run('portfolio-incomplete');
  assert.equal(unreadable.exit, 1, unreadable.console);
  assertTrace(unreadable.trace, eligibleIds, 2);
  assert.deepEqual(report(unreadable.file).portfolio, { error: { reason: 'unavailable-or-incomplete' } });
  assert.equal(report(unreadable.file).eligibilityError, null);

  const refused = run('eligibility-403');
  assert.equal(refused.exit, 1, refused.console);
  assertTrace(refused.trace, [], 2);
  const saved = report(refused.file);
  assert.deepEqual(saved.portfolio, { positionCount: 3 });
  assert.deepEqual(saved.eligibilityError, { reason: 'http', status: 403 });
});

// Intent: the private report must never be written to a file that other Windows users can read.
test('Real read probe: an inherited Windows ACL granting other users access stops before HTTPS', { skip: process.platform !== 'win32' }, () => {
  const unsafe = run('empty', { shared: true });
  assert.deepEqual(unsafe.trace, []);
  assert.equal(unsafe.exit, 2, unsafe.console);
  assert.equal(unsafe.file, '');
});

// Intent: the Windows file checked for privacy must be the same open file receiving the account report.
test('Real read probe: Windows keeps the ACL-checked result file locked during the read', { skip: process.platform !== 'win32' }, () => {
  const result = run('output-identity');
  assert.equal(result.trace[0]?.protectedFromRename, true, 'the stand-in must observe Windows denying the attempted rename');
  assert.equal(result.exit, 0, result.console);
  assert.deepEqual(report(result.file).portfolio, { positionCount: 3 });
});

// Intent: keep US and London eligibility and US$50 cost estimates, but only the portfolio count.
test('Real read probe: the private report gives count-only holdings and amount-based estimates for both markets', () => {
  const result = run('success');
  assertTrace(result.trace, eligibleIds, 2);
  assert.equal(result.exit, 0, result.console);
  assert.equal(result.console, '');
  const saved = report(result.file);
  assert.equal(saved.account, 'real');
  assert.equal(saved.keyScope, 'not-verified');
  assert.deepEqual(saved.portfolio, { positionCount: 3 });
  assert.equal(saved.eligibilityError, null);
  assert.deepEqual(saved.quoteBasis, { amountUsd: 50, settlement: 'real', leverage: 1, orderType: 'market', separateConversionFee: 'not-reported-by-endpoint' });
  assert.equal(saved.complete, true);
  assert.deepEqual(saved.stocks.map(stock => stock.symbol), watchlist);
  assert.deepEqual(saved.stocks[0].eligibility, { instrumentId: 1001, openPermitted: true, fractionalUnits: true, maxUnitsPerOrder: 2000,
    w8Ben: 'required-for-instrument', realShares: { status: 'available', minimumUsd: 10 }, cfd: { status: 'may-require-questionnaire', minimumUsd: 25 } });
  assert.equal(saved.stocks[5].eligibility?.w8Ben, 'not-applicable');
  assert.equal(saved.stocks[5].eligibility?.realShares.minimumUsd, 20);
  assert.equal(saved.stocks[6].eligibility?.openPermitted, false);
  assert.equal(saved.stocks[6].eligibility?.fractionalUnits, false);
  const us = [{ kind: 'marketSpread', amountUsd: 0.03 }, { kind: 'markup', amountUsd: 0.02 }, { kind: 'transactionFee', amountUsd: 0 }];
  for (const stock of saved.stocks.slice(0, 5)) assert.deepEqual(stock.costs, { status: 'quoted', unreported: [], charges: us });
  for (const stock of saved.stocks.slice(5)) assert.deepEqual(stock.costs, { status: 'quoted', unreported: [], charges: [...us, { kind: 'sdrt', amountUsd: 0.25 }] });
});

// Intent: the approved batch must not hide missing evidence or mislabel a cost as another stock's.
test('Real read probe: ambiguous eligibility and refused or incomplete quotes leave usable results intact', () => {
  const result = run('partial');
  assert.equal(result.exit, 1, result.console);
  assertTrace(result.trace, [1001, 1005, 1006, 2045, 2067, 2083], 2);
  const saved = report(result.file);
  assert.equal(saved.complete, false);
  assert.deepEqual(saved.stocks[0].eligibility?.realShares, { status: 'not-reported', minimumUsd: null });
  assert.deepEqual(saved.stocks[0].eligibility?.cfd, { status: 'may-require-questionnaire', minimumUsd: 25 });
  for (const i of [1, 4, 7, 9]) {
    assert.equal(saved.stocks[i].eligibility, null);
    assert.deepEqual(saved.stocks[i].costs, { error: { reason: 'eligibility-unavailable' } });
  }
  assert.deepEqual(saved.stocks[2].costs, { error: { reason: 'http', status: 403 } });
  assert.deepEqual(saved.stocks[3].costs, { error: { reason: 'unavailable-or-incomplete' } });
  assert.deepEqual(saved.stocks[6].costs, { status: 'partial', unreported: ['markup', 'transactionFee', 'sdrt'], charges: [{ kind: 'marketSpread', amountUsd: 0.03 }] });
  assert.deepEqual(saved.stocks[8].costs, { error: { reason: 'unavailable-or-incomplete' } });
  assert.equal('status' in saved.stocks[0].costs && saved.stocks[0].costs.status, 'quoted');
  assert.equal('status' in saved.stocks[5].costs && saved.stocks[5].costs.status, 'quoted');
});
