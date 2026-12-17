// Runs the shared trading loop on top of IBKR's broker adapter and recorded lot journal. Auto-reconciles
// Gateway executions on loop reads so the loop sees confirmed lots and protective fills without skipping
// execution validation. The paper engine keeps its stores in data-ibkr under the ibkr-recorded owner; the
// live engine (live-loop.ts) runs the same loop with its own session, stores and Real limits.

import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { claimStores, storeOwner, type IbkrOwner } from '../../../environment.ts';
import type { JevScreener } from '../../../jev/client.ts';
import { openJevStore } from '../../../jev/store.ts';
import { acquireEngineLock } from '../../../loop/engine-lock.ts';
import { createTradingService } from '../../../loop/service.ts';
import type { TradingServiceOptions } from '../../../loop/service.ts';
import { openLoopStore } from '../../../loop/store.ts';
import { openMarketStore } from '../../../market/store.ts';
import type { Edgar } from '../../../news/edgar.ts';
import type { Finnhub } from '../../../news/finnhub.ts';
import { openJournal } from '../../../orders/journal.ts';
import type { LlmConfig, Route } from '../../../llm/config.ts';
import type { runSessionPlan } from '../../../planner/agents.ts';
import { DEFAULT_PLANNER_CONFIG_PATH, loadPlannerConfig } from '../../../planner/config.ts';
import type { PlannerConfig } from '../../../planner/config.ts';
import { openPlannerStore } from '../../../planner/store.ts';
import { DEFAULT_CONFIG_PATH, loadRiskConfig } from '../../../risk/config.ts';
import type { RiskConfig } from '../../../risk/config.ts';
import { openRiskStore } from '../../../risk/store.ts';
import type { DecisionSchedule } from '../../../schedule/config.ts';
import type { WatchedStock } from '../../../watchlist.ts';
import type { Clock } from '../../budget.ts';
import { systemClock } from '../../budget.ts';
import type { IbGateway } from './gateway.ts';
import { reconcileGateway } from './own-orders.ts';
import type { LotLedger } from './own-orders.ts';
import { paceGateway } from './pacing.ts';
import { createPaperIbkrBroker } from './paper-broker.ts';
import { NotSentError } from '../../errors.ts';
import type { PaperBroker } from './paper-broker.ts';
import { fenceWrites } from './paper-engine.ts';
import { holdSessionTo, settleByLookup, superviseReads } from './paper-session.ts';
import { createOrderFlowMonitor, watchOrderFlow, creditFills, recordedFills } from './order-flow.ts';
import type { SessionSupervisor } from './session-supervisor.ts';
import type { OrderFlowMonitor } from './order-flow.ts';
import type { PaperSession } from './paper-session.ts';
import { asLotLedger, openRecordedJournal } from './recorded-stores.ts';
import type { UnprotectedLot } from './recorded-stores.ts';
import { ibkrKey } from './venue.ts';

export interface IbkrLoopBrokerOptions {
  gateway: IbGateway;
  session: PaperSession;
  ledger: LotLedger;
  clientId: number;
  baseCurrency: string;
  protection?: 'unverified' | 'verified';
  clock?: Clock;
  // Hears the lots recorded as having no working stop or target after every read and close that can change that record.
  onUnprotected?: (lots: UnprotectedLot[]) => void;
  venueAccount?: 'paper' | 'real';
  isa?: boolean;
  quoteMaxAgeMs?: number;
}

export type IbkrLoopBroker = PaperBroker & { reconcileNow(): Promise<void> };

// Wraps createPaperIbkrBroker with execution reconciliation on reads and writes so service.ts drives IBKR
// through BrokerAdapter without calling internal LotLedger reconciliation helpers itself.
export function createIbkrLoopBroker(options: IbkrLoopBrokerOptions): IbkrLoopBroker {
  const gateway = paceGateway(fenceWrites(options.gateway), options.clock);
  const { session, ledger, clientId, baseCurrency, protection, clock } = options;
  const inner = createPaperIbkrBroker({ gateway, session, ledger, clientId, baseCurrency, protection, clock, venueAccount: options.venueAccount, isa: options.isa, quoteMaxAgeMs: options.quoteMaxAgeMs });

  async function reconcileNow(): Promise<void> {
    await reconcileGateway(gateway, session, ledger);
  }

  // Runs after the call whether it answered or failed: a close that failed is the one most likely to have left a lot
  // unprotected. A listener that fails changes nothing the call answered.
  async function reported<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } finally {
      try { options.onUnprotected?.(inner.unprotected()); } catch {}
    }
  }
  // Ahead of a write nothing has been sent yet, so a failed read is a refusal, never an unknown order.
  const reconcileBeforeWrite = () => reconcileNow().catch((error: unknown) => {
    throw error instanceof NotSentError ? error : new NotSentError(error instanceof Error ? error.message : 'IBKR could not be read');
  });

  return Object.freeze({
    venue: inner.venue,
    capabilities: inner.capabilities,
    costs: inner.costs,
    key: inner.key,
    native: inner.native,
    reconcileNow,
    unprotected: inner.unprotected,
    portfolio: () => reported(async () => {
      await reconcileNow();
      return inner.portfolio();
    }),
    reading: () => reported(async () => {
      await reconcileNow();
      return inner.reading();
    }),
    eligibility: inner.eligibility,
    open: inner.open,
    async lookupOpen(expected: Parameters<PaperBroker['lookupOpen']>[0]) {
      await reconcileNow();
      return inner.lookupOpen(expected);
    },
    close: (...args: Parameters<PaperBroker['close']>) => reported(async () => {
      await reconcileBeforeWrite();
      return inner.close(...args);
    }),
    async lookupClose(orderId: number) {
      await reconcileNow();
      return inner.lookupClose(orderId);
    },
    async closedPositions(since: string) {
      await reconcileNow();
      return inner.closedPositions(since);
    },
    cancel: inner.cancel,
    async editStops(...args: Parameters<PaperBroker['editStops']>) {
      await reconcileBeforeWrite();
      return inner.editStops(...args);
    },
    search: inner.search,
    instruments: inner.instruments,
    rates: inner.rates,
    candles: inner.candles,
    quoteCosts: inner.quoteCosts,
  });
}

