// Starts agent-trader as one foreground service on 127.0.0.1: scheduler, eToro and news pollers,
// Jev lane, planner, strategy rules, sizer, risk engine, broker adapter, SQLite journal, minute
// reconciliation, and the local dashboard. Nothing starts at sign-in or runs in the background.
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Entry } from '@napi-rs/keyring';
import { createEtoroBroker, parseCloseLookup, parseOpenLookup } from '../src/broker/adapters/etoro/broker.ts';
import { ETORO_VENUE, etoroInstrumentId, etoroKey } from '../src/broker/adapters/etoro/venue.ts';
import { createTransport } from '../src/broker/adapters/etoro/transport.ts';
import { readProvenance } from '../src/provenance.ts';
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
import { loadLlmConfig } from '../src/llm/config.ts';
import { credentialKeyReader } from '../src/llm/keys.ts';

const { values } = parseArgs({
  options: {
    data: { type: 'string', default: 'data' },
    port: { type: 'string', default: process.env.PORT ?? '3000' },
    'risk-config': { type: 'string', default: DEFAULT_CONFIG_PATH },
    'planner-config': { type: 'string', default: DEFAULT_PLANNER_CONFIG_PATH },
    'max-order-cents': { type: 'string' },
    fixtures: { type: 'string' },
  },
});

const port = Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error('--port must be an integer from 0 to 65535');
}

const maxOrderCents = values['max-order-cents'] !== undefined ? Number(values['max-order-cents']) : null;
if (maxOrderCents !== null && (!Number.isSafeInteger(maxOrderCents) || maxOrderCents <= 0)) {
  throw new Error('--max-order-cents must be a positive integer');
}

const dataDir = values.data;
if (values.fixtures && resolve(dataDir) === resolve('data')) {
  throw new Error('--fixtures requires an explicit --data folder other than "data"');
}
mkdirSync(dataDir, { recursive: true });

const riskConfig = loadRiskConfig(values['risk-config']);
const plannerConfig = loadPlannerConfig(values['planner-config']);
// A refused config/llm.json stops the start rather than planning on routes nobody checked.
const llmConfig = plannerConfig.mode === 'providers' ? loadLlmConfig() : undefined;

let broker: ReturnType<typeof createEtoroBroker>;
let finnhub: ReturnType<typeof createFinnhub> | null = null;
let edgar: ReturnType<typeof createEdgar> | null = null;
let jevScreener: ReturnType<typeof createJevScreener> | null = null;
let anthropicApiKey: string | null = null;
let customClock: { now: () => number; sleep: (ms: number) => Promise<void> } | undefined;
let customRunPlanner: any;

