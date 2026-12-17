// Builds the trading service the way npm start and the desktop app both run it: one engine lock per
// data folder, the configs, the eToro broker or a recorded stand-in, every store, and the service.
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { claimStores, type IsolatedOwner } from '../environment.ts';
import type { Environment } from '../environment.ts';
import { loadRealRiskConfig } from '../real/config.ts';
import { openRealStore } from '../real/store.ts';
import { parseCostQuote } from '../broker/adapters/etoro/broker.ts';
import { acquireEngineLock, acquireMachineLock } from './engine-lock.ts';
import type { EngineLock } from './engine-lock.ts';
import { loadKeyStore, type EntryConstructor } from '../keystore.ts';
import { createEtoroBroker, parseCloseLookup, parseOpenLookup, parseTradeHistory } from '../broker/adapters/etoro/broker.ts';
import { etoroInstrumentId, etoroKey, etoroVenue } from '../broker/adapters/etoro/venue.ts';
import { createTransport } from '../broker/adapters/etoro/transport.ts';
import { assertSaxoRunBinding } from '../broker/adapters/saxo/desktop-account.ts';
import { createSaxoDisclaimerReview, type SaxoDisclaimerReview } from '../broker/adapters/saxo/disclaimer-review.ts';
import { createSaxoBroker } from '../broker/adapters/saxo/broker.ts';
import { createSaxoSession, type SaxoSession } from '../broker/adapters/saxo/session.ts';
import { createFileNotifier, type SaxoSessionNotifier } from '../broker/adapters/saxo/session-alert.ts';
import type { SaxoSessionGuard } from '../broker/adapters/saxo/session-guard.ts';
import { createSaxoTransport } from '../broker/adapters/saxo/transport.ts';
import { SAXO_LIVE_DEFAULTS, saxoKey, saxoUic, saxoVenue, type SaxoAccountMode } from '../broker/adapters/saxo/venue.ts';
import type { BrokerAdapter } from '../broker/adapter.ts';
import { systemClock, type Clock } from '../broker/budget.ts';
import { readProvenance } from '../provenance.ts';
import { createJevClient, createJevScreener } from '../jev/client.ts';
import type { JevScreener } from '../jev/client.ts';
import { openJevStore } from '../jev/store.ts';
import { credentialKeys } from '../lab/registry.ts';
import { readLiveStrategies } from '../lab/live.ts';
import { createModelTradingService as createTradingService } from './model-service.ts';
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
import type { SessionPlan } from '../planner/schema.ts';
import { loadPlannerConfig } from '../planner/config.ts';
import { draftLiveCodexPlan } from '../planner/live-codex.ts';
import { openPlannerStore } from '../planner/store.ts';
import type { PlannerStore } from '../planner/store.ts';
import { loadRiskConfig } from '../risk/config.ts';
import { openRiskStore } from '../risk/store.ts';
import { checkRealKeys, createVault, readAnthropicKey, readFinnhubKey, readTypesafeKey } from '../secrets.ts';
import { loadLlmConfig } from '../llm/config.ts';
import { DEFAULT_REAL_SCHEDULE_CONFIG_PATH, DEFAULT_SAXO_LIVE_SCHEDULE_CONFIG_PATH, DEFAULT_SCHEDULE_CONFIG_PATH, loadScheduleConfig } from '../schedule/config.ts';
import { credentialKeyReader } from '../llm/keys.ts';

export { acquireEngineLock, acquireMachineLock, EngineLockedError } from './engine-lock.ts';
export type { EngineLock } from './engine-lock.ts';

export interface RuntimeOptions {
  dataDir: string;
  riskConfigPath: string;
  plannerConfigPath: string;
  llmConfigPath: string;
  // When buys are decided: config/schedule.json for Demo, config/schedule-real.json for eToro Real, and config/schedule-saxo-live.json for Saxo Live.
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
  additionalHaltFiles?: readonly string[];
  // Which broker the runtime drives ('etoro' default, or 'saxo' for the isolated Saxo UK Live engine).
  broker?: 'etoro' | 'saxo';
  saxo?: {
    accountMode?: SaxoAccountMode;
    recordedReview?: boolean;
    // A held desktop account session runs no model or licensed feed calls.
    desktopSession?: boolean;
    marketDataPermitted?: () => boolean;
    accountKey?: string;
    clientKey?: string;
    entry?: EntryConstructor;
    standInOrigin?: string;
    oauthOrigin?: string;
    sessionGuard?: SaxoSessionGuard;
    sessionNotifier?: SaxoSessionNotifier;
    present?: (url: string) => void;
    // Stand-in runs keep offline boundaries: only an explicit offline drafter or null is allowed there.
    runLivePlanner?: typeof draftLiveCodexPlan | null;
    clock?: Clock;
  };
}

