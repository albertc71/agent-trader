// Builds the trading service the way npm start and the desktop app both run it: one engine lock per
// data folder, the configs, the eToro broker or a recorded stand-in, every store, and the service.
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { claimStores } from '../environment.ts';
import type { Environment } from '../environment.ts';
import { loadRealRiskConfig } from '../real/config.ts';
import { openRealStore } from '../real/store.ts';
import { parseCostQuote } from '../broker/adapters/etoro/broker.ts';
import { acquireEngineLock, EngineLockedError } from './engine-lock.ts';
import type { EngineLock } from './engine-lock.ts';
import { Entry } from '../keyring.ts';
import { createEtoroBroker, parseCloseLookup, parseOpenLookup, parseTradeHistory } from '../broker/adapters/etoro/broker.ts';
import { etoroInstrumentId, etoroKey, etoroVenue } from '../broker/adapters/etoro/venue.ts';
import { createTransport } from '../broker/adapters/etoro/transport.ts';
import type { BrokerAdapter } from '../broker/adapter.ts';
import { systemClock, type Clock } from '../broker/budget.ts';
import { readProvenance } from '../provenance.ts';
import { createJevClient, createJevScreener } from '../jev/client.ts';
import type { JevScreener } from '../jev/client.ts';
import { openJevStore } from '../jev/store.ts';
import { credentialKeys } from '../lab/registry.ts';
import { readLiveStrategies } from '../lab/live.ts';
import { createTradingService } from './service.ts';
import { openLoopStore } from './store.ts';
import { openMarketStore } from '../market/store.ts';
import { readFeedPolicy } from '../market/feed-policy.ts';
import { openFeedPlanReceipts } from '../market/feed-plan-receipts.ts';
import { createTiingo, readTiingoKey } from '../market/tiingo.ts';
import { openFeedCopyRegistry } from '../market/feed-copy-registry.ts';
import { requireFeedStorageEntitlement } from '../market/feed-storage-entitlement.ts';
import { openRegisteredTiingoStore } from '../market/tiingo-store.ts';
import { createFeedScheduler } from '../market/feed-scheduler.ts';
import { openRegisteredFeedScreenStore } from '../market/feed-screen-store.ts';
import { readDeploymentBinding, hasTiingoStorageBinding } from '../market/deployment-binding-store.ts';
import { TIINGO_PRODUCTS } from '../market/clearance.ts';
import type { FeedDataset } from '../market/clearance.ts';
import { WATCHLIST } from '../watchlist.ts';
import { createEdgar, createSubmissionsGetter } from '../news/edgar.ts';
import type { Edgar } from '../news/edgar.ts';
import { createFinnhub, FINNHUB_HOST } from '../news/finnhub.ts';
import type { Finnhub } from '../news/finnhub.ts';
import { createJsonGetter } from '../news/http.ts';
import { openJournal } from '../orders/journal.ts';
import { loadPlannerConfig } from '../planner/config.ts';
import { openPlannerStore } from '../planner/store.ts';
import type { PlannerStore } from '../planner/store.ts';
import { loadRiskConfig } from '../risk/config.ts';
import { openRiskStore } from '../risk/store.ts';
import { checkRealKeys, createVault, readAnthropicKey, readFinnhubKey, readTypesafeKey } from '../secrets.ts';
import { loadLlmConfig } from '../llm/config.ts';
import { DEFAULT_REAL_SCHEDULE_CONFIG_PATH, DEFAULT_SCHEDULE_CONFIG_PATH, loadScheduleConfig } from '../schedule/config.ts';
import { credentialKeyReader } from '../llm/keys.ts';

export { acquireEngineLock, EngineLockedError } from './engine-lock.ts';
export type { EngineLock } from './engine-lock.ts';

export interface RuntimeOptions {
  dataDir: string;
  riskConfigPath: string;
  plannerConfigPath: string;
  llmConfigPath: string;
  // When buys are decided: config/schedule.json for Demo and config/schedule-real.json for Real when not given.
  scheduleConfigPath?: string;
  // The operator-signed registry and the promotion ladder the loop reads for approved strategies; the
  // lab's own defaults, relative to the folder the engine is started from, when not given.
  registryPath?: string;
  ladderPath?: string;
  maxOrderCents?: number | null;
  // A recorded-answers file (as scripts/start.ts --fixtures takes): no keys are read and nothing is sent.
  fixturesPath?: string;
  log?: (line: string) => void;
  // The account the engine trades, fixed for its whole run; Demo unless given.
  environment?: Environment;
  // The local port that holds the one-Real-engine-per-computer lock; REAL_LOCK_PORT unless a test moves
  // it. npm start moves it only for a recorded run, through launchLockPort.
  machineLockPort?: number;
  // A Real engine places, cancels, closes and edits no order unless it is started armed for the pilot.
  armRealOrders?: boolean;
}

