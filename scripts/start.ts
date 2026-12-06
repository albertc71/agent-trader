// Starts agent-trader as one foreground service on 127.0.0.1: scheduler, eToro and news pollers,
// Jev lane, planner, strategy rules, sizer, risk engine, broker adapter, SQLite journal, minute
// reconciliation, and the local dashboard. Nothing starts at sign-in or runs in the background.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { Entry } from '@napi-rs/keyring';
import { createEtoroBroker } from '../src/broker/etoro.ts';
import { createTransport } from '../src/broker/transport.ts';
import { createJevClient, createJevScreener } from '../src/jev/client.ts';
import { openJevStore } from '../src/jev/store.ts';
import { createDashboardServer } from '../src/loop/dashboard.ts';
import { createTradingService } from '../src/loop/service.ts';
import { openLoopStore } from '../src/loop/store.ts';
import { openMarketStore } from '../src/market/store.ts';
import { createEdgar, SEC_HOST } from '../src/news/edgar.ts';
import { createFinnhub, FINNHUB_HOST } from '../src/news/finnhub.ts';
import { createJsonGetter } from '../src/news/http.ts';
import { openJournal } from '../src/orders/journal.ts';
import { DEFAULT_PLANNER_CONFIG_PATH, loadPlannerConfig } from '../src/planner/config.ts';
import { openPlannerStore } from '../src/planner/store.ts';
import { DEFAULT_CONFIG_PATH, loadRiskConfig } from '../src/risk/config.ts';
import { openRiskStore } from '../src/risk/store.ts';
import { createVault, readAnthropicKey, readFinnhubKey, readTypesafeKey } from '../src/secrets.ts';

const { values } = parseArgs({
  options: {
    data: { type: 'string', default: 'data' },
    port: { type: 'string', default: process.env.PORT ?? '3000' },
    'risk-config': { type: 'string', default: DEFAULT_CONFIG_PATH },
    'planner-config': { type: 'string', default: DEFAULT_PLANNER_CONFIG_PATH },
  },
});

const port = Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error('--port must be an integer from 0 to 65535');
}

const dataDir = values.data;
mkdirSync(dataDir, { recursive: true });

const riskConfig = loadRiskConfig(values['risk-config']);
const plannerConfig = loadPlannerConfig(values['planner-config']);

const vault = createVault(Entry);
const broker = createEtoroBroker({ send: createTransport(), vault });

let finnhub = null;
try {
  const finnhubKey = readFinnhubKey(Entry, process.env);
  if (finnhubKey) {
    finnhub = createFinnhub({ getJson: createJsonGetter({ hosts: [FINNHUB_HOST] }), key: finnhubKey });
  } else {
    console.log('Finnhub key not configured; US news polling is skipped.');
  }
} catch {
  console.log('Finnhub key could not be read; US news polling is skipped.');
}

const edgar = createEdgar({ getJson: createJsonGetter({ hosts: [SEC_HOST] }) });

let jevScreener = null;
try {
  const typesafeKey = readTypesafeKey(Entry, process.env);
  if (typesafeKey) {
    jevScreener = createJevScreener({ client: createJevClient({ apiKey: typesafeKey }) });
  } else {
    console.log('TypeSafe key not configured; Jev fast-lane screening is skipped.');
  }
} catch {
  console.log('TypeSafe key could not be read; Jev fast-lane screening is skipped.');
}

let anthropicApiKey: string | null = null;
try {
  anthropicApiKey = readAnthropicKey(Entry, process.env);
} catch {
  anthropicApiKey = null;
}

const riskStore = openRiskStore(join(dataDir, 'risk.sqlite'));
const marketStore = openMarketStore(join(dataDir, 'market.sqlite'));
const journal = openJournal(join(dataDir, 'orders.sqlite'));
const jevStore = openJevStore(join(dataDir, 'jev.sqlite'));
const plannerStore = openPlannerStore(join(dataDir, 'planner.sqlite'));
const loopStore = openLoopStore(join(dataDir, 'loop.sqlite'));

const service = createTradingService({
  broker,
  journal,
  riskStore,
  riskConfig,
  marketStore,
  jevStore,
  plannerStore,
  plannerConfig,
  loopStore,
  finnhub,
  edgar,
  jevScreener,
  anthropicApiKey,
  haltFile: join(dataDir, 'HALT'),
});

const dashboard = createDashboardServer(service);
const address = await dashboard.listen(port);
console.log(`agent-trader dashboard listening on ${address.url}`);

await service.start();

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  console.log(`Stopping agent-trader (${signal})...`);
  service.stop();
  await dashboard.close();
  loopStore.close();
  plannerStore.close();
  jevStore.close();
  journal.close();
  marketStore.close();
  riskStore.close();
}

process.on('SIGINT', () => { shutdown('SIGINT').finally(() => process.exit(0)); });
process.on('SIGTERM', () => { shutdown('SIGTERM').finally(() => process.exit(0)); });