export const REAL_LOCK_PORT = 47301;
export const SAXO_LIVE_LOCK_PORT = SAXO_LIVE_DEFAULTS.lockPort;

// The Real lock port a launch takes, from its --real-lock-port. Only a recorded Real run may move it:
// it reads no key and sends nothing, so moving its lock cannot put two engines on one account's money,
// and tests that start npm start then never meet another run's engine on the computer's port. A live
// Real start always takes REAL_LOCK_PORT (or SAXO_LIVE_LOCK_PORT for Saxo Live), a Demo start takes no
// Real lock, and naming a port on either is refused rather than ignored.
export function launchLockPort(given: string | undefined, environment: Environment, fixturesPath: string | undefined, defaultPort = REAL_LOCK_PORT): number {
  if (given === undefined) return defaultPort;
  if (environment !== 'real' || fixturesPath === undefined || fixturesPath.trim() === '') {
    throw new Error('--real-lock-port needs --env real and --fixtures with a recorded answers file');
  }
  const port = /^[0-9]{1,5}$/.test(given) ? Number(given) : NaN;
  if (!(port >= 1 && port <= 65535)) throw new Error('--real-lock-port must be a whole number from 1 to 65535');
  return port;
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
    environment = 'demo', broker: brokerKind = 'etoro', saxo, armRealOrders = false } = options;
  if (brokerKind !== 'etoro' && brokerKind !== 'saxo') throw new Error(`Unknown broker ${String(brokerKind)}`);
  if (saxo?.desktopSession && (brokerKind !== 'saxo' || !saxo.accountKey || !saxo.marketDataPermitted)) throw new Error('Configured Saxo desktop requires an account feed-permission check');
  if (saxo?.recordedReview && (brokerKind !== 'saxo' || !saxo.standInOrigin || !saxo.oauthOrigin || !saxo.entry || fixturesPath !== undefined)) {
    throw new Error('Recorded Saxo review requires loopback broker and OAuth stand-ins with an isolated key store.');
  }
  if (brokerKind === 'saxo' && environment !== 'real' && !saxo?.recordedReview && !saxo?.desktopSession) throw new Error('Saxo runtime requires --env real');
  assertSaxoRunBinding(dataDir, saxo?.desktopSession ? { mode: environment === 'real' ? 'live' : 'sim', accountKey: saxo.accountKey! } : undefined);
  const machineLockPort = options.machineLockPort ?? (brokerKind === 'saxo' ? SAXO_LIVE_LOCK_PORT : REAL_LOCK_PORT);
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
    // a Demo folder, a Demo engine into a Real one, or a live engine into a recorded or foreign broker run's.
    const isSaxo = brokerKind === 'saxo';
    const isSaxoLive = isSaxo && environment === 'real';
    const saxoEnvironment = isSaxoLive ? 'live' : 'sim';
    const owner = isSaxo
      ? (isSaxoLive ? (fixturesPath || saxo?.recordedReview ? SAXO_LIVE_DEFAULTS.recordedOwner : SAXO_LIVE_DEFAULTS.owner) : saxo?.recordedReview ? 'saxo-sim-recorded' : 'saxo-sim')
      : (environment === 'real' && fixturesPath ? 'real-recorded' : environment);
    const isolatedOwner: IsolatedOwner | undefined = isSaxo ? owner as IsolatedOwner : undefined;
    claimStores([...STORES, ...(environment === 'real' ? ['real.sqlite'] : [])].map(name => join(dataDir, name)), owner);
    const realConfig = environment === 'real' ? loadRealRiskConfig(riskConfigPath) : null;
    const riskConfig = realConfig ? realConfig.risk : loadRiskConfig(riskConfigPath);
    if (isSaxoLive && riskConfig.leverage !== 1) throw new Error('Saxo Live cash-only mode requires leverage 1');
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
    const schedule = loadScheduleConfig(scheduleConfigPath ?? (isSaxoLive ? DEFAULT_SAXO_LIVE_SCHEDULE_CONFIG_PATH : environment === 'real' ? DEFAULT_REAL_SCHEDULE_CONFIG_PATH : DEFAULT_SCHEDULE_CONFIG_PATH));

    const saxoAccountMode: SaxoAccountMode = saxo?.accountMode ?? (isSaxoLive ? SAXO_LIVE_DEFAULTS.accountMode : 'general');
    let broker: BrokerAdapter;
    let saxoSession: SaxoSession | null = null;
    let saxoDisclaimers: SaxoDisclaimerReview | null = null;
    let finnhub: Finnhub | null = null;
    let edgar: Edgar | null = null;
    let jevScreener: JevScreener | null = null;
    let anthropicApiKey: string | null = null;
    let customClock: Clock | undefined;
    let customRunPlanner: any;
    let customLivePlanner: typeof draftLiveCodexPlan | undefined;
    // The recorded planner and Saxo session reconciliation bind to the stores opened below.
    let plannerStoreRef: PlannerStore | null = null;
    // The key store module loads only for a run that reads keys, so a recorded run starts where it
    // cannot load (see loadKeyStore).
    let Entry: EntryConstructor | null = null;
    let journalRef: ReturnType<typeof openJournal> | null = null;
    let saxoBrokerRef: BrokerAdapter | null = null;

    if (fixturesPath) {
      const recorded = recordedParts(JSON.parse(readFileSync(fixturesPath, 'utf8')) as Record<string, any>, () => plannerStoreRef!, environment, brokerKind, saxoAccountMode);
      ({ broker, finnhub, edgar, jevScreener } = recorded);
      customClock = recorded.clock;
      customRunPlanner = recorded.runPlanner;
      customLivePlanner = recorded.runLivePlanner;
    } else if (isSaxo) {
      if (!saxo?.entry) Entry = await loadKeyStore();
      const accountKey = saxo?.accountKey ?? (saxo?.standInOrigin ? 'saxo-live-acct-1' : undefined);
      if (!accountKey) throw new Error('Saxo Live requires an accountKey');
      const rawTransport = createSaxoTransport({
        environment: saxoEnvironment,
        clock: saxo?.clock,
        liveOrdersArmed: armRealOrders,
        standInOrigin: saxo?.standInOrigin,
        operatorDisclaimerResponses: saxo?.recordedReview || saxo?.desktopSession,
        marketDataPermitted: saxo?.marketDataPermitted,
      });
      const notifier = saxo?.sessionNotifier ?? createFileNotifier({
        file: env => join(resolve(dataDir), `saxo-${env}-alert.json`),
      });
      saxoSession = createSaxoSession({
        environment: saxoEnvironment,
        clock: saxo?.clock,
        signInTimeoutMs: saxo?.recordedReview ? 10_000 : undefined,
        Entry: saxo?.entry ?? Entry!,
        accountKey,
        accountSubType: saxoAccountMode === 'isa' ? 'UKISA' : undefined,
        accountCurrency: saxoAccountMode === 'isa' ? 'GBP' : undefined,
        clientKey: saxo?.clientKey,
        requireConfirmedReads: saxo?.desktopSession,
        send: rawTransport,
        guard: saxo?.sessionGuard,
        notifier,
        oauthOrigin: saxo?.oauthOrigin,
        present: saxo?.present,
        reconcile: async stillCurrent => {
          if (!journalRef || !saxoBrokerRef) return false;
          let failed = false;
          await journalRef.reconcile({
            portfolio: () => saxoBrokerRef!.portfolio(),
            lookupOpen: expected => saxoBrokerRef!.lookupOpen(expected),
            ...(saxoBrokerRef.lookupOpenByRequestId ? { lookupOpenByRequestId: (reqId, expected) => saxoBrokerRef!.lookupOpenByRequestId!(reqId, expected) } : {}),
            lookupClose: orderId => saxoBrokerRef!.lookupClose(orderId),
            closedPositions: since => saxoBrokerRef!.closedPositions(since),
          }, stillCurrent, () => { failed = true; });
          return !failed;
        },
      });
      const send = saxoSession.guardSend(rawTransport);
      if (saxo?.recordedReview || saxo?.desktopSession) saxoDisclaimers = createSaxoDisclaimerReview(send, saxo.clock?.now);
      broker = createSaxoBroker({
        send,
        vault: saxoSession.vault,
        environment: saxoEnvironment,
        now: saxo?.clock?.now,
        observeDisclaimers: saxoDisclaimers?.receive,
        accountMode: saxoAccountMode,
        accountKey,
        clientKey: saxo?.clientKey,
        onDelayedQuote: () => saxoSession!.reportDelayedQuote(),
      });
      saxoBrokerRef = broker;
    } else {
      Entry = await loadKeyStore();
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

    const riskStore = openRiskStore(join(dataDir, 'risk.sqlite'), isolatedOwner);
    const marketStore = openMarketStore(join(dataDir, 'market.sqlite'), isolatedOwner);
    const journal = openJournal(join(dataDir, 'orders.sqlite'), undefined, { recoverOwnBook: environment === 'real' || isSaxo, owner: isolatedOwner });
    journalRef = journal;
    const jevStore = openJevStore(join(dataDir, 'jev.sqlite'), feedPolicy.source === 'legacy' ? feedPolicy.generation : null, isolatedOwner);
    const plannerStore = openPlannerStore(join(dataDir, 'planner.sqlite'), undefined, feedPolicy.source === 'legacy' ? feedPolicy.generation : null, isolatedOwner);
    const loopStore = openLoopStore(join(dataDir, 'loop.sqlite'), isolatedOwner);
    const realStore = realConfig ? openRealStore(join(dataDir, 'real.sqlite'), isolatedOwner) : null;
    let feedStore: ReturnType<typeof openRegisteredTiingoStore> | null = null;
    let feedPlanStore: PlannerStore | null = null;
    let feedScreens: ReturnType<typeof openRegisteredFeedScreenStore> | null = null;
    let feedPlanning: Parameters<typeof createTradingService>[0]['feedPlanning'];
    let feedScheduler: ReturnType<typeof createFeedScheduler> | undefined;
    if (Entry && !saxo?.desktopSession && feedPolicy.source === 'tiingo' && !policyUnreadable) {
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

    const standInSaxo = isSaxo && Boolean(saxo?.standInOrigin);
    const effectiveClock = customClock ?? (standInSaxo ? saxo?.clock : undefined);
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
        readLlmKey: Entry ? credentialKeyReader(Entry) : undefined,
        haltFile: join(dataDir, 'HALT'),
        additionalHaltFiles: options.additionalHaltFiles,
        maxOrderCents,
        schedule,
        provenance: readProvenance(riskConfigPath, plannerConfigPath),
        feedPolicy,
        feedScheduler,
        feedPlanning,
        feedHistory: feedStore && feedPlanStore ? { store: feedStore, plans: feedPlanStore } : undefined,
        feedScreens: feedScreens ?? undefined,
        clock: effectiveClock,
        runPlanner: customRunPlanner,
        runLivePlanner: environment === 'real'
          ? (fixturesPath ? customLivePlanner ?? null : standInSaxo || saxo?.desktopSession ? saxo?.runLivePlanner ?? null : draftLiveCodexPlan)
          : null,
        // A recorded run is armed only by the same --arm-real-orders a live run needs, so the write hold
        // can be shown on recorded answers exactly as a live start would keep it.
        real: realConfig && realStore ? {
          limits: realConfig.real,
          store: realStore,
          ordersArmed: armRealOrders,
          liveBuySource: 'approved-plan',
          ...(isSaxoLive ? { accountMode: saxoAccountMode } : {}),
        } : null,
        // A recorded run reads no key, so it reads no registry and no strategy trades in it.
        approvedStrategies: Entry && !saxo?.desktopSession ? () => readLiveStrategies(
          { registry: registryPath ?? join('registry', 'approved.json'), ladder: ladderPath ?? join('registry', 'ladder.json') },
          () => credentialKeys(Entry).publicKeyPem(), environment) : undefined,
      });
    } catch (error) {
      closeStores();
      throw error;
    }

    if (saxoSession) {
      const origStart = service.start;
      service = {
        ...service,
        start: async () => {
          saxoSession!.start();
          await origStart();
        },
      };
    }

    let closing: Promise<void> | null = null;
    return {
      service,
      broker,
      saxoSession,
      saxoDisclaimers,
      marketStore,
      lock,
      environment,
      haltFile: join(dataDir, 'HALT'),
      // The engine's clock in milliseconds: the recording's on recorded answers (or stand-in test clock), else the computer's.
      now: (): number => (effectiveClock ?? systemClock).now(),
      // Stops the loop, waits for every tick, reconcile and planner call already running, then closes
      // the stores and lets the lock go, in that order, so no write lands after its store closed.
      close(): Promise<void> {
        closing ??= (async () => {
          try {
            saxoSession?.stop();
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

// Recorded broker, news and Jev answers for a run that sends nothing, read from a --fixtures file.
export function recordedParts(
  fx: Record<string, any>,
  plannerStore: () => PlannerStore,
  environment: Environment,
  brokerKind: 'etoro' | 'saxo' = 'etoro',
  accountMode: SaxoAccountMode = 'isa',
) {
  const fixedNowMs = typeof fx.now === 'string' ? Date.parse(fx.now) : Date.now();
  const clock: Clock = { now: () => fixedNowMs, sleep: async () => {} };
  // eToro lookup answers go through eToro's live parsers; Saxo recorded fixtures validate Saxo-shaped replies.
  // firstOrderId lets the order a fixture opens carry the number its recorded lookup answers for.
  let nextOrderId = Number.isInteger(fx.firstOrderId) ? fx.firstOrderId : 90001;
  const closeOrderIds: number[] = Array.isArray(fx.closeOrderIds) ? [...fx.closeOrderIds] : [];
  // Fixture files hold numeric instrument ids; the stand-in names each instrument by its venue key.
  const isSaxo = brokerKind === 'saxo';
  const keyOf = (item: Record<string, any>) => item.instrument ?? (typeof item.instrumentId === 'number' ? (isSaxo ? saxoKey(item.instrumentId) : etoroKey(item.instrumentId)) : null);
  const parseRecordedFill = (raw: unknown) => {
    if (!raw || typeof raw !== 'object') return undefined;
    const f = raw as Record<string, unknown>;
    if (typeof f.price !== 'number' || !(f.price > 0) || typeof f.units !== 'number' || !(f.units > 0) ||
        typeof f.at !== 'string' || typeof f.conversionRate !== 'number' || !(f.conversionRate > 0) ||
        typeof f.feesUsd !== 'number' || !Number.isFinite(f.feesUsd) || f.feesUsd < 0) {
      throw new TypeError('Invalid recorded Saxo fill');
    }
    return { price: f.price, units: f.units, at: f.at, conversionRate: f.conversionRate, feesUsd: f.feesUsd };
  };
  const venueInfo = isSaxo ? saxoVenue(environment === 'real' ? 'live' : 'sim', accountMode) : etoroVenue(environment);
  const broker: BrokerAdapter = {
    ...venueInfo,
    // A recorded costs answer, keyed by symbol, read through the venue's parser.
    ...(environment === 'real' ? {
      async quoteCosts(order: { symbol: string; instrument: string }) {
        if (isSaxo) {
          const uic = saxoUic(order.instrument as never);
          if (uic === null) throw new Error('No instrument');
          const c = fx.costs?.[order.symbol];
          if (!c || !Array.isArray(c.charges)) throw new Error('No recorded Saxo costs');
          return {
            charges: c.charges,
            ...(typeof c.estimatedCashRequired === 'number' ? { estimatedCashRequired: c.estimatedCashRequired } : {}),
            ...(typeof c.estimatedCashRequiredCurrency === 'string' ? { estimatedCashRequiredCurrency: c.estimatedCashRequiredCurrency } : {}),
          };
        }
        const instrumentId = etoroInstrumentId(order.instrument as never);
        if (instrumentId === null) throw new Error('No instrument');
        return parseCostQuote(fx.costs?.[order.symbol], instrumentId);
      },
    } : {}),
    ...(isSaxo ? {
      async fxRate(pair: 'GBPUSD') {
        if (pair !== 'GBPUSD') return null;
        const rate = fx.gbpUsd ?? fx.fxRates?.GBPUSD ?? null;
        return typeof rate === 'number' && Number.isFinite(rate) && rate > 0 ? rate : null;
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
      if (isSaxo) {
        if (recorded) {
          const fill = parseRecordedFill(recorded.fill);
          if (recorded.state === 'filled' || recorded.state === 'partial-terminal') {
            if (!Number.isSafeInteger(recorded.positionId)) throw new TypeError('Invalid recorded Saxo positionId');
            return { state: recorded.state, orderId: Number(recorded.orderId ?? expected.orderId), positionId: recorded.positionId, ...(fill ? { fill } : {}) };
          }
          if (recorded.state === 'filled-closed') {
            return { state: 'filled-closed' as const, orderId: Number(recorded.orderId ?? expected.orderId), positionId: recorded.positionId, ...(fill ? { fill } : {}) };
          }
          if (recorded.state === 'rejected' || recorded.state === 'cancelled') return { state: recorded.state, executed: false as const };
          if (recorded.state === 'pending') return { state: 'pending' as const, waitingForMarket: Boolean(recorded.waitingForMarket) };
          if (recorded.state === 'partial' || recorded.state === 'unknown') return { state: recorded.state };
          throw new TypeError(`Unsupported recorded Saxo open state ${String(recorded.state)}`);
        }
        return { state: 'filled' as const, orderId: expected.orderId, positionId: nextOrderId + 1000 };
      }
      const instrumentId = etoroInstrumentId(expected.instrument);
      if (recorded && instrumentId !== null) return parseOpenLookup(recorded, { ...expected, instrumentId });
      return { state: 'filled' as const, orderId: expected.orderId, positionId: nextOrderId + 1000 };
    },
    async close(_positionId, _instrument, _reqId, guard) { guard?.(); return { orderId: closeOrderIds.shift() ?? nextOrderId++ }; },
    async lookupClose(orderId) {
      const recorded = fx.closeLookups?.[String(orderId)];
      if (isSaxo) {
        if (recorded) {
          const fill = parseRecordedFill(recorded.fill);
          if (recorded.state === 'filled') {
            if (!Number.isSafeInteger(recorded.positionId)) throw new TypeError('Invalid recorded Saxo close positionId');
            const remains = (fx.portfolio?.positions as { positionId: number }[] ?? []).some(position => position.positionId === recorded.positionId);
            return { state: 'filled' as const, positionId: recorded.positionId, remainingUnits: remains ? 1 as const : 0 as const, ...(fill ? { fill } : {}) };
          }
          if (recorded.state === 'terminal-partial') return { state: 'terminal-partial' as const, ...(fill ? { fill } : {}) };
          if (recorded.state === 'rejected' || recorded.state === 'cancelled') return { state: recorded.state, executed: false as const };
          if (recorded.state === 'pending' || recorded.state === 'partial' || recorded.state === 'unknown') return { state: recorded.state };
          throw new TypeError(`Unsupported recorded Saxo close state ${String(recorded.state)}`);
        }
        return { state: 'filled' as const, positionId: orderId, remainingUnits: 0 as const };
      }
      if (recorded) {
        const parsed = parseCloseLookup(recorded, orderId);
        if (parsed.state !== 'filled') return parsed;
        const remains = (fx.portfolio.positions as { positionId: number }[]).some(position => position.positionId === parsed.positionId);
        return { ...parsed, remainingUnits: remains ? 1 as const : 0 as const };
      }
      return { state: 'filled' as const, positionId: orderId, remainingUnits: 0 as const };
    },
    // On eToro, parses through parseTradeHistory; on Saxo, reads Saxo closed-position fixture entries directly.
    async closedPositions() {
      if (!isSaxo) return parseTradeHistory(fx.tradeHistory ?? []).trades;
      const rows = Array.isArray(fx.closedPositions ?? fx.tradeHistory) ? (fx.closedPositions ?? fx.tradeHistory) as Record<string, any>[] : [];
      return rows.map(row => {
        const inst = keyOf(row);
        if (!inst || !Number.isSafeInteger(row.positionId) || !(row.units > 0) || !(row.closeRate > 0) || typeof row.closedAt !== 'string' ||
            typeof row.netProfitUsd !== 'number' || !Number.isFinite(row.netProfitUsd) || typeof row.feesUsd !== 'number' || row.feesUsd < 0) {
          throw new TypeError('Invalid recorded Saxo closed position');
        }
        return {
          positionId: row.positionId,
          instrument: inst,
          units: row.units,
          closeRate: row.closeRate,
          closedAt: row.closedAt,
          stopLossRate: typeof row.stopLossRate === 'number' ? row.stopLossRate : null,
          takeProfitRate: typeof row.takeProfitRate === 'number' ? row.takeProfitRate : null,
          exit: row.exit === 'stop-loss' || row.exit === 'take-profit' ? row.exit : 'other' as const,
          netProfitUsd: row.netProfitUsd,
          feesUsd: row.feesUsd,
        };
      });
    },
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
  const runLivePlanner: typeof draftLiveCodexPlan = async ({ market, trigger }) => {
    if (fx.livePlan?.market !== market) throw new Error('The recorded answers hold no plan');
    return { ...fx.livePlan, trigger };
  };
  return { broker, finnhub, edgar, jevScreener, clock, runPlanner, runLivePlanner };
}