export const REAL_LOCK_PORT = 47301;

// The Real lock port a launch takes, from its --real-lock-port. Only a recorded Real run may move it:
// it reads no key and sends nothing, so moving its lock cannot put two engines on one account's money,
// and tests that start npm start then never meet another run's engine on the computer's port. A live
// Real start always takes REAL_LOCK_PORT, a Demo start takes no Real lock, and naming a port on either
// is refused rather than ignored.
export function launchLockPort(given: string | undefined, environment: Environment, fixturesPath: string | undefined): number {
  if (given === undefined) return REAL_LOCK_PORT;
  if (environment !== 'real' || fixturesPath === undefined || fixturesPath.trim() === '') {
    throw new Error('--real-lock-port needs --env real and --fixtures with a recorded answers file');
  }
  const port = /^[0-9]{1,5}$/.test(given) ? Number(given) : NaN;
  if (!(port >= 1 && port <= 65535)) throw new Error('--real-lock-port must be a whole number from 1 to 65535');
  return port;
}

// One live Real engine per computer, whatever folder or Windows account starts it: a second would share
// the account's money and the open cap without seeing the first one's orders. A recorded Real run takes
// the same lock unless its launcher moves it (launchLockPort). The lock is a listening
// socket on a fixed local port, one namespace for every account on the computer, which the operating
// system frees when its holder exits, crashes included. Nothing is served on it.
export async function acquireMachineLock(port: number, holder = 'A Real engine'): Promise<EngineLock> {
  const server = createServer(socket => socket.destroy());
  try {
    await new Promise<void>((done, fail) => {
      server.once('error', fail);
      server.listen({ port, host: '127.0.0.1', exclusive: true }, () => done());
    });
  } catch (error) {
    server.close();
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'EADDRINUSE' || code === 'EACCES') throw new EngineLockedError(`127.0.0.1:${port}`, null, `${holder} already runs on this computer, or another program holds its lock port`);
    throw error;
  }
  server.unref();
  let held = true;
  return { path: `127.0.0.1:${port}`, release() { if (held) { held = false; server.close(); } } };
}

// The SQLite stores an engine keeps in its data folder, each stamped with its environment.
const STORES = ['risk.sqlite', 'market.sqlite', 'orders.sqlite', 'jev.sqlite', 'planner.sqlite', 'loop.sqlite'];

// Recorded runs write their stores into the folder they are given, so they must never be pointed at
// the folder a live run trades from.
// A fixtures path that was given but names nothing would read as no fixtures at all and start the
// live engine, so it is refused wherever a launcher passes one.
function assertFixturesPathNamed(fixturesPath: string | undefined): void {
  if (fixturesPath !== undefined && fixturesPath.trim() === '') throw new Error('--fixtures needs the path of a recorded answers file');
}

export function assertFixturesDataDir(dataDir: string, liveDataDir: string, fixturesPath: string | undefined): void {
  assertFixturesPathNamed(fixturesPath);
  if (fixturesPath && resolve(dataDir) === resolve(liveDataDir)) {
    throw new Error('--fixtures requires an explicit --data folder other than "data"');
  }
}

