import https from 'node:https';
import childProcess from 'node:child_process';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { Transform } from 'node:stream';
import { appendFileSync, renameSync, writeFileSync } from 'node:fs';
import { scriptedRequest } from '../../test-request.ts';

const STAND_IN_READ = { app: 'offline-public-read-key', user: 'offline-private-read-key' };
const PRIVATE_MARKER = 'PrivateAccountMarker';

// AAPL and VOD.L use the shapes exercised by the Demo adapter tests. The other rows extend the
// documented eligibility example to the ten requested symbols without representing any account.
const instruments: readonly (readonly [string, number])[] = [
  ['AAPL', 1001], ['MSFT', 1002], ['NVDA', 1005], ['AMZN', 1006], ['GOOGL', 1007],
  ['VOD.L', 2045], ['BARC.L', 2067], ['HSBA.L', 2192], ['BP.L', 2083], ['AZN.L', 2075],
];

const trace = process.env.ETORO_PROBE_FIXTURE_TRACE;
if (!trace) throw new Error('The offline probe fixture requires a trace path');
const scenario = process.env.ETORO_PROBE_FIXTURE_CASE;
const factoryTrace = process.env.ETORO_PROBE_FIXTURE_FACTORY;
if (!factoryTrace) throw new Error('The offline probe fixture requires a factory trace');
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === '@napi-rs/keyring') {
    appendFileSync(factoryTrace, 'KEYSTORE\n');
    throw new Error('Credential store forbidden in the offline fixture');
  }
  return nextResolve(specifier, context);
} });
let startAcknowledged = scenario !== 'ack-barrier';
let traceInput: ReturnType<typeof childProcess.spawn>['stdin'];
let traceWriter: childProcess.ChildProcess | undefined;
let resultWriter: childProcess.ChildProcess | undefined;
function interrupt() {
  const children = [traceWriter, resultWriter].filter((child): child is childProcess.ChildProcess => child !== undefined);
  const closed = children.map(child => new Promise<void>(done => {
    if (child.exitCode !== null || child.signalCode !== null) done();
    else { child.once('close', () => done()); child.kill(); }
  }));
  void Promise.all(closed).then(() => process.exit(9));
}
if (scenario === 'trace-fail-after-entry' || scenario === 'trace-fail-after-first' || scenario === 'result-fail' || scenario === 'result-close-fail' || scenario === 'interrupt-before-start' || scenario === 'interrupt-after-start' || scenario === 'ack-barrier' || scenario === 'chain-order') {
  const spawn = childProcess.spawn;
  function wrappedSpawn(command: string, args: readonly string[], options: childProcess.SpawnOptions): childProcess.ChildProcess {
    let actualArgs = scenario === 'result-close-fail' ? args.map(value => value.includes('CopyTo($file)')
      ? value.replace('$file.Dispose()', '$file.Dispose(); exit 1') : value) : args;
    if (scenario === 'chain-order') {
      const target = process.env.ETORO_PROBE_FIXTURE_CHAIN;
      if (!target) throw new Error('Missing directory-chain observation path');
      const escaped = target.replaceAll("'", "''");
      actualArgs = actualArgs.map(value => {
        if (!value.includes('$file = [IO.File]::Open')) return value;
        const kind = value.includes('$file.Flush($true)') ? 'TRACE' : 'RESULT';
        const record = (event: string) => `[IO.File]::AppendAllText('${escaped}', '${kind}|' + ${event} + "\u000a"); `;
        return value.replace('$acl = $directory.GetAccessControl()', `${record('$directory.FullName')}$acl = $directory.GetAccessControl()`)
          .replace('AssertPrivate ($parent.GetAccessControl())', `${record("'PRIVATE'")}AssertPrivate ($parent.GetAccessControl())`)
          .replace('$file = [IO.File]::Open', `${record("'OPEN'")}$file = [IO.File]::Open`);
      });
    }
    const child = spawn(command, actualArgs, options);
    if (args?.some(value => value.includes('CopyTo($file)'))) resultWriter = child;
    if (args?.some(value => value.includes('$file.Flush($true)'))) {
      traceInput = child.stdin;
      traceWriter = child;
      if ((scenario === 'interrupt-before-start' || scenario === 'trace-fail-after-entry' || scenario === 'ack-barrier') && child.stdout) {
        // Hold the probe-entry acknowledgement so no request can race the interruption.
        let acknowledgements = 0;
        let pending = '';
        const barrier = new Transform({
          transform(chunk, _encoding, callback) {
            pending += String(chunk);
            let end: number;
            while ((end = pending.indexOf('\n')) !== -1) {
              const line = pending.slice(0, end + 1);
              pending = pending.slice(end + 1);
              acknowledgements++;
              if (acknowledgements === 6 && scenario !== 'ack-barrier') {
                if (scenario === 'interrupt-before-start') interrupt();
                else child.kill();
              } else if (acknowledgements === 7 && scenario === 'ack-barrier') {
                setImmediate(() => { startAcknowledged = true; this.push(line); });
              } else this.push(line);
            }
            callback();
          },
        });
        child.stdout.pipe(barrier);
        Object.defineProperty(child, 'stdout', { value: barrier });
      }
    }
    return child;
  }
  Object.defineProperty(childProcess, 'spawn', { value: wrappedSpawn, configurable: true, writable: true });
  syncBuiltinESMExports();
}
const scripted = scriptedRequest(({ url, method, headers, body }) => {
  if (scenario === 'trace-fail-after-first') traceInput?.destroy();
  if (scenario === 'result-fail') resultWriter?.kill();
  let protectedFromRename: boolean | undefined;
  if ((scenario === 'output-identity' || scenario === 'diagnostic-identity') && method === 'GET' && url.pathname === '/api/v1/trading/info/real/pnl') {
    const output = scenario === 'diagnostic-identity' ? process.env.ETORO_PROBE_FIXTURE_DIAGNOSTICS : process.env.ETORO_PROBE_FIXTURE_OUTPUT;
    if (!output) throw new Error('Missing offline fixture output path');
    try {
      renameSync(output, `${output}.moved`);
      protectedFromRename = false;
      writeFileSync(output, 'replacement file', { flag: 'wx' });
    } catch (error) {
      if (protectedFromRename !== false) protectedFromRename = ['EACCES', 'EPERM', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '');
    }
  }
  appendFileSync(trace, `${JSON.stringify({
    origin: url.origin, path: url.pathname + url.search, method, body: body ? JSON.parse(body) : null,
    usedReadPair: headers['x-api-key'] === STAND_IN_READ.app && headers['x-user-key'] === STAND_IN_READ.user, protectedFromRename,
  })}\n`);
  if (scenario === 'interrupt-after-start') interrupt();
  const ok = (value: unknown) => ({ status: 200, body: JSON.stringify(value) });
  const refused = (status: number) => ({ status, body: JSON.stringify({ errorCode: PRIVATE_MARKER, message: STAND_IN_READ.user }) });
  if (method === 'GET' && url.pathname === '/api/v1/trading/info/real/pnl') {
    if (scenario === 'portfolio-429') return { ...refused(429), headers: { 'retry-after': '0' } };
    if (scenario === 'portfolio-401') return refused(401);
    const positions = scenario === 'empty' ? [] : [{ positionID: 3384520391, instrumentID: 1005, units: 7.343, note: PRIVATE_MARKER }, { positionID: 34529121, instrumentID: 2273 }];
    const mirrors = scenario === 'empty' ? [] : [{ positions: [{ positionId: 34529121 }, scenario === 'portfolio-incomplete' ? { instrumentID: 2471 } : { positionID: 35156987 }] }];
    return ok({ clientPortfolio: { credit: 2038.26, positions, orders: [{ orderID: 13902598 }], mirrors } });
  }
  if (method === 'POST' && url.pathname === '/api/v2/trading/info/eligibility') {
    if (scenario === 'eligibility-403') return refused(403);
    const eligibilities = instruments.map(([symbol, instrumentId]) => ({
      symbol, instrumentId, allowOpenPosition: symbol !== 'BARC.L', requiresW8Ben: symbol.endsWith('.L') ? null : true,
      minPositionExposure: 10, maxUnitsPerOrder: 2_000, unitsQuantityType: symbol === 'BARC.L' ? 'WholeUnits' : 'FractionalUnits',
      leverageConfigs: [
        { direction: 'Long', settlementType: 'REAL', leverageValues: scenario === 'partial' && symbol === 'AAPL' ? ['1'] : [1],
          isPotential: false, minPositionAmount: symbol === 'VOD.L' ? 20 : 5 },
        { direction: 'Long', settlementType: 'CFD', leverageValues: [1, 2], isPotential: true, minPositionAmount: 25 },
      ],
    }));
    const resolved = /^resolved-(\d+)$/.exec(scenario ?? '');
    if (resolved) eligibilities.splice(Number(resolved[1]));
    if (scenario === 'partial') {
      eligibilities[9] = { ...eligibilities[9], instrumentId: eligibilities[7].instrumentId };
      eligibilities.push({ ...eligibilities[1], instrumentId: 1010 });
      eligibilities.splice(4, 1);
    }
    return ok({ currency: 'usd', eligibilities });
  }
  if (method === 'POST' && url.pathname === '/api/v2/trading/info/costs') {
    const { instrumentId } = JSON.parse(body);
    if (scenario === 'partial' && instrumentId === 1005) return refused(403);
    if (scenario === 'partial' && instrumentId === 1006) return ok({ instrumentId: 1001, costs: [] });
    if (scenario === 'partial' && instrumentId === 2067) return ok({ instrumentId, costs: [{ costType: 'marketSpread', value: 0.03, currency: 'USD' }] });
    if (scenario === 'partial' && instrumentId === 2083) return ok({ instrumentId, symbol: 'VOD.L', costs: [] });
    return ok({ instrumentId, costs: [
      { costType: 'marketSpread', value: 0.03, currency: 'USD' },
      { costType: 'markup', value: 0.02, currency: 'USD' },
      { costType: 'transactionFee', value: 0, currency: 'USD' },
      ...(instrumentId >= 2000 ? [{ costType: 'sdrt', value: 0.25, currency: 'USD' }] : []),
    ], extra: PRIVATE_MARKER });
  }
  return refused(404);
});
Object.defineProperty(https, 'request', { value: (...args: unknown[]) => {
  if (process.env.ETORO_REAL_READ_PUBLIC_KEY !== undefined || process.env.ETORO_REAL_READ_PRIVATE_KEY !== undefined) appendFileSync(factoryTrace, 'READ_ENV_RETAINED\n');
  appendFileSync(factoryTrace, `FACTORY ${startAcknowledged ? 'ACKED' : 'UNACKED'}\n`);
  return Reflect.apply(scripted.request, https, args);
}, configurable: true, writable: true });
