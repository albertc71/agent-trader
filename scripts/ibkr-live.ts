// Runs the live IBKR engine with its dashboard on 127.0.0.1, where the first orders are approved. No live
// connection is wired yet, so only --stand-in starts: it opens no connection to IBKR and reads no key.
// Without --arm-real-orders the engine sends nothing.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createGatewayStandIn } from '../src/broker/adapters/ibkr/gateway-stand-in.ts';
import { createIbkrLiveLoop, IBKR_LIVE_DEFAULTS } from '../src/broker/adapters/ibkr/live-loop.ts';
import { createDashboardServer } from '../src/loop/dashboard.ts';

const { values } = parseArgs({
  options: {
    'stand-in': { type: 'boolean', default: false },
    script: { type: 'string' },
    account: { type: 'string', default: 'U0000001' },
    'client-id': { type: 'string', default: '4' },
    data: { type: 'string' },
    port: { type: 'string' },
    'risk-config': { type: 'string' },
    registry: { type: 'string' },
    ladder: { type: 'string' },
    'strategy-public-key': { type: 'string' },
    isa: { type: 'boolean', default: false },
    'arm-real-orders': { type: 'boolean', default: false },
    once: { type: 'boolean', default: false },
  },
  strict: true,
});

if (!values['stand-in']) {
  console.error('The live IBKR engine has no live connection yet; start it with --stand-in to run it against a scripted stand-in.');
  process.exit(1);
}
const port = Number(values.port ?? IBKR_LIVE_DEFAULTS.port);
const clientId = Number(values['client-id']);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port must be an integer from 0 to 65535');
if (!Number.isInteger(clientId) || clientId < 0) throw new Error('--client-id must be a non-negative integer');

// Without --script the stand-in answers a made-up account holding 1,000 in its base currency and nothing else.
const currency = values.isa ? 'GBP' : 'USD';
const script = values.script ? JSON.parse(readFileSync(values.script, 'utf8')) as Parameters<typeof createGatewayStandIn>[0] : {
  summary: ['TotalCashValue', 'SettledCash', 'NetLiquidation'].map(tag => ({ tag, value: '1000', currency })),
  contracts: [{ conId: 12087792, symbol: 'GBP', currency: 'USD', exchange: 'IDEALPRO', secType: 'CASH' }],
  // The made-up pound rate is as of whenever it is read.
  quotes: { 12087792: { conId: 12087792, ask: 1.2702, bid: 1.2698, marketDataType: 1, tickType: 2, get sourceTimeMs() { return Date.now(); } } },
};
const { registry, ladder, 'strategy-public-key': publicKeyPath } = values;
if ([registry, ladder, publicKeyPath].some(value => value !== undefined) && !(registry && ladder && publicKeyPath)) {
  throw new Error('A signed-strategy stand-in run needs --registry, --ladder and --strategy-public-key together');
}
const publicKey = publicKeyPath ? readFileSync(publicKeyPath, 'utf8') : null;
const signedStrategies = registry && ladder && publicKey !== null
  ? { registry, ladder, publicKeyPem: () => publicKey } : undefined;
const standIn = createGatewayStandIn(script);
const engine = await createIbkrLiveLoop({
  dataDir: values.data ?? IBKR_LIVE_DEFAULTS.dataDir,
  gateway: standIn.gateway,
  account: values.account!,
  clientId,
  riskConfigPath: values['risk-config'],
  signedStrategies,
  isa: values.isa,
  armRealOrders: values['arm-real-orders'],
});
// The stand-in plays the part of Gateway's answer to a connect: the one expected account.
standIn.managedAccounts(values.account!);

if (values.once) {
  await engine.service.tick();
  const state = engine.service.getState();
  console.log(JSON.stringify({ armed: state.real!.ordersArmed, cashCents: state.account.cashCents, error: state.status.lastError }));
  await engine.close();
  process.exit(state.status.lastError === null ? 0 : 1);
}

const dashboard = createDashboardServer(engine.service, { environment: 'real', standIn: 'IBKR stand-in' });
const address = await dashboard.listen(port);
console.log(`agent-trader IBKR live engine (stand-in, ${engine.ordersArmed ? 'armed' : 'orders held'}) dashboard on ${address.url}`);
console.log(`Code to turn the kill switch off: ${dashboard.offCode}`);
await engine.service.start();

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) process.exit(1);
  stopping = true;
  console.log(`Stopping IBKR live engine (${signal})...`);
  await dashboard.close();
  await engine.close();
  process.exit(0);
}
process.on('SIGINT', () => { void shutdown('SIGINT'); });
process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