if (values.fixtures) {
  const fx = JSON.parse(readFileSync(values.fixtures, 'utf8')) as Record<string, any>;
  const fixedNowMs = typeof fx.now === 'string' ? Date.parse(fx.now) : Date.now();
  customClock = { now: () => fixedNowMs, sleep: async () => {} };
  // Recorded eToro lookup answers, keyed by order number, go through the same parsers as live ones.
  // firstOrderId lets the order a fixture opens carry the number its recorded lookup answers for.
  let nextOrderId = Number.isInteger(fx.firstOrderId) ? fx.firstOrderId : 90001;
  const closeOrderIds: number[] = Array.isArray(fx.closeOrderIds) ? [...fx.closeOrderIds] : [];
  // Fixture files hold eToro's numeric instrument ids, as eToro answers them; the stand-in names
  // each instrument by its etoro: key, as the eToro adapter does.
  const keyOf = (item: Record<string, any>) => item.instrument ?? (typeof item.instrumentId === 'number' ? etoroKey(item.instrumentId) : null);
  broker = {
    ...ETORO_VENUE,
    async portfolio() {
      return { ...fx.portfolio, positions: (fx.portfolio?.positions ?? []).map((p: Record<string, any>) => ({ ...p, instrument: keyOf(p) })) };
    },
    async eligibility(symbols: readonly string[]) {
      return symbols.map(symbol => fx.eligibility?.[symbol] ? { ...fx.eligibility[symbol], instrument: keyOf(fx.eligibility[symbol]) } : {
        symbol, instrument: null, canOpen: false, canClose: false, allowOpenPosition: false,
        allowEntryOrders: false, fractionalUnits: false, maxUnits: null, minimumCents: null,
        allowedOrderQuantityType: null, unitsQuantityType: null,
      });
    },
    async open(_order, _reqId, guard) { guard?.(); return { orderId: nextOrderId++ }; },
    async lookupOpen(expected) {
      const recorded = fx.openLookups?.[String(expected.orderId)];
      const instrumentId = etoroInstrumentId(expected.instrument);
      if (recorded && instrumentId !== null) return parseOpenLookup(recorded, { ...expected, instrumentId });
      return { state: 'filled' as const, orderId: expected.orderId, positionId: nextOrderId + 1000 };
    },
    async close(_positionId, _instrument, _reqId, guard) { guard?.(); return { orderId: closeOrderIds.shift() ?? nextOrderId++ }; },
    async lookupClose(orderId) {
      const recorded = fx.closeLookups?.[String(orderId)];
      if (recorded) {
        const parsed = parseCloseLookup(recorded, orderId);
        if (parsed.state !== 'filled') return parsed;
        const remains = (fx.portfolio.positions as { positionId: number }[]).some(position => position.positionId === parsed.positionId);
        return { ...parsed, remainingUnits: remains ? 1 as const : 0 as const };
      }
      return { state: 'filled' as const, positionId: orderId, remainingUnits: 0 as const };
    },
    async cancel(_orderId, _reqId, guard) { guard?.(); return { accepted: true as const }; },
    async editStops() { return { accepted: true as const }; },
    async search(symbol: string) { return fx.search?.[symbol] ?? []; },
    async instruments(ids: readonly number[]) { return ids.map(id => fx.instruments?.[String(id)] ?? { instrumentId: id, symbol: null }); },
    async rates(ids: readonly number[]) { return ids.map(id => fx.rates?.[String(id)]).filter(Boolean); },
    async candles(id: number, interval: string) { return { bars: fx.candles?.[String(id)]?.[interval] ?? [], rejected: 0 }; },
  };
  finnhub = {
    async companyNews(symbol: string) { return fx.news?.[symbol] ?? []; },
  };
  edgar = {
    async recentFilings(stock: { symbol: string }) { return fx.filings?.[stock.symbol] ?? []; },
  };
  // The real screener runs over a caller that answers with the fixture's screening results, so each
  // call is reserved and settled on the AI spend ledger as a live Jev call is.
  jevScreener = createJevScreener({ client: {
    async systemOne(request: { questions: Record<string, unknown> }) {
      const chart = 'entry_match' in request.questions;
      const result = chart ? fx.jevChart : fx.jevNews;
      const answers = chart
        ? { entry_match: { noul: result.entryMatch }, invalidated: { noul: result.invalidated } }
        : { ticker_forward: { choice: result.tickerForward ?? result.ticker }, ticker_reversed: { choice: result.tickerReversed ?? result.ticker },
          material: { noul: result.material }, direction: { choice: result.direction }, contradicts: { noul: result.contradicts },
          promo: { noul: result.promo }, escalate: { noul: result.escalate } };
      return { model: result.model ?? 'jev-fixture', answers, usage: { input_tokens: result.inputTokens ?? null, output_tokens: result.outputTokens ?? null } };
    },
  } as any });
  if (fx.plan) {
    customRunPlanner = async (opts: { market: 'uk' | 'us'; trigger: 'scheduled' | 'jev-escalation' | 'manual' }) => {
      const p = { ...fx.plan, market: opts.market, trigger: opts.trigger };
      plannerStore.savePlan(p);
      return p;
    };
  }
} else {
  const vault = createVault(Entry);
  broker = createEtoroBroker({ send: createTransport(), vault });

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

  edgar = createEdgar({ getJson: createJsonGetter({ hosts: [SEC_HOST] }) });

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

  try {
    anthropicApiKey = readAnthropicKey(Entry, process.env);
  } catch {
    anthropicApiKey = null;
  }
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
  llmConfig,
  readLlmKey: values.fixtures ? undefined : credentialKeyReader(Entry),
  haltFile: join(dataDir, 'HALT'),
  maxOrderCents,
  provenance: readProvenance(values['risk-config'], values['planner-config']),
  clock: customClock,
  runPlanner: customRunPlanner,
});

const dashboard = createDashboardServer(service);
const address = await dashboard.listen(port);
console.log(`agent-trader dashboard listening on ${address.url}`);
console.log(`Kill switch off code for this run: ${dashboard.offCode}`);

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) {
    console.log(`Force exiting (${signal})...`);
    process.exit(1);
  }
  stopping = true;
  console.log(`Stopping agent-trader (${signal})...`);
  await service.stop();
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

await service.start();
