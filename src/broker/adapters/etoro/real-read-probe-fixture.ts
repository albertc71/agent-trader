import https from 'node:https';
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
https.request = scriptedRequest(({ url, method, headers, body }) => {
  let protectedFromRename: boolean | undefined;
  if (scenario === 'output-identity' && method === 'GET' && url.pathname === '/api/v1/trading/info/real/pnl') {
    const output = process.env.ETORO_PROBE_FIXTURE_OUTPUT;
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
}).request;