export async function createRuntime(options: RuntimeOptions) {
  const { dataDir, riskConfigPath, plannerConfigPath, llmConfigPath, scheduleConfigPath, registryPath, ladderPath, maxOrderCents = null, fixturesPath, log = console.log,
    environment = 'demo', machineLockPort = REAL_LOCK_PORT, armRealOrders = false } = options;
  // The loop applies only a positive whole cap, so any other value would quietly lift it; it is refused instead.
  if (maxOrderCents !== null && (!Number.isSafeInteger(maxOrderCents) || maxOrderCents <= 0)) {
    throw new Error('--max-order-cents must be a positive integer');
  }
  assertFixturesPathNamed(fixturesPath);
  mkdirSync(dataDir, { recursive: true });
  const lock = acquireEngineLock(dataDir);
  let machineLock: EngineLock | null;
  try {
    machineLock = environment === 'real' ? await acquireMachineLock(machineLockPort) : null;
  } catch (error) {
    lock.release();
    throw error;
  }
  try {
    return await build();
  } catch (error) {
    machineLock?.release();
    lock.release();
    throw error;
  }

  async function build() {
    // Every store is claimed for this engine before any is opened, so a Real engine never writes into
    // a Demo folder, a Demo engine into a Real one, or a live Real engine into a recorded Real run's.
    const owner = environment === 'real' && fixturesPath ? 'real-recorded' : environment;
    claimStores([...STORES, ...(environment === 'real' ? ['real.sqlite'] : [])].map(name => join(dataDir, name)), owner);
    const realConfig = environment === 'real' ? loadRealRiskConfig(riskConfigPath) : null;
    const riskConfig = realConfig ? realConfig.risk : loadRiskConfig(riskConfigPath);
    let policyUnreadable = false;
    const feedPolicy = (() => {
      try { return readFeedPolicy(dataDir); }
      catch {
        policyUnreadable = true;
        log('Feed policy is unreadable; model calls and new buys are disabled.');
        return { source: 'tiingo' as const, generation: null };
      }
    })();
    const plannerConfig = loadPlannerConfig(plannerConfigPath);
    // A refused config/llm.json stops the start rather than planning on routes nobody checked.
    const llmConfig = plannerConfig.mode === 'providers' ? loadLlmConfig(llmConfigPath) : undefined;
    // A refused schedule file stops the start too: a schedule the check refuses is never run.
    const schedule = loadScheduleConfig(scheduleConfigPath ?? (environment === 'real' ? DEFAULT_REAL_SCHEDULE_CONFIG_PATH : DEFAULT_SCHEDULE_CONFIG_PATH));

    let broker: BrokerAdapter;
    let finnhub: Finnhub | null = null;
    let edgar: Edgar | null = null;
    let jevScreener: JevScreener | null = null;
    let anthropicApiKey: string | null = null;
    let customClock: Clock | undefined;
    let customRunPlanner: any;
    // The recorded planner saves its plan in the store opened below.
    let plannerStoreRef: PlannerStore | null = null;

    if (fixturesPath) {
      const recorded = recordedParts(JSON.parse(readFileSync(fixturesPath, 'utf8')) as Record<string, any>, () => plannerStoreRef!, environment);
      ({ broker, finnhub, edgar, jevScreener } = recorded);
      customClock = recorded.clock;
      customRunPlanner = recorded.runPlanner;
    } else {
      // A Real start is refused unless every Real key is stored and none equals a Demo key.
      if (environment === 'real') checkRealKeys(Entry);
      const vault = createVault(Entry, environment);
      broker = createEtoroBroker({ send: createTransport({ environment, realOrdersArmed: armRealOrders }), vault, environment });

      try {
        const finnhubKey = feedPolicy.source === 'legacy' ? readFinnhubKey(Entry, process.env) : null;
        if (finnhubKey) {
          finnhub = createFinnhub({ getJson: createJsonGetter({ hosts: [FINNHUB_HOST] }), key: finnhubKey });
        } else {
          log(feedPolicy.source === 'tiingo' ? 'Finnhub polling is disabled under the feed policy.' : 'Finnhub key not configured; US news polling is skipped.');
        }
      } catch {
        log('Finnhub key could not be read; US news polling is skipped.');
      }

      edgar = createEdgar({ getJson: createSubmissionsGetter() });

      try {
        const typesafeKey = readTypesafeKey(Entry, process.env);
        if (typesafeKey && feedPolicy.source === 'tiingo' && !policyUnreadable) {
          const binding = readDeploymentBinding(dataDir, 'typesafe', typesafeKey);
          if (binding) jevScreener = createJevScreener({ client: createJevClient({ apiKey: typesafeKey, licensed: { binding, datasets: Object.keys(TIINGO_PRODUCTS) as FeedDataset[] } }) });
          else log('TypeSafe account binding is not configured; licensed Jev screening is unavailable.');
        } else if (typesafeKey && feedPolicy.source === 'legacy') {
          jevScreener = createJevScreener({ client: createJevClient({ apiKey: typesafeKey }) });
        } else {
          log('TypeSafe key not configured; Jev fast-lane screening is skipped.');
        }
      } catch {
        log(feedPolicy.source === 'tiingo' ? 'Licensed Jev account binding is unavailable.' : 'TypeSafe key could not be read; Jev fast-lane screening is skipped.');
      }

      try {
        anthropicApiKey = readAnthropicKey(Entry, process.env);
      } catch {
        anthropicApiKey = null;
      }
    }

    const riskStore = openRiskStore(join(dataDir, 'risk.sqlite'));
    const marketStore = openMarketStore(join(dataDir, 'market.sqlite'));
    const journal = openJournal(join(dataDir, 'orders.sqlite'), undefined, { recoverOwnBook: environment === 'real' });
    const jevStore = openJevStore(join(dataDir, 'jev.sqlite'), feedPolicy.source === 'legacy' ? feedPolicy.generation : null);
    const plannerStore = openPlannerStore(join(dataDir, 'planner.sqlite'), undefined, feedPolicy.source === 'legacy' ? feedPolicy.generation : null);
    const loopStore = openLoopStore(join(dataDir, 'loop.sqlite'));
    const realStore = realConfig ? openRealStore(join(dataDir, 'real.sqlite')) : null;
    let feedStore: ReturnType<typeof openRegisteredTiingoStore> | null = null;
    let feedPlanStore: PlannerStore | null = null;
    let feedScreens: ReturnType<typeof openRegisteredFeedScreenStore> | null = null;
    let feedPlanning: Parameters<typeof createTradingService>[0]['feedPlanning'];
    let feedScheduler: ReturnType<typeof createFeedScheduler> | undefined;
    if (!fixturesPath && feedPolicy.source === 'tiingo' && !policyUnreadable) {
      try {
        const registry = openFeedCopyRegistry(dataDir);
        const disabled = registry.isDisabled();
        let key: string | null = null;
        if (!disabled && hasTiingoStorageBinding(dataDir)) {
          try { key = readTiingoKey(Entry); } catch { log('Tiingo key is unavailable; licensed feed polling is skipped.'); }
        }
        if (!disabled) {
          requireFeedStorageEntitlement(dataDir, key);
          if (!key) throw new Error('Tiingo key is not configured');
          feedStore = openRegisteredTiingoStore(registry);
          feedScheduler = createFeedScheduler({ feed: createTiingo({ key }), store: feedStore, stocks: WATCHLIST });
          if (jevScreener) feedScreens = openRegisteredFeedScreenStore(registry);
          feedPlanStore = openPlannerStore(registry.registerSqlite('planner.sqlite'), openFeedPlanReceipts(registry));
          if (anthropicApiKey) {
            const binding = readDeploymentBinding(dataDir, 'anthropic-api', anthropicApiKey);
            if (binding) {
              feedPlanning = { store: feedStore, plans: feedPlanStore, binding };
            }
          }
        } else log('Licensed feed polling is disabled after purge.');
      } catch {
        // A feed initialization failure must not stop the broker protection lane.
        try { feedScreens?.close(); } catch { log('Licensed screen store could not be closed.'); }
        try { feedPlanStore?.close(); } catch { log('Licensed plan store could not be closed.'); }
        try { feedStore?.close(); } catch { log('Licensed feed store could not be closed.'); }
        feedScreens = null;
        feedPlanStore = null;
        feedPlanning = undefined;
        feedScheduler = undefined;
        feedStore = null;
        log('Licensed feed polling is unavailable.');
      }
    }
    plannerStoreRef = plannerStore;
    const closeStores = () => {
      realStore?.close();
      feedScreens?.close();
      feedPlanStore?.close();
      feedStore?.close();
      loopStore.close();
      plannerStore.close();
      jevStore.close();
      journal.close();
      marketStore.close();
      riskStore.close();
    };

    let service: ReturnType<typeof createTradingService>;
    try {
      service = createTradingService({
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
        readLlmKey: fixturesPath ? undefined : credentialKeyReader(Entry),
        haltFile: join(dataDir, 'HALT'),
        maxOrderCents,
        schedule,
        provenance: readProvenance(riskConfigPath, plannerConfigPath),
        feedPolicy,
        feedScheduler,
        feedPlanning,
        feedHistory: feedStore && feedPlanStore ? { store: feedStore, plans: feedPlanStore } : undefined,
        feedScreens: feedScreens ?? undefined,
        clock: customClock,
        runPlanner: customRunPlanner,
        // A recorded run is armed only by the same --arm-real-orders a live run needs, so the write hold
        // can be shown on recorded answers exactly as a live start would keep it.
        real: realConfig && realStore ? { limits: realConfig.real, store: realStore, ordersArmed: armRealOrders } : null,
        // A recorded run reads no key, so it reads no registry and no strategy trades in it.
        approvedStrategies: fixturesPath ? undefined : () => readLiveStrategies(
          { registry: registryPath ?? join('registry', 'approved.json'), ladder: ladderPath ?? join('registry', 'ladder.json') },
          () => credentialKeys(Entry).publicKeyPem(), environment),
      });
    } catch (error) {
      closeStores();
      throw error;
    }

    let closing: Promise<void> | null = null;
    return {
      service,
      broker,
      marketStore,
      lock,
      environment,
      haltFile: join(dataDir, 'HALT'),
      // The engine's clock in milliseconds: the recording's on recorded answers, else the computer's.
      now: (): number => (customClock ?? systemClock).now(),
      // Stops the loop, waits for every tick, reconcile and planner call already running, then closes
      // the stores and lets the lock go, in that order, so no write lands after its store closed.
      close(): Promise<void> {
        closing ??= (async () => {
          try {
            await service.stop();
            await service.flush();
            closeStores();
          } finally {
            machineLock?.release();
            lock.release();
          }
        })();
        return closing;
      },
    };
  }
}