export interface IbkrPaperLoopOptions {
  dataDir: string;
  gateway: IbGateway;
  account: string;
  clientId: number;
  baseCurrency?: string;
  protection?: 'unverified' | 'verified';
  clock?: Clock;
  riskConfig?: RiskConfig;
  additionalHaltFiles?: readonly string[];
  plannerConfig?: PlannerConfig;
  jevScreener?: JevScreener | null;
  feedPolicy?: TradingServiceOptions['feedPolicy'];
  feedPlanning?: TradingServiceOptions['feedPlanning'];
  feedHistory?: TradingServiceOptions['feedHistory'];
  feedScheduler?: TradingServiceOptions['feedScheduler'];
  finnhub?: Finnhub | null;
  edgar?: Edgar | null;
  stocks?: readonly WatchedStock[];
  tickIntervalMs?: number;
  reconcileIntervalMs?: number;
  refreshMetadataIntervalMs?: number;
  schedule?: DecisionSchedule;
  maxOrderCents?: number | null;
  anthropicApiKey?: string | null;
  llmConfig?: LlmConfig;
  readLlmKey?: (route: Route) => string | null;
  runPlanner?: typeof runSessionPlan;
  runLivePlanner?: TradingServiceOptions['runLivePlanner'];
  readGbpUsdRate?: () => Promise<number | null>;
  buyGates?: readonly (() => string | null)[];
  orderFlow?: OrderFlowMonitor;
  supervisor?: SessionSupervisor;
}

const LOOP_STORES = ['orders.sqlite', 'risk.sqlite', 'lots.sqlite', 'market.sqlite', 'loop.sqlite', 'planner.sqlite', 'jev.sqlite'] as const;

// What sets the paper and live engines apart over one shared loop.
export interface IbkrLoopEngine {
  owner: IbkrOwner;
  session: PaperSession;
  // Stores this engine keeps beside the loop's own, stamped with the same owner.
  stores?: readonly string[];
  // The broker the trading service sees, built over the loop broker. It opens any store of its own with keep.
  serve?: (parts: { broker: IbkrLoopBroker; keep: <T extends { close(): void }>(item: T) => T; path: (name: string) => string }) => {
    broker: IbkrLoopBroker;
    real?: TradingServiceOptions['real'];
    signedStrategies?: TradingServiceOptions['signedStrategies'];
  };
  broker?: Pick<IbkrLoopBrokerOptions, 'venueAccount' | 'isa' | 'quoteMaxAgeMs'>;
}

