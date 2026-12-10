import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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

interface RunOptions { app?: boolean; user?: boolean; extra?: string[]; existing?: boolean; shared?: boolean; diagnostics?: boolean; existingDiagnostics?: boolean; outOverride?: 'same' | 'relative' | 'repository'; unsafeResultParent?: boolean; unsafeTraceParent?: boolean; unsafeAncestor?: 'trace' | 'result' }

function run(scenario: string, { app = true, user = true, extra = [], existing = false, shared = false, diagnostics = false, existingDiagnostics = false, outOverride, unsafeResultParent = false, unsafeTraceParent = false, unsafeAncestor }: RunOptions = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'agent-trader-real-probe-'));
  const ancestor = join(folder, 'unsafe-ancestor');
  const child = join(ancestor, 'private');
  const resultFolder = unsafeAncestor === 'result' ? child : unsafeResultParent ? join(folder, 'unsafe-result') : folder;
  const out = join(resultFolder, 'result.json');
  const tracePath = join(folder, 'trace.jsonl');
  const factoryPath = join(folder, 'factory.txt');
  const chainPath = join(folder, 'chain.txt');
  const diagnosticsPath = join(unsafeAncestor === 'trace' ? child : folder, 'diagnostics.txt');
  try {
    if (unsafeResultParent) mkdirSync(resultFolder);
    if (unsafeAncestor) mkdirSync(child, { recursive: true });
    if (existingDiagnostics) writeFileSync(diagnosticsPath, 'existing diagnostic');
    if (existing) writeFileSync(out, 'existing private result');
    if (shared || unsafeResultParent || unsafeTraceParent || unsafeAncestor) {
      const icacls = join(process.env.SystemRoot!, 'System32', 'icacls.exe');
      const grant = spawnSync(icacls, [unsafeAncestor ? ancestor : unsafeResultParent ? resultFolder : folder, '/grant', shared ? '*S-1-1-0:(OI)(CI)(R)' : unsafeAncestor ? '*S-1-1-0:(DC)' : '*S-1-1-0:(W)'], { encoding: 'utf8' });
      assert.ifError(grant.error);
      assert.equal(grant.status, 0, grant.stderr);
    }
    const outputArgument = outOverride === 'same' ? diagnosticsPath : outOverride === 'relative' ? 'result.json' :
      outOverride === 'repository' ? join(process.cwd(), 'result.json') : out;
    const result = spawnSync(process.execPath, ['--import', preloader, cli, ...(diagnostics ? [`--diagnostics-out=${diagnosticsPath}`] : []), '--out', outputArgument, ...extra], {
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
        ETORO_PROBE_FIXTURE_FACTORY: factoryPath,
        ETORO_PROBE_FIXTURE_CHAIN: chainPath,
        ETORO_PROBE_FIXTURE_OUTPUT: out,
        ETORO_PROBE_FIXTURE_DIAGNOSTICS: diagnostics ? diagnosticsPath : undefined,
      }, encoding: 'utf8', timeout: 30000,
    });
    if (result.error) throw result.error;
    const trace: Trace[] = existsSync(tracePath) ? readFileSync(tracePath, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    const file = existsSync(out) ? readFileSync(out, 'utf8') : null;
    const console = `${result.stdout}${result.stderr}`;
    assert.doesNotMatch(`${console}${file ?? ''}`, /PrivateAccountMarker|offline-(?:public|private)-read-key|3384520391|34529121|35156987|13902598|2038\.26|7\.343/);
    const diagnostic = existsSync(diagnosticsPath) ? readFileSync(diagnosticsPath, 'utf8') : null;
    const factory = existsSync(factoryPath) ? readFileSync(factoryPath, 'utf8') : '';
    assert.doesNotMatch(factory, /KEYSTORE|READ_ENV_RETAINED/);
    const chain = existsSync(chainPath) ? readFileSync(chainPath, 'utf8').trim().split('\n').map(line => line.trim()) : [];
    const parents = [folder];
    while (dirname(parents[parents.length - 1]) !== parents[parents.length - 1]) parents.push(dirname(parents[parents.length - 1]));
    return { exit: result.status, trace, file, console, diagnostic, factory, chain, parents: parents.reverse() };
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

function observedTotal(trace: string | null): number | null {
  if (!trace || !trace.endsWith('\n')) return null;
  const lines = trace.slice(0, -1).split('\n');
  if (lines.shift() !== 'REAL_READ_DIAGNOSTICS_V1') return null;
  const total = /^REQUEST_TOTAL (0|[1-9]\d*)$/.exec(lines.pop() ?? '');
  if (!total || Number(total[1]) > watchlist.length + 2) return null;
  const args = lines.shift();
  if (args === 'ARGS_HELP' || args === 'ARGS_REJECTED') return lines.length === 0 && total[1] === '0' ? 0 : null;
  if (args !== 'ARGS_OK') return null;
  const pair = lines.shift();
  if (pair === 'READ_PAIR_UNUSABLE') return lines.length === 0 && total[1] === '0' ? 0 : null;
  if (pair !== 'READ_PAIR_PRESENT') return null;
  const output = lines.shift();
  if (output === 'PRIVATE_OUT_REFUSED') return lines.length === 0 && total[1] === '0' ? 0 : null;
  if (output !== 'PRIVATE_OUT_READY' || lines.shift() !== 'PROBE_ENTER') return null;
  const completion = lines.pop();
  if (completion !== 'OUTPUT_COMPLETE' && completion !== 'OUTPUT_FAILED') return null;
  if (lines.length !== Number(total[1])) return null;
  return lines.every((line, i) => line === `REQUEST_START ${i + 1}`) ? lines.length : null;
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

// Intent: the trace must remain on the same Windows handle whose ACL was checked.
test('Real read diagnostics: Windows keeps the checked trace locked during dispatch', { skip: process.platform !== 'win32' }, () => {
  const result = run('diagnostic-identity', { diagnostics: true });
  assert.equal(result.trace[0]?.protectedFromRename, true);
  assert.equal(result.exit, 0, result.console);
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

// Intent: dispatch must wait for the trace acknowledgement at the request factory boundary.
test('Real read diagnostics: request factory waits for the start acknowledgement', { skip: process.platform !== 'win32' }, () => {
  const held = run('ack-barrier', { diagnostics: true });
  assert.equal(held.factory, 'FACTORY ACKED\n'.repeat(12));
  assert.equal(held.exit, 0, held.console);
  assertTrace(held.trace, eligibleIds, 2);
});

// Intent: extra bytes cannot turn a malformed trace into a trustworthy zero.
test('Real read diagnostics: malformed terminal bytes leave the total unknown', () => {
  const result = run('success', { diagnostics: true, app: false });
  assert.equal(observedTotal(result.diagnostic), 0);
  assert.equal(observedTotal(`${result.diagnostic}\n`), null);
  assert.equal(observedTotal(result.diagnostic!.replace('REQUEST_TOTAL 0\n', 'REQUEST_TOTAL 0 \n')), null);
});

// Intent: each output checks ancestors before checking its immediate parent and opening the file.
test('Real read diagnostics: Windows checks each directory chain root first', { skip: process.platform !== 'win32' }, () => {
  const result = run('chain-order', { diagnostics: true });
  assert.equal(result.exit, 0, result.console);
  const expected = (kind: string) => [...result.parents.map(path => `${kind}|${path}`), `${kind}|PRIVATE`, `${kind}|OPEN`];
  assert.deepEqual(result.chain, [...expected('TRACE'), ...expected('RESULT')]);
});

// Intent: neither private file may be placed below an ancestor that other users can replace.
test('Real read diagnostics: unsafe Windows ancestors refuse either private file', { skip: process.platform !== 'win32' }, () => {
  const unsafeTrace = run('success', { diagnostics: true, unsafeAncestor: 'trace' });
  assert.equal(unsafeTrace.exit, 1);
  assert.equal(unsafeTrace.factory, '');
  assert.equal(unsafeTrace.diagnostic, null);
  const unsafeResult = run('success', { diagnostics: true, unsafeAncestor: 'result' });
  assert.equal(unsafeResult.exit, 2);
  assert.equal(unsafeResult.factory, '');
  assert.equal(unsafeResult.diagnostic, 'REAL_READ_DIAGNOSTICS_V1\nARGS_OK\nREAD_PAIR_PRESENT\nPRIVATE_OUT_REFUSED\nREQUEST_TOTAL 0\n');
});

// Intent: the approved offline diagnostics record only acknowledged local starts and fixed stage codes.
test('Real read diagnostics: bounded offline outcomes record exact stages and counts', () => {
  const header = 'REAL_READ_DIAGNOSTICS_V1\n';
  for (const [scenario, expectedCount, exit] of [['success', 12, 0], ['partial', 8, 1], ['portfolio-401', 1, 1], ['portfolio-429', 1, 1]] as const) {
    const result = run(scenario, { diagnostics: true });
    assert.equal(result.exit, exit, result.console);
    assert.equal(result.trace.length, expectedCount);
    assert.equal(result.factory, 'FACTORY ACKED\n'.repeat(expectedCount));
    if (scenario === 'success') {
      assertTrace(result.trace, eligibleIds, 2);
      assert.equal(result.console, '');
      assert.equal(report(result.file).complete, true);
    } else if (scenario === 'partial') {
      assertTrace(result.trace, [1001, 1005, 1006, 2045, 2067, 2083], 2);
      assert.equal(report(result.file).complete, false);
    } else assertTrace(result.trace, [], 1);
    assert.equal(result.diagnostic, header + 'ARGS_OK\nREAD_PAIR_PRESENT\nPRIVATE_OUT_READY\nPROBE_ENTER\n' +
      Array.from({ length: expectedCount }, (_, i) => `REQUEST_START ${i + 1}\n`).join('') + `OUTPUT_COMPLETE\nREQUEST_TOTAL ${expectedCount}\n`);
    assert.equal(observedTotal(result.diagnostic), expectedCount);
    assert.equal(observedTotal(null), null);
    assert.equal(observedTotal(result.diagnostic!.slice(0, -1)), null);
    assert.equal(observedTotal(result.diagnostic!.replace(`REQUEST_TOTAL ${expectedCount}`, 'REQUEST_TOTAL 0')), null);
  }
  for (let resolved = 0; resolved <= watchlist.length; resolved++) {
    const result = run(`resolved-${resolved}`, { diagnostics: true });
    const count = 2 + resolved;
    assert.equal(result.exit, resolved === watchlist.length ? 0 : 1, result.console);
    assert.equal(result.trace.length, count);
    assert.equal(result.diagnostic, header + 'ARGS_OK\nREAD_PAIR_PRESENT\nPRIVATE_OUT_READY\nPROBE_ENTER\n' +
      Array.from({ length: count }, (_, i) => `REQUEST_START ${i + 1}\n`).join('') + `OUTPUT_COMPLETE\nREQUEST_TOTAL ${count}\n`);
  }
  for (const options of [{ app: false }, { user: false }] as const) {
    const result = run('success', { ...options, diagnostics: true });
    assert.equal(result.exit, 2);
    assert.deepEqual(result.trace, []);
    assert.equal(result.diagnostic, `${header}ARGS_OK\nREAD_PAIR_UNUSABLE\nREQUEST_TOTAL 0\n`);
    assert.equal(observedTotal(result.diagnostic), 0);
  }
  for (const outOverride of ['same', 'relative', 'repository'] as const) {
    const invalid = run('success', { diagnostics: true, outOverride });
    assert.equal(invalid.exit, 2);
    assert.deepEqual(invalid.trace, []);
    assert.equal(invalid.diagnostic, `${header}ARGS_REJECTED\nREQUEST_TOTAL 0\n`);
  }
  const help = run('success', { diagnostics: true, extra: ['--help'] });
  assert.equal(help.exit, 0);
  assert.deepEqual(help.trace, []);
  assert.equal(help.diagnostic, `${header}ARGS_HELP\nREQUEST_TOTAL 0\n`);
  const rejected = run('success', { diagnostics: true, extra: ['--arm-real-orders'] });
  assert.equal(rejected.exit, 2);
  assert.deepEqual(rejected.trace, []);
  assert.equal(rejected.diagnostic, `${header}ARGS_REJECTED\nREQUEST_TOTAL 0\n`);
  const existing = run('success', { diagnostics: true, existing: true });
  assert.equal(existing.exit, 2);
  assert.deepEqual(existing.trace, []);
  assert.equal(existing.diagnostic, `${header}ARGS_OK\nREAD_PAIR_PRESENT\nPRIVATE_OUT_REFUSED\nREQUEST_TOTAL 0\n`);
  if (process.platform === 'win32') {
    const interruptedTrace = run('trace-fail-after-entry', { diagnostics: true });
    assert.equal(interruptedTrace.exit, 1);
    assert.deepEqual(interruptedTrace.trace, []);
    assert.equal(interruptedTrace.diagnostic, `${header}ARGS_OK\nREAD_PAIR_PRESENT\nPRIVATE_OUT_READY\nPROBE_ENTER\n`);
    const afterFirst = run('trace-fail-after-first', { diagnostics: true });
    assert.equal(afterFirst.exit, 1);
    assert.equal(afterFirst.trace.length, 1);
    assert.equal(afterFirst.diagnostic, `${header}ARGS_OK\nREAD_PAIR_PRESENT\nPRIVATE_OUT_READY\nPROBE_ENTER\nREQUEST_START 1\n`);
    // The independent fixture sees these events; neither unfinished trace declares a final count.
    const beforeStart = run('interrupt-before-start', { diagnostics: true });
    assert.equal(beforeStart.exit, 9);
    assert.deepEqual(beforeStart.trace, []);
    assert.equal(beforeStart.diagnostic, `${header}ARGS_OK\nREAD_PAIR_PRESENT\nPRIVATE_OUT_READY\nPROBE_ENTER\n`);
    assert.doesNotMatch(beforeStart.diagnostic!, /REQUEST_TOTAL/);
    assert.equal(observedTotal(beforeStart.diagnostic), null);
    const afterStart = run('interrupt-after-start', { diagnostics: true });
    assert.equal(afterStart.exit, 9);
    assertTrace(afterStart.trace, [], 1);
    assert.equal(afterStart.diagnostic, `${header}ARGS_OK\nREAD_PAIR_PRESENT\nPRIVATE_OUT_READY\nPROBE_ENTER\nREQUEST_START 1\n`);
    assert.doesNotMatch(afterStart.diagnostic!, /REQUEST_TOTAL/);
    assert.equal(observedTotal(afterStart.diagnostic), null);
    for (const scenario of ['result-fail', 'result-close-fail']) {
      const failedResult = run(scenario, { diagnostics: true });
      assert.equal(failedResult.exit, 1);
      assert.equal(failedResult.trace.length, 12);
      assert.equal(failedResult.diagnostic, header + 'ARGS_OK\nREAD_PAIR_PRESENT\nPRIVATE_OUT_READY\nPROBE_ENTER\n' +
        Array.from({ length: 12 }, (_, i) => `REQUEST_START ${i + 1}\n`).join('') + 'OUTPUT_FAILED\nREQUEST_TOTAL 12\n');
    }
    const unsafe = run('success', { diagnostics: true, unsafeTraceParent: true });
    assert.equal(unsafe.exit, 1);
    assert.deepEqual(unsafe.trace, []);
    assert.equal(unsafe.factory, '');
    const unsafeResult = run('success', { diagnostics: true, unsafeResultParent: true });
    assert.equal(unsafeResult.exit, 2);
    assert.deepEqual(unsafeResult.trace, []);
    assert.equal(unsafeResult.factory, '');
    assert.equal(unsafeResult.diagnostic, `${header}ARGS_OK\nREAD_PAIR_PRESENT\nPRIVATE_OUT_REFUSED\nREQUEST_TOTAL 0\n`);

  }
  const occupied = run('success', { diagnostics: true, existingDiagnostics: true });
  assert.equal(occupied.exit, 1);
  assert.deepEqual(occupied.trace, []);
  assert.equal(occupied.diagnostic, 'existing diagnostic');
});