export type Runtime = Awaited<ReturnType<typeof createRuntime>>;

// Recorded eToro, news and Jev answers for a run that sends nothing, read from a --fixtures file.
export function recordedParts(fx: Record<string, any>, plannerStore: () => PlannerStore, environment: Environment) {
  const fixedNowMs = typeof fx.now === 'string' ? Date.parse(fx.now) : Date.now();
  const clock: Clock = { now: () => fixedNowMs, sleep: async () => {} };
  // Recorded eToro lookup answers, keyed by order number, go through the same parsers as live ones.
  // firstOrderId lets the order a fixture opens carry the number its recorded lookup answers for.
  let nextOrderId = Number.isInteger(fx.firstOrderId) ? fx.firstOrderId : 90001;
  const closeOrderIds: number[] = Array.isArray(fx.closeOrderIds) ? [...fx.closeOrderIds] : [];
  // Fixture files hold eToro's numeric instrument ids, as eToro answers them; the stand-in names
  // each instrument by its etoro: key, as the eToro adapter does.
  const keyOf = (item: Record<string, any>) => item.instrument ?? (typeof item.instrumentId === 'number' ? etoroKey(item.instrumentId) : null);
  const broker: BrokerAdapter = {
    ...etoroVenue(environment),
    // A recorded costs answer, keyed by symbol, read through the same parser as a live one.
    ...(environment === 'real' ? {
      async quoteCosts(order: { symbol: string; instrument: string }) {
        const instrumentId = etoroInstrumentId(order.instrument as never);
        if (instrumentId === null) throw new Error('No instrument');
        return parseCostQuote(fx.costs?.[order.symbol], instrumentId);
      },
    } : {}),
    async portfolio() {
      // portfolioDelayMs answers as slowly as a real eToro call can, so a tick can still be running
      // when something else happens, such as a restart.
      if (Number.isInteger(fx.portfolioDelayMs)) await new Promise(resolve => setTimeout(resolve, fx.portfolioDelayMs));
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
    // A recorded closed-trade history answer, read through the same parser as a live one.
    async closedPositions() { return parseTradeHistory(fx.tradeHistory ?? []).trades; },
    async cancel(_orderId, _reqId, guard) { guard?.(); return { accepted: true as const }; },
    async editStops() { return { accepted: true as const }; },
    async search(symbol: string) { return fx.search?.[symbol] ?? []; },
    async instruments(ids: readonly number[]) { return ids.map(id => fx.instruments?.[String(id)] ?? { instrumentId: id, symbol: null }); },
    async rates(ids: readonly number[]) { return ids.map(id => fx.rates?.[String(id)]).filter(Boolean); },
    async candles(id: number, interval: string) { return { bars: fx.candles?.[String(id)]?.[interval] ?? [], rejected: 0 }; },
  } as BrokerAdapter;
  const finnhub = {
    async companyNews(symbol: string) { return fx.news?.[symbol] ?? []; },
  } as Finnhub;
  const edgar = {
    async recentFilings(stock: { symbol: string }) { return fx.filings?.[stock.symbol] ?? []; },
  } as Edgar;
  // The real screener runs over a caller that answers with the fixture's screening results, so each
  // call is reserved and settled on the AI spend ledger as a live Jev call is.
  const jevScreener = createJevScreener({ client: {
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
  // Recorded answers with no plan fail the planning run here: falling back to the live planner would
  // call a model provider from a run that must reach nothing outside this computer.
  const runPlanner = async (opts: { market: 'uk' | 'us'; trigger: 'scheduled' | 'jev-escalation' | 'manual' }) => {
    if (!fx.plan) throw new Error('The recorded answers hold no plan');
    const p = { ...fx.plan, market: opts.market, trigger: opts.trigger };
    plannerStore().savePlan(p);
    return p;
  };
  return { broker, finnhub, edgar, jevScreener, clock, runPlanner };
}