export function createIbkrLoop(options: IbkrPaperLoopOptions, engine: IbkrLoopEngine) {
  const { dataDir, clientId } = options;
  const { owner, session } = engine;
  const baseCurrency = options.baseCurrency ?? 'USD';
  if (baseCurrency !== (engine.broker?.isa ? 'GBP' : 'USD')) throw new Error(engine.broker?.isa ? 'An IBKR ISA account holds pounds' : 'IBKR cash is read in US dollars only');
  const clock = options.clock ?? systemClock;
  const now = () => new Date(clock.now());
  for (const gate of options.buyGates ?? []) session.addBuyGate(gate);
  const orderFlow = options.orderFlow ?? createOrderFlowMonitor();
  session.addBuyGate(orderFlow.buyRefusal);
  const riskConfig = options.riskConfig ?? loadRiskConfig(DEFAULT_CONFIG_PATH);
  const plannerConfig = options.plannerConfig ?? loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH);
  mkdirSync(dataDir, { recursive: true });
  const paths = [...LOOP_STORES, ...(engine.stores ?? [])].map(name => join(dataDir, name));
  const lock = acquireEngineLock(dataDir);
  const opened: { close(): void }[] = [{ close: () => lock.release() }];

  try {
    for (const path of readdirSync(dataDir).filter(name => name.endsWith('.sqlite')).map(name => join(dataDir, name)).filter(item => !paths.includes(item))) {
      const found = storeOwner(path);
      if (found !== null && found !== owner) {
        throw new Error(`${path} belongs to a ${found === 'demo' ? 'Demo' : found} engine and this folder is not its own`);
      }
    }
    claimStores(paths, owner);
    options.gateway.onManagedAccounts(accounts => session.onManagedAccounts(accounts));
    options.gateway.onDisconnect(() => session.onDisconnect());

    const [ordersPath, riskPath, lotsPath, marketPath, loopPath, plannerPath, jevPath] = paths;
    const journal = openJournal(ordersPath, now, { owner, recoverOwnBook: true }); opened.push(journal);
    const riskStore = openRiskStore(riskPath, owner); opened.push(riskStore);
    const lots = openRecordedJournal(lotsPath, owner); opened.push(lots);
    orderFlow.persistTo(join(dataDir, `order-flow-${options.account}-${clientId}.json`), lots.flowHold(options.account, clientId), recordedFills(lots, options.account, clientId));
    const marketStore = openMarketStore(marketPath, owner); opened.push(marketStore);
    const loopStore = openLoopStore(loopPath, owner); opened.push(loopStore);
    const plannerStore = openPlannerStore(plannerPath, undefined, undefined, owner); opened.push(plannerStore);
    const jevStore = openJevStore(jevPath, undefined, owner); opened.push(jevStore);

    const ledger = creditFills(asLotLedger(lots), orderFlow, clientId);
    // Each lot newly recorded as unprotected is logged once as a loop error, which the activity view and status line
    // show; a lot whose record names a further missing leg, or is cleared and later made again, is logged again. A
    // restart logs the lots still recorded.
    const alerted = new Set<string>();
    const alertKey = (lot: UnprotectedLot) => `${lot.lotId} ${lot.missing.join(' ')}`;
    const alertUnprotected = (found: UnprotectedLot[]) => {
      const keys = new Set(found.map(alertKey));
      for (const key of [...alerted]) if (!keys.has(key)) alerted.delete(key);
      for (const lot of found) {
        if (alerted.has(alertKey(lot))) continue;
        const symbol = journal.savedSymbol(lot.positionId, ibkrKey(lot.contractId));
        loopStore.logEvent(now().toISOString(), 'error', typeof symbol === 'string' ? symbol : null,
          `IBKR position ${lot.positionId} has no working ${lot.missing.join(' or ')}`, `${lot.reason} (since ${lot.since})`);
        alerted.add(alertKey(lot));
      }
    };
    const broker = createIbkrLoopBroker({
      gateway: watchOrderFlow(options.supervisor ? superviseReads(options.gateway, options.supervisor) : options.gateway, orderFlow),
      session,
      ledger,
      clientId,
      baseCurrency,
      protection: options.protection,
      clock,
      onUnprotected: alertUnprotected,
      ...engine.broker,
    });
    const served = engine.serve?.({ broker, keep: item => { opened.push(item); return item; }, path: name => join(dataDir, name) })
      ?? { broker };

    const service = createTradingService({
      broker: served.broker,
      real: served.real,
      signedStrategies: served.signedStrategies,
      journal,
      riskStore,
      riskConfig,
      marketStore,
      jevStore,
      plannerStore,
      plannerConfig,
      loopStore,
      finnhub: options.finnhub ?? null,
      edgar: options.edgar ?? null,
      jevScreener: options.jevScreener ?? null,
      feedPolicy: options.feedPolicy,
      feedPlanning: options.feedPlanning,
      feedHistory: options.feedHistory,
      feedScheduler: options.feedScheduler,
      anthropicApiKey: options.anthropicApiKey,
      llmConfig: options.llmConfig,
      readLlmKey: options.readLlmKey,
      stocks: options.stocks,
      haltFile: join(dataDir, 'HALT'),
      additionalHaltFiles: options.additionalHaltFiles,
      clock,
      tickIntervalMs: options.tickIntervalMs,
      reconcileIntervalMs: options.reconcileIntervalMs,
      refreshMetadataIntervalMs: options.refreshMetadataIntervalMs,
      runPlanner: options.runPlanner,
      runLivePlanner: options.runLivePlanner,
      maxOrderCents: options.maxOrderCents,
      schedule: options.schedule,
      readGbpUsdRate: options.readGbpUsdRate,
    });

    // What must finish before buys resume after a reconnect: this connection's executions are trusted and every
    // unresolved intent is looked up, never resent.
    async function reconfirm(): Promise<void> {
      const token = session.begin();
      await served.broker.reconcileNow();
      session.assertCurrent(token);
      await settleByLookup(session, journal, served.broker, token);
    }
    const hold = options.supervisor ? holdSessionTo(session, options.supervisor, reconfirm) : null;

    const close = async () => {
      await hold?.detach();
      await service.stop();
      while (opened.length > 0) opened.pop()!.close();
    };

    return Object.freeze({
      owner,
      service,
      broker: served.broker,
      session,
      orderFlow,
      ledger,
      lots,
      journal,
      riskStore,
      marketStore,
      loopStore,
      plannerStore,
      jevStore,
      reconfirm,
      close,
    });
  } catch (error) {
    while (opened.length > 0) opened.pop()!.close();
    throw error;
  }
}
