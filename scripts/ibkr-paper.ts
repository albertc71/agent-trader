// Runs the offline IBKR paper engine's reconcile loop against a stand-in Gateway, with a read-only status
// page on 127.0.0.1. It opens no connection to IBKR, reads no key and sends no order: the connect call is
// not written, so only --stand-in starts. --once runs one tick, prints the status and exits.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createGatewayStandIn } from '../src/broker/adapters/ibkr/gateway-stand-in.ts';
import { IBKR_PAPER_DEFAULTS } from '../src/broker/adapters/ibkr/paper-engine.ts';
import { createIbkrPaperRuntime } from '../src/broker/adapters/ibkr/paper-runtime.ts';
import { DEFAULT_CONFIG_PATH } from '../src/risk/config.ts';

const { values } = parseArgs({
  options: {
    'stand-in': { type: 'boolean', default: false },
    script: { type: 'string' },
    account: { type: 'string', default: 'DU0000001' },
    'client-id': { type: 'string', default: '3' },
    data: { type: 'string' },
    port: { type: 'string' },
    interval: { type: 'string', default: '60' },
    'risk-config': { type: 'string' },
    once: { type: 'boolean', default: false },
  },
  strict: true,
});

if (!values['stand-in']) {
  console.error('The IBKR paper engine has no live connection yet; start it with --stand-in to run it against a scripted stand-in.');
  process.exit(1);
}
const port = Number(values.port ?? IBKR_PAPER_DEFAULTS.port);
const clientId = Number(values['client-id']);
const intervalSeconds = Number(values.interval);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port must be an integer from 0 to 65535');
if (!Number.isInteger(clientId) || clientId < 0) throw new Error('--client-id must be a non-negative integer');
if (!(intervalSeconds >= 1)) throw new Error('--interval must be at least one second');

// Without --script the stand-in answers a synthetic paper account: US$100,000 cash and net liquidation,
// nothing held. The figures are made up for the offline loop and say nothing about any real account.
const script = values.script ? JSON.parse(readFileSync(values.script, 'utf8')) as Parameters<typeof createGatewayStandIn>[0]
  : { summary: [{ tag: 'TotalCashValue', value: '100000', currency: 'USD' }, { tag: 'NetLiquidation', value: '100000', currency: 'USD' }] };
const standIn = createGatewayStandIn(script);
const runtime = createIbkrPaperRuntime({
  dataDir: values.data ?? IBKR_PAPER_DEFAULTS.dataDir,
  gateway: standIn.gateway,
  account: values.account!,
  clientId,
  baseCurrency: 'USD',
  riskConfigPath: values['risk-config'] ?? DEFAULT_CONFIG_PATH,
  intervalMs: intervalSeconds * 1000,
  log: line => console.error(line),
});
// The stand-in plays the part of Gateway's answer to a connect: the one expected paper account.
standIn.managedAccounts(values.account!);

if (values.once) {
  await runtime.tick();
  const status = runtime.status();
  console.log(JSON.stringify(status));
  await runtime.stop();
  process.exit(status.error === null && status.connection === 'confirmed' ? 0 : 1);
}

const server = createServer((request, response) => {
  if (request.method !== 'GET' || request.url !== '/status') { response.writeHead(request.method === 'GET' ? 404 : 405).end(); return; }
  response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(runtime.status()));
});
await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
const address = server.address();
console.log(`agent-trader IBKR paper (stand-in, orders refused) status on http://127.0.0.1:${typeof address === 'object' && address ? address.port : port}/status`);
runtime.start();
await runtime.tick();

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) process.exit(1);
  stopping = true;
  console.log(`Stopping IBKR paper engine (${signal})...`);
  await runtime.stop();
  server.close(() => process.exit(0));
}
process.on('SIGINT', () => { void shutdown('SIGINT'); });
process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
