import { setImmediate } from 'node:timers/promises';
import { engineOrderSupport } from '../broker/adapter.ts';
import type { BrokerAdapter, Eligibility, InstrumentKey, Portfolio } from '../broker/adapter.ts';
import { systemClock } from '../broker/budget.ts';
import type { Clock } from '../broker/budget.ts';
import { NotSentError } from '../broker/errors.ts';
import { isLicensedJevScreener } from '../jev/feed-proof.ts';
import type { JevScreener } from '../jev/client.ts';
import { DEFAULT_CHART_MAX_AGE_MS, placeEarlyExitThroughRiskEngine } from '../jev/store.ts';
import type { JevStore } from '../jev/store.ts';
import { evaluateNewsPolicy } from '../jev/policy.ts';
import { createPoller } from '../market/poller.ts';
import { ageBucket, ageMinutes } from '../market/buckets.ts';
import { inRegularHours, noteOrderState, sessionState } from '../market/sessions.ts';
import { feedPlanningState, scheduledFeedState } from '../market/feed-plan-schedule.ts';
import { isRestoredFeedPlan } from '../market/feed-plan-receipts.ts';
import { buildSnapshot } from '../market/snapshot.ts';
import type { Snapshot } from '../market/snapshot.ts';
import { isCodeOnlyMarketStore, observe, QUOTE_CLOCK_SLACK_MS } from '../market/store.ts';
import type { MarketStore } from '../market/store.ts';
import { buyApprovalDecision } from '../market/feed-policy.ts';
import type { FeedPolicy } from '../market/feed-policy.ts';
import type { createFeedScheduler } from '../market/feed-scheduler.ts';
import { buildFeedSnapshot, eligiblePublicFilings } from '../market/feed-snapshot.ts';
import type { openTiingoStore } from '../market/tiingo-store.ts';
import { TIINGO_PRODUCTS } from '../market/clearance.ts';
import type { FeedDataset } from '../market/clearance.ts';
import type { BoundDeployment } from '../market/deployment-binding.ts';
import { feedChartInput, feedNewsInput, feedPositionNewsInput, feedFilingInput } from '../market/feed-screen-input.ts';
import { feedBuyEvidence } from '../market/feed-buy-evidence.ts';
import type { openFeedScreenStore } from '../market/feed-screen-store.ts';
import type { Edgar } from '../news/edgar.ts';
import type { Finnhub } from '../news/finnhub.ts';
import { intentInstrument, RECONCILE_INTERVAL_MS, startReconciler } from '../orders/journal.ts';
import type { FillRow, Intent, Journal, Lookups } from '../orders/journal.ts';
import { isFeedPlan } from '../planner/feed-plan-proof.ts';
import type { runSessionPlan } from '../planner/agents.ts';
import { hasClaudePlannerRoute } from '../planner/route-checks.ts';
import type { SaxoAccountMode } from '../broker/adapters/saxo/venue.ts';
import type { LlmConfig, Route } from '../llm/config.ts';
import type { PlannerConfig } from '../planner/config.ts';
import type { PlannedStock, PlanTrigger, SessionPlan } from '../planner/schema.ts';
import { admitEscalation, nextScheduledPlan, planEntry, planningTime, scheduledPlansDue } from '../planner/scheduler.ts';
import type { PlannerStore } from '../planner/store.ts';
import type { RiskConfig } from '../risk/config.ts';
import { createRiskEngine, freshHeldMark, withTax } from '../risk/engine.ts';
import type { AccountInputs, HeldPosition, LiveBuySource, SendCheck, SignedBuy, StockInputs } from '../risk/engine.ts';
import { createSpendCap } from '../risk/spend.ts';
import { londonDate } from '../risk/store.ts';
import type { RiskStore } from '../risk/store.ts';
import { NO_PROVENANCE } from '../provenance.ts';
import type { Provenance } from '../provenance.ts';
import { hasNewsFeed, marketOfSymbol, WATCHLIST } from '../watchlist.ts';
import type { WatchedStock } from '../watchlist.ts';
import { nameOrders } from './order-symbols.ts';
import type { LoopStore } from './store.ts';
import { closedBarRead, decisionBarEnd, decisionGate, scheduleCron } from './decisions.ts';
import { checkSchedule, DECISION_WINDOW_MS, decisionAhead } from '../schedule/config.ts';
import type { DecisionSchedule, ScheduleReview } from '../schedule/config.ts';
import { evaluateBuyCandidate, evaluateChartCondition, sizeProposalCents } from './strategy.ts';
import { entryHold, entrySignalNow, readLiveStrategies, signedEntryText, strategyExitDue, strategySignal } from '../lab/live.ts';
import type { LiveStrategies } from '../lab/live.ts';
import { attributedStrategy, canonical, loadRegistry } from '../lab/registry.ts';
import type { ApprovedEntry } from '../lab/registry.ts';
import { beforeLiveSession, livePlanGate, type LivePlanReview, type PlanMarket } from '../real/session-plan.ts';
import type { draftLiveCodexPlan } from '../planner/live-codex.ts';
import { approvedPlanBuy } from './approved-plan-buy.ts';
import type { RealLimits } from '../real/config.ts';
import { approvalSource, askedForDecision, boundApproval, createRealGuard } from '../real/guard.ts';
import type { GuardVenue } from '../real/guard.ts';
import type { Approval, CostRecord, RealStore } from '../real/store.ts';

// The most daily bars eToro serves per read, so the most history a strategy's warm-up can use.
const REGISTRY_DAILY_BARS = 1000;

export interface TradingServiceOptions {
  broker: BrokerAdapter;
  journal: Journal;
  riskStore: RiskStore;
  riskConfig: RiskConfig;
  marketStore: MarketStore;
  feedPolicy?: FeedPolicy;
  feedScheduler?: ReturnType<typeof createFeedScheduler>;
  feedPlanning?: { store: ReturnType<typeof openTiingoStore>; plans: PlannerStore; binding: BoundDeployment };
  feedHistory?: { store: ReturnType<typeof openTiingoStore>; plans: PlannerStore };
  feedScreens?: ReturnType<typeof openFeedScreenStore>;
  jevStore: JevStore;
  plannerStore: PlannerStore;
  plannerConfig: PlannerConfig;
  loopStore: LoopStore;
  finnhub: Finnhub | null;
  edgar: Edgar | null;
  jevScreener: JevScreener | null;
  anthropicApiKey?: string | null;
  // providers planner mode: config/llm.json and the key store reader for its keys.
  llmConfig?: LlmConfig;
  readLlmKey?: (route: Route) => string | null;
  stocks?: readonly WatchedStock[];
  haltFile: string;
  additionalHaltFiles?: readonly string[];
  clock?: Clock;
  tickIntervalMs?: number;
  reconcileIntervalMs?: number;
  refreshMetadataIntervalMs?: number;
  readGbpUsdRate?: () => Promise<number | null>;
  runPlanner?: typeof runSessionPlan;
  runLivePlanner?: typeof draftLiveCodexPlan | null;
  maxOrderCents?: number | null;
  // Stamped on every order's attribution; unknown when not given.
  provenance?: Provenance;
  // When buys are decided, from config/schedule.json; every check when not given.
  schedule?: DecisionSchedule;
  // A Real engine's own limits and record. Without them the engine trades as Demo does, on the whole account.
  // ordersArmed is whether this engine may write orders at all; unarmed, every buy and close is held.
  // etoroModelPermission is eToro's written permission to send its values to a model. Nothing records
  // one, so the eToro runtime never sets it and does not use a signed strategy with model screening.
  real?: {
    limits: RealLimits;
    store: RealStore;
    ordersArmed: boolean;
    etoroModelPermission?: boolean;
    liveBuySource?: LiveBuySource['kind'];
    venue?: GuardVenue;
    accountMode?: SaxoAccountMode;
  } | null;
  // The approved strategies that may trade this engine's account, read from the signed registry and the
  // ladder at each check and again at the order write, so a demotion below the account's trading stage
  // stops one at once. Without it, as in a recorded run or under the licensed feed's buy path, no
  // strategy trades and the plan's own chart condition decides, as before.
  approvedStrategies?: () => LiveStrategies;
  // Real IBKR and Saxo resolve entries from signed files, never from a caller's list of strategies.
  signedStrategies?: { registry: string; ladder: string; publicKeyPem: () => string };
}

// A strategy whose rule holds now, with the comparisons that rule made at the last finished session.
interface Signal {
  entry: ApprovedEntry;
  observations: string[];
  atr?: number;
}

// A signed rule replaces only the entry. Both kinds of screen also answer the plan's invalidation.
export function chartQuestion(planned: PlannedStock, signal?: Signal | null): string {
  return signal
    ? JSON.stringify([attributedStrategy(signal.entry), signedEntryText(signal.entry), signal.observations, planned.invalidation])
    : JSON.stringify(['plan', planned.entryCondition, planned.invalidation]);
}

export interface RealDashboard {
  ordersArmed: boolean;
  // The broker whose costs and rejections the Real panel names.
  venueName: string;
  approvalsLeft: number;
  approvals: (Approval & { token: string | null })[];
  recentApprovals: Approval[];
  costQuotes: CostRecord[];
  rejectionStreak: number;
  limits: RealLimits;
  venue?: string;
  accountMode?: SaxoAccountMode | null;
}

export interface DashboardPosition {
  positionId: number;
  instrument: InstrumentKey | null;
  symbol: string;
  units: number | null;
  openRate: number | null;
  currentPrice: number | null;
  stopLossRate: number | null;
  takeProfitRate: number | null;
  valueCents: number;
}

export interface DashboardState {
  status: {
    startedAt: string | null;
    lastTickAt: string | null;
    lastReconcileAt: string | null;
    running: boolean;
    jevConfigured: boolean;
    plannerMode: PlannerConfig['mode'];
    liveBuySource?: LiveBuySource['kind'];
    plannerFallbackToJev: boolean;
    lastError: string | null;
  };
  account: {
    at: string | null;
    equityCents: number | null;
    cashCents: number | null;
    dayStartCents: number | null;
    peakCents: number | null;
    pnlCents: number | null;
    drawdownHalted: boolean;
    dayPaused: boolean;
    positions: DashboardPosition[];
  };
  killSwitch: {
    on: boolean;
    reasons: string[];
  };
  flatten: { on: boolean; readable: boolean; by: string | null; at: string | null };
  aiPausedFor: string | null;
  markets: { uk: boolean; us: boolean };
  plans: {
    liveReview?: Record<PlanMarket, LivePlanReview | null>;
    next: (ReturnType<typeof nextScheduledPlan> & { status?: 'waiting' | 'writing' }) | null;
    today: string;
    // Each scheduled plan's start, as the running planner config reads it, such as 09:00 New York.
    times: { uk: string; us: string };
    uk: SessionPlan | null;
    us: SessionPlan | null;
  };
  jev: {
    newsScreens: ReturnType<JevStore['recentNewsScreens']>;
    chartScreens: ReturnType<JevStore['recentChartScreens']>;
    escalationsToday: number;
    maxEscalationsPerDay: number;
  };
  orders: ReturnType<typeof nameOrders> & {
    riskEvents: ReturnType<RiskStore['events']>;
  };
  spend: {
    dayMicros: number;
    capUsd: number;
  };
  limits: RiskConfig;
  schedule: { config: DecisionSchedule } & Pick<ScheduleReview, 'reading' | 'nextRuns' | 'warnings'>;
  older: Record<'orders' | 'fills' | 'risk' | 'events' | 'news' | 'charts', boolean>;
  revisions: Record<keyof DashboardState['older'], number>;
  namedInstruments: InstrumentKey[];
  loopEvents: ReturnType<LoopStore['events']>;
  lastLoopError: ReturnType<LoopStore['lastError']>;
  // Present on a Real engine only.
  real: RealDashboard | null;
}

const DEFAULT_TICK_MS = 30_000;
const DEFAULT_META_REFRESH_MS = 5 * 60_000;
// The decision a buy approval names when the engine decides at every check rather than on a schedule.
export const EVERY_CHECK_DECISION = 'every-check';
// eToro reports fractional units as floating point, so held units are compared within this.
const UNITS_TOLERANCE = 1e-6;
// Units the journal holds past floating-point roundoff are units held, however few, and are never
// dropped as rounding when matching eToro's positions.
const UNITS_ROUNDOFF = 1e-9;

export function storedHistory(
  { journal, riskStore, loopStore, plannerStore, jevStore, feedPolicy }: Pick<TradingServiceOptions, 'journal' | 'riskStore' | 'loopStore' | 'plannerStore' | 'jevStore' | 'feedPolicy'>,
  positions: () => DashboardPosition[], instruments: () => Map<InstrumentKey, string>,
) {
  const licensed = feedPolicy?.source === 'tiingo';
  const named = (orders: Intent[], fills: FillRow[], unresolved: Intent[] = [], lookup = instruments()) =>
    nameOrders(orders, unresolved, fills, positions(), lookup, journal);
  const indexes = { orders: journal.index, fills: journal.index, risk: riskStore.index, events: loopStore.index,
    news: jevStore.index, charts: jevStore.index, plans: plannerStore.index };
  return {
    indexes, positions, instruments, named,
    // The lists the palette can match words in; News and Chart checks have no indexed words, and
    // the licensed feed's screens hide saved plans.
    searchable: ['orders', 'fills', 'risk', 'events', ...(licensed ? [] : ['plans' as const])] as const,
    // The other lists whose Show older rows follow a change log; the licensed feed hides them.
    logged: licensed ? [] : ['news', 'charts'] as const,
    revision: (list: keyof DashboardState['older']) => licensed && (list === 'news' || list === 'charts') ? 0 : indexes[list].revision(list),
    changes: (list: keyof DashboardState['older'], since: number) =>
      licensed && (list === 'news' || list === 'charts') ? [] : indexes[list].changes(list, since),
    orders: (limit: number, from?: Parameters<Journal['recent']>[1], match?: string, lookup = instruments()) =>
      named(journal.recent(limit, from, match), [], [], new Map(lookup)).recentIntents,
    fills: (limit: number, from?: Parameters<Journal['fills']>[1], match?: string, lookup = instruments()) =>
      named([], journal.fills(limit, from, match), [], new Map(lookup)).fills,
    order: journal.get, fill: journal.fill,
    events: loopStore.events,
    risk: riskStore.events,
    plans: (...args: Parameters<PlannerStore['planEntries']>) => licensed ? [] : plannerStore.planEntries(...args),
    news: (limit: number, from?: number) => licensed ? [] : jevStore.recentNewsScreens(limit, from),
    charts: (limit: number, from?: number) => licensed ? [] : jevStore.recentChartScreens(limit, from),
  };
}

export type History = ReturnType<typeof storedHistory>;

// Activity text shows a trial by its first twelve characters, as the order tables do: the full digest is
// one unbroken word that overruns its column. Saved attributions and approvals keep it whole.
const shortTrial = (text: string) => text.replace(/#([0-9a-f]{12})[0-9a-f]+/g, '#$1');

export function createTradingService(options: TradingServiceOptions) {
  const {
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
    anthropicApiKey = null,
    llmConfig,
    readLlmKey,
    stocks = WATCHLIST,
    haltFile,
    clock = systemClock,
    tickIntervalMs = DEFAULT_TICK_MS,
    reconcileIntervalMs = RECONCILE_INTERVAL_MS,
    refreshMetadataIntervalMs = DEFAULT_META_REFRESH_MS,
    runPlanner,
    runLivePlanner = null,
    maxOrderCents = null,
    provenance = NO_PROVENANCE,
    real = null,
    schedule = { mode: 'every-check' } as DecisionSchedule,
  } = options;
  const cron = scheduleCron(schedule);
  const aheadFor = schedule.mode === 'cron' && cron
    ? (market: 'uk' | 'us', sessionDay: string, when: Date) => decisionAhead(schedule, cron, market === 'uk' ? 'UK' : 'US', sessionDay, when)
    : undefined;

  // The engine sizes limit orders that fill now or never and attaches stops to each buy; a venue
  // that cannot take them is refused before anything is read or sent.
  const unsupported = engineOrderSupport(broker.capabilities);
  if (unsupported !== null) throw new Error(`The ${broker.venue} adapter cannot serve the risk engine: ${unsupported}`);
  // Without a licensed feed, IBKR data stays strictly code-only and never reaches any model request.
  const ibkrCodeOnly = broker.venue === 'ibkr' && options.feedPolicy?.source !== 'tiingo';
  const etoroReal = !!real && broker.venue === 'etoro';

  const saxoCodeOnly = broker.venue === 'saxo' || isCodeOnlyMarketStore(marketStore);
  const isSaxoLive = broker.venue === 'saxo' && real !== null;
  const saxoAccountMode: SaxoAccountMode = real?.accountMode ?? 'isa';
  const sourceKind = real?.liveBuySource ?? (real && (broker.venue === 'ibkr' || broker.venue === 'saxo') ? 'signed-strategy' : undefined);
  const signedOnly = sourceKind === 'signed-strategy';
  const planOnly = sourceKind === 'approved-plan';
  const codeOnly = signedOnly || planOnly;
  const licensedPlanning = !real && options.feedPolicy?.source === 'tiingo';
  const signedFiles = options.signedStrategies && Object.freeze({ ...options.signedStrategies });
  const readStrategies = signedOnly
    ? () => signedFiles ? readLiveStrategies(signedFiles, signedFiles.publicKeyPem, 'real', nowDate()) : { strategies: [], problem: null }
    : planOnly ? undefined : options.approvedStrategies;
  const nowDate = () => new Date(clock.now());
  const nowIso = () => nowDate().toISOString();
  const livePlans = planOnly && real ? livePlanGate(plannerStore, real.store, nowDate) : null;

  // A Real engine trades only on a venue that names Real money, and counts each market's buy tax.
  if (real && broker.capabilities.account !== 'real') throw new Error('Real limits need a broker on the Real account');
  if (!real && broker.capabilities.account === 'real') throw new Error('A broker on the Real account needs Real limits');
  if (isSaxoLive) {
    if (riskConfig.leverage !== 1) throw new Error('Saxo Live cash-only mode requires leverage 1');
    if (broker.capabilities.supportsShort || broker.capabilities.supportsLeverage) {
      throw new Error('Saxo Live cash-only mode refuses short selling and leverage');
    }
  }
  const taxOf = (market: string) => {
    const costs = Object.hasOwn(broker.costs.markets, market) ? broker.costs.markets[market] : null;
    if (!costs) throw new Error(`The ${broker.venue} cost model names no ${market} market`);
    return costs.statutoryBuyTaxBps;
  };
  const buyTaxBps = real ? { uk: taxOf('uk'), us: taxOf('us') } : { uk: 0, us: 0 };
  let latestPortfolioSnapshot: Portfolio | null = null;
  let latestGbpUsdRate: number | null = null;

  const riskEngine = createRiskEngine({
    store: licensedPlanning ? { ...riskStore, logEvent: (at, event) => riskStore.logEvent(at,
      event.kind === 'block' && (event.gate === 4 || event.gate === 5)
        ? { ...event, limit: 'Licensed model condition not met', detail: null } : event) } : riskStore,
    config: riskConfig,
    allowedLiveBuySources: sourceKind ? [sourceKind] : undefined,
    haltFile,
    additionalHaltFiles: options.additionalHaltFiles,
    now: nowDate,
    inHours: (symbol, at) => inRegularHours(marketOfSymbol(symbol), at.toISOString()),
    real: real ? { maxOrderCents: real.limits.maxOrderCents, maxOpenCents: real.limits.maxOpenCents, dayLossPauseCents: real.limits.dayLossPauseCents, buyTaxBps } : null,
    // A Real engine trades regular hours only, and reads the session again at the moment of each write.
    sessionOpen: real ? symbol => {
      const instrumentId = marketStore.instrumentId(symbol);
      return instrumentId !== null && sessionState(marketStore, marketOfSymbol(symbol), instrumentId, nowIso()) === 'open';
    } : undefined,
    // Real writes are held, and a run of rejections stops the next one, at the write itself.
    writeHold: real ? () => realGuard!.heldReason() : undefined,
    buyHold: real ? () => realGuard!.lossHold() : undefined,
    beforeLossRead: real ? () => markAtWrite() : undefined,
  });

  const venueName = real?.venue?.name ?? (broker.venue === 'saxo' ? 'Saxo' : 'eToro');
  const realGuard = real ? createRealGuard({
    limits: real.limits,
    buyTaxBps,
    store: real.store,
    journal,
    broker,
    now: nowDate,
    ordersArmed: real.ordersArmed,
    venue: real.venue,
    venueLabel: venueName,
    requireEstimatedCashRequired: isSaxoLive,
    judgeCostOptions: () => {
      if (broker.venue !== 'saxo') return {};
      const gbp = latestGbpUsdRate;
      const fxFeeBps = saxoAccountMode === 'isa' ? { uk: 0, us: 60 } : { uk: 60, us: 0 };
      const usdPerCurrency: Record<string, number> = gbp && gbp > 0
        ? { USD: 1, GBP: gbp, GBX: Number((gbp / 100).toFixed(10)) }
        : { USD: 1 };
      return {
        venue: 'saxo',
        usdPerCurrency,
        minCommissionBps: 8,
        fxFeeBps,
      };
    },
    availableCash: () => {
      const p = latestPortfolioSnapshot;
      if (!p) return null;
      const shown = new Set(p.positions.map(item => item.positionId));
      const filled = (intent: Intent) => intent.state === 'filled' || intent.state === 'partial-terminal';
      const pendingTax = Math.max(buyTaxBps.uk, buyTaxBps.us);
      const heldFor = (orderId: number | null) => p.heldOrders.reduce((sum, hold) => sum + (hold.orderId === orderId ? hold.cents : 0), 0);
      let pendingCents = 0;
      for (const intent of journal.openExposure()) {
        if (filled(intent) && intent.positionId !== null && shown.has(intent.positionId)) continue;
        const cost = riskStore.intentCost(intent.id);
        if (cost === null) { pendingCents = Number.MAX_SAFE_INTEGER; break; }
        pendingCents += Math.max(0, withTax(cost, pendingTax) - heldFor(intent.orderId));
      }
      return {
        cashCents: p.cashCents,
        pendingCents,
        cashCurrency: p.cashCurrency ?? null,
        cashAvailableNative: p.cashAvailableNative ?? null,
        gbpUsd: latestGbpUsdRate,
      };
    },
  }) : null;
  // Approval tokens live only in this process and on the dashboard page; the store keeps their hashes.
  const approvalTokens = new Map<number, string>();
  const spendCap = createSpendCap({
    store: riskStore,
    config: riskConfig,
    now: nowDate,
  });

  const poller = createPoller({
    broker,
    store: marketStore,
    stocks,
    finnhub: codeOnly ? null : finnhub,
    edgar: codeOnly || options.feedPolicy?.source === 'tiingo' ? null : edgar,
    clock,
  });
  const publicFilingsPoller = licensedPlanning && edgar
    ? createPoller({ broker, store: marketStore, stocks, finnhub: null, edgar, clock }) : null;

  // Wrap lookupOpen so an order the venue holds for the market's open feeds into market sessions.
  const reconcilingBroker: Lookups = {
    portfolio: () => broker.portfolio(),
    lookupClose: orderId => broker.lookupClose(orderId),
    closedPositions: since => broker.closedPositions(since),
    lookupOpen: async expected => {
      const state = await broker.lookupOpen(expected);
      const id = broker.native(expected.instrument);
      if (id !== null) noteOrderState(marketStore, id, state, nowIso());
      return state;
    },
    ...(broker.lookupOpenByRequestId ? {
      lookupOpenByRequestId: async (requestId, expected) => {
        const state = await broker.lookupOpenByRequestId!(requestId, expected);
        const id = broker.native(expected.instrument);
        if (id !== null) noteOrderState(marketStore, id, state, nowIso());
        return state;
      },
    } : {}),
  };

  let startedAt: string | null = null;
  let lastTickAt: string | null = null;
  let lastRegistryProblem: string | null = null;
  let signedWithheldLogged = false;
  let lastReconcileAt: string | null = null;
  let lastError: string | null = null;
  let running = false;
  let valuationErrorLogged = false;
  let aiPausedFor: string | null = null;
  let startPromise: Promise<void> | null = null;
  let tickPromise: Promise<void> | null = null;
  let reconcilePromise: Promise<Intent[]> | null = null;
  const livePlannerCalls = new Map<PlanMarket, AbortController>();
  const plannerInFlight = new Map<'uk' | 'us', Promise<void>>();
  let feedActivePlan: SessionPlan | null = null;
  let feedWaitingDay: string | null = null;
  // A catch-up waits this long after its market's last scheduled run finished; the licensed feed's in-window
  // retries wait it from the last start.
  const CATCH_UP_RETRY_MS = 300_000;
  let feedPlanAttemptMs = -Infinity;
  const scheduledEndedMs = { uk: -Infinity, us: -Infinity };
  let feedScreenPromise: Promise<void> | null = null;
  let filingsPromise: Promise<void> | null = null;
  let lastFilingsPoll = -Infinity;
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  let reconciler: ReturnType<typeof startReconciler> | null = null;

  let lastMetaRefreshMs = -Infinity;
  const eligibilityBySymbol = new Map<string, Eligibility>();
  const symbolByInstrumentId = new Map<number, string>();
  let cachedGbpUsd: { rate: number; atMs: number; quotedMs: number } | null = null;
  let resolveAccountValued!: () => void;
  const accountValued = new Promise<void>(resolve => { resolveAccountValued = resolve; });
  let lastAccount: {
    at: string;
    equityCents: number;
    cashCents: number;
    positions: DashboardPosition[];
  } | null = null;

  const keyFor = (id: number | null): InstrumentKey | null => id === null ? null : broker.key(id);

  const symbolForInstrumentId = (instrumentId: number | null): string => {
    if (instrumentId === null) return 'UNKNOWN';
    for (const stock of stocks) {
      if (marketStore.instrumentId(stock.symbol) === instrumentId) return stock.symbol;
    }
    return symbolByInstrumentId.get(instrumentId) ?? `ID:${instrumentId}`;
  };

  // Allow the market store's eToro clock difference without giving a quote extra life.
  // Unlike a market snapshot, a Real valuation cannot substitute receipt for a missing date.
  function markTime(date: string | null, receivedMs: number): number {
    const quotedMs = Date.parse(date ?? '');
    const slackMs = etoroReal ? QUOTE_CLOCK_SLACK_MS : 0;
    return quotedMs <= receivedMs + slackMs ? Math.min(quotedMs, receivedMs) : NaN;
  }

  async function getGbpUsdRate(forHeldStock: boolean) {
    const nowMs = clock.now();
    if (cachedGbpUsd && nowMs - cachedGbpUsd.atMs < refreshMetadataIntervalMs &&
        (!forHeldStock || freshHeldMark(cachedGbpUsd.quotedMs, nowMs, riskConfig))) return cachedGbpUsd;
    try {
      let rate: number | null = null;
      let quotedMs = nowMs;
      if (options.readGbpUsdRate) {
        rate = await options.readGbpUsdRate();
      } else if (broker.fxRate) {
        rate = await broker.fxRate('GBPUSD');
      } else {
        const found = await broker.search('GBPUSD');
        const id = found[0]?.instrumentId;
        if (id) {
          const rates = await broker.rates([id]);
          const first = rates[0];
          if (first) {
            quotedMs = rates.length === 1 && first.instrumentId === id ? markTime(first.date, clock.now()) : NaN;
            rate = first.lastExecution ?? (first.ask > 0 && first.bid > 0 ? (first.ask + first.bid) / 2 : null);
          }
        }
      }
      cachedGbpUsd = typeof rate === 'number' && Number.isFinite(rate) && rate > 0 ? { rate, atMs: nowMs, quotedMs } : null;
    } catch {
      cachedGbpUsd = null;
    }
    return cachedGbpUsd;
  }

  function usdPerQuoteUnitFor(stock: Pick<WatchedStock, 'market'>, gbpUsd: number | null): number | null {
    if (stock.market === 'US') return 1;
    if (gbpUsd === null || gbpUsd <= 0) return null;
    // London (.L) stocks are quoted in pence, so 1 pence = (GBP/USD) / 100 dollars.
    return Number((gbpUsd / 100).toFixed(10));
  }

  async function refreshMetadataIfNeeded(force = false) {
    const nowMs = clock.now();
    if (!force && nowMs - lastMetaRefreshMs < refreshMetadataIntervalMs) return;
    lastMetaRefreshMs = nowMs;

    try {
      const eligList = await broker.eligibility(stocks.map(s => s.symbol));
      for (const item of eligList) eligibilityBySymbol.set(item.symbol, item);
    } catch (error) {
      loopStore.logEvent(nowIso(), 'error', null, 'Eligibility refresh failed', error instanceof Error ? error.message : 'unknown');
    }
  }

  async function buildAccountInputs(portfolio: Portfolio, fx: typeof cachedGbpUsd): Promise<{ account: AccountInputs; valuationComplete: boolean; valuationGaps: string[] }> {
    const at = nowIso();
    const heldPositions: HeldPosition[] = [];
    const dashPositions: DashboardPosition[] = [];
    let positionsValueCents = 0;
    const valuationGaps: string[] = [];

    const unknownIds = portfolio.positions
      .map(p => broker.native(p.instrument))
      .filter((id): id is number => id !== null && symbolForInstrumentId(id).startsWith('ID:'));
    if (unknownIds.length > 0) {
      try {
        const instruments = await broker.instruments(unknownIds);
        for (const inst of instruments) {
          if (typeof inst.instrumentId === 'number' && typeof inst.symbol === 'string') {
            symbolByInstrumentId.set(inst.instrumentId, inst.symbol);
          }
        }
      } catch { /* handled below via valuationComplete */ }
    }

    const markMaxAgeMs = real?.venue?.markMaxAgeMs;
    const prices = new Map<number, { price: number; quotedMs: number }>();
    const unpricedIds = new Set<number>();
    for (const pos of portfolio.positions) {
      const id = broker.native(pos.instrument);
      if (id === null) continue;
      const stored = markMaxAgeMs === undefined ? marketStore.latestRate(id, at) : null;
      // An approval can start a check between polls, after even a watched quote has expired.
      if (stored) {
        const quotedMs = markTime(stored.date, Date.parse(stored.fetchedAt));
        if (!etoroReal || freshHeldMark(quotedMs, clock.now(), riskConfig)) {
          prices.set(id, { price: observe(stored).price, quotedMs });
          continue;
        }
      }
      unpricedIds.add(id);
    }
    if (unpricedIds.size > 0) {
      try {
        const rates = await broker.rates([...unpricedIds]);
        const receivedMs = clock.now();
        for (const r of rates) {
          if (!unpricedIds.has(r.instrumentId) || (etoroReal && rates.filter(item => item.instrumentId === r.instrumentId).length !== 1)) continue;
          const quotedMs = markTime(r.date, receivedMs);
          const age = receivedMs - quotedMs;
          if (markMaxAgeMs !== undefined && !(age >= 0 && age <= markMaxAgeMs)) continue;
          const p = r.lastExecution ?? (r.ask > 0 && r.bid > 0 ? (r.ask + r.bid) / 2 : null);
          if (typeof p === 'number' && Number.isFinite(p) && p > 0) prices.set(r.instrumentId, { price: p, quotedMs });
        }
      } catch { /* handled below via valuationComplete */ }
    }

    // Check all inputs together after the last broker wait, not just when each answer arrived.
    const valuedMs = clock.now();
    let oldestMarkMs: number | undefined;

    for (const pos of portfolio.positions) {
      // Market data is kept under the venue's own ids; the position names its instrument by key.
      const nativeId = broker.native(pos.instrument);
      const symbol = symbolForInstrumentId(nativeId);
      const isUnknownSymbol = nativeId === null || symbol === 'UNKNOWN' || symbol.startsWith('ID:');
      const stock = stocks.find(s => s.symbol === symbol);
      const isUk = symbol.toUpperCase().endsWith('.L');
      const isUs = stock?.market === 'US' || (!isUnknownSymbol && !symbol.includes('.'));
      const unitRate = isUnknownSymbol ? null : isUk ? usdPerQuoteUnitFor({ market: 'UK' }, fx?.rate ?? null) : isUs ? 1 : null;
      const mark = nativeId === null ? undefined : prices.get(nativeId);
      const currentPrice = mark?.price ?? null;

      let valueCents = 0;
      const missing: string[] = [];
      if (pos.units === null || !(pos.units > 0)) missing.push('missing units');
      if (currentPrice === null || !(currentPrice > 0)) missing.push('missing price');
      if (unitRate === null || !(unitRate > 0)) missing.push(isUk ? 'missing GBP/USD rate' : 'unknown currency');
      if (etoroReal && mark) {
        if (!freshHeldMark(mark.quotedMs, valuedMs, riskConfig)) missing.push('stale or undated price');
        if (isUk && fx && !freshHeldMark(fx.quotedMs, valuedMs, riskConfig)) missing.push('stale or undated GBP/USD rate');
        oldestMarkMs = Math.min(oldestMarkMs ?? Infinity, mark.quotedMs, isUk && fx ? fx.quotedMs : Infinity);
      }
      if (missing.length > 0) {
        valuationGaps.push(`${symbol} (${missing.join(', ')})`);
      } else {
        valueCents = Math.round(pos.units! * currentPrice! * unitRate! * 100);
      }

      positionsValueCents += valueCents;
      heldPositions.push({
        positionId: pos.positionId,
        instrument: pos.instrument,
        symbol,
        valueCents,
      });
      dashPositions.push({
        positionId: pos.positionId,
        instrument: pos.instrument,
        symbol,
        units: pos.units,
        openRate: pos.openRate,
        currentPrice,
        stopLossRate: pos.stopLossRate,
        takeProfitRate: pos.takeProfitRate,
        valueCents,
      });
    }

    if (portfolio.cashValuationMissing) {
      valuationGaps.push('missing GBP/USD rate for cash');
    }
    const valuationComplete = valuationGaps.length === 0;
    const heldOrdersCents = portfolio.heldOrders.reduce((sum, h) => sum + h.cents, 0);
    const equityCents = portfolio.cashCents + heldOrdersCents + positionsValueCents;
    if (valuationComplete) {
      lastAccount = {
        at,
        equityCents,
        cashCents: portfolio.cashCents,
        positions: dashPositions,
      };
    }

    return {
      valuationComplete,
      valuationGaps,
      account: {
        at,
        oldestMarkMs,
        equityCents,
        cashCents: portfolio.cashCents,
        heldOrders: portfolio.heldOrders,
        positions: heldPositions,
      },
    };
  }

  // A Real engine's book is the positions its own journaled orders opened, each listed by eToro
  // under the position number and instrument the journal recorded. Copy-trading, leveraged and
  // unknown holdings, and anything the person opened themselves, are left out before anything is
  // valued, limited or closed, so they never block the engine and it never closes them. A Demo
  // engine reads the whole account, as it always has.
  function ownBook(portfolio: Portfolio): Portfolio {
    if (!real) return portfolio;
    const owned = new Map(journal.ownedPositions().map(item => [item.positionId, item.instrument]));
    return { ...portfolio, positions: portfolio.positions.filter(position => position.instrument !== null && owned.get(position.positionId) === position.instrument) };
  }

  // The Real book's own equity: its open cap as starting money, plus what its closed trades made or
  // lost, plus each open position's value over what its held units cost when they filled, fees
  // included. Null when that basis is unknown: an own position with no recorded fill or units, or a
  // closed trade with no recorded result. Null too when the positions eToro listed do not hold the
  // units the journal's fills and closes leave, since the portfolio was read before awaits a
  // reconciliation can record a close during: that close's result would be counted beside the
  // position's value, or a position eToro closed would drop out unvalued. An own position whose
  // filled units are not recorded never agrees. A loss cannot be measured then, so no buy is made.
  function bookEquityCents(positions: HeldPosition[], unitsOf: Map<number, number | null>): number | null {
    if (!real) return null;
    const realized = journal.realizedPnlCents();
    if (realized === null) return null;
    const held = [...journal.heldUnits()].filter(([, units]) => units === null || units > UNITS_ROUNDOFF);
    if (held.length !== unitsOf.size || held.some(([positionId, units]) => units === null || !(Math.abs((unitsOf.get(positionId) ?? NaN) - units) <= UNITS_TOLERANCE))) return null;
    let open = 0;
    for (const position of positions) {
      const units = unitsOf.get(position.positionId);
      if (units === null || units === undefined || !(units > 0)) return null;
      const cost = journal.heldCostCents(position.positionId, units);
      if (cost === null) return null;
      open += position.valueCents - cost;
    }
    realGuard!.markLossChecked();
    // A book that has lost all of its starting money is marked at one cent, a fall the drawdown halt
    // closes on; the risk engine refuses an equity of zero or below, which would stop the tick and
    // its forced closes with it.
    const equity = Math.max(1, real.limits.maxOpenCents + realized + open);
    checkedValue = { positions, units: unitsOf, equityCents: equity };
    return equity;
  }

  // The loss rules run on the book as valued at the check. A venue that reads the held lots' prices again for a
  // write has them marked as a new reading first, so a fall since the check pauses or halts that buy. Only the
  // same lots at the same sizes are a price move; any other difference needs a fresh check.
  let checkedValue: { positions: HeldPosition[]; units: Map<number, number | null>; equityCents: number } | null = null;
  function markAtWrite() {
    const marks = real?.venue?.heldAtWrite?.();
    if (!marks) return;
    const byId = new Map(marks.map(mark => [mark.positionId, mark]));
    const same = (position: HeldPosition) => {
      const mark = byId.get(position.positionId);
      return mark !== undefined && mark.instrument === position.instrument && Math.abs(mark.units - (checkedValue!.units.get(position.positionId) ?? NaN)) <= UNITS_TOLERANCE;
    };
    if (!checkedValue || !lastAccount || marks.length !== checkedValue.positions.length || byId.size !== marks.length || !checkedValue.positions.every(same)) {
      throw new NotSentError('The lots held changed since the loss check; the buy needs a fresh check');
    }
    const { positions } = checkedValue;
    const equityCents = Math.max(1, positions.reduce((sum, item) => sum + byId.get(item.positionId)!.valueCents - item.valueCents, checkedValue.equityCents));
    const at = nowIso();
    riskEngine.markEquity({ at, equityCents, cashCents: 0, heldOrders: [], positions });
    // The dashboard shows the reading the rules just ran on, beside any pause or halt it caused.
    lastAccount = { ...lastAccount, at, equityCents, positions: lastAccount.positions.map(item => {
      const mark = byId.get(item.positionId);
      return mark ? { ...item, currentPrice: mark.price, valueCents: mark.valueCents } : item;
    }) };
  }

  function readyForPlan(market: 'uk' | 'us', catchUp: boolean, at: Date) {
    if (plannerInFlight.has(market)) return false;
    if (planOnly && (!runLivePlanner || !beforeLiveSession(market, at) || at.getTime() - scheduledEndedMs[market] < CATCH_UP_RETRY_MS)) return false;
    if (catchUp) return at.getTime() - scheduledEndedMs[market] >= CATCH_UP_RETRY_MS;
    return !licensedPlanning || at.getTime() - feedPlanAttemptMs >= CATCH_UP_RETRY_MS;
  }

  function feedDue(at: Date) {
    const history = options.feedHistory ?? options.feedPlanning;
    return history ? scheduledFeedState(plannerConfig, at, history.plans, options.feedPolicy?.generation,
      stocks.filter(stock => stock.market === 'US').map(stock => stock.symbol),
      aheadFor && (() => aheadFor('us', londonDate(at), at))) : null;
  }

  function feedPlanSnapshots(now: Date) {
    const context = options.feedPlanning;
    if (!context || !options.feedPolicy?.generation) return null;
    const barEnd = new Date(Math.floor(now.getTime() / 300_000) * 300_000);
    const snapshots = stocks.filter(stock => stock.market === 'US')
      .map(stock => buildFeedSnapshot(context.store, stock.symbol, now, barEnd, false, marketStore));
    return snapshots.length && snapshots.every(snapshot => snapshot.planningReady) ? snapshots : null;
  }

  function nextPlan(plans: PlannerStore, now: Date, licensed: boolean): DashboardState['plans']['next'] {
    const writing = plannerInFlight.keys().next().value;
    if (writing) return { market: writing, at: null, status: 'writing' };
    if (planOnly && !runLivePlanner) return null;
    const retries = [scheduledEndedMs.us, licensed ? feedPlanAttemptMs : scheduledEndedMs.uk]
      .map(ms => ms + CATCH_UP_RETRY_MS).filter(ms => ms > now.getTime());
    const next = nextScheduledPlan(plans, plannerConfig, now, {
      decisionAhead: aheadFor, feed: licensed ? feedDue : undefined, ready: readyForPlan, retries,
    });
    return licensed && next?.at === null && feedWaitingDay === londonDate(now) ? { ...next, status: 'waiting' } : next;
  }

  // entryOf, when given, is read again on the clock the planner starts at: building its snapshots takes
  // time, and a plan admitted just before its catch-up cutoff or its last decision would otherwise start
  // after it. It names whether the plan then starts in its window or as a catch-up, or not at all.
  type EntryOf = (at: Date) => { catchUp: boolean; missed?: string } | null;
  function schedulePlanForMarket(market: 'uk' | 'us', trigger: PlanTrigger, date?: string, stillDue?: EntryOf) {
    if (plannerInFlight.has(market)) return;
    const p = runPlanForMarket(market, trigger, date, stillDue)
      .then(() => undefined)
      .finally(() => {
        plannerInFlight.delete(market);
        if (trigger === 'scheduled') scheduledEndedMs[market] = nowDate().getTime();
      });
    plannerInFlight.set(market, p);
  }

  // The planner's clock, or null when the plan may no longer start. Its first read, which the planner dates
  // and stamps the plan with, is the instant that was checked, so a plan is never stamped after the span it
  // started in; its later reads stay live. The pause is read here too: a kill switch, flatten or halt that
  // came on while snapshots were built stops the model call. A catch-up is logged here, as it starts, but
  // after this returns, so a slow or failing event write neither delays the start nor rejects the run.
  function plannerClock(market: 'uk' | 'us', stillDue?: EntryOf): (() => Date) | null {
    const start = nowDate();
    const note = (summary: string) => { try { loopStore.logEvent(start.toISOString(), 'planner', null, summary); } catch { /* the event is a record, not a condition of the run */ } };
    const entry = stillDue ? stillDue(start) : null;
    if (stillDue && !entry) {
      note(`${market.toUpperCase()} plan not started: past its catch-up cutoff or last decision`);
      return null;
    }
    const paused = aiPauseReason();
    if (paused) {
      note(`${market.toUpperCase()} plan not started: planner paused (${paused})`);
      return null;
    }
    if (entry?.catchUp) queueMicrotask(() => note(`Catching up the ${market.toUpperCase()} plan: its window${entry.missed ? ` starting ${entry.missed}` : ''} was missed`));
    let started = false;
    return () => {
      if (started) return nowDate();
      started = true;
      return start;
    };
  }

  async function runPlanForMarket(market: 'uk' | 'us', trigger: PlanTrigger, date?: string, stillDue?: EntryOf) {
    const now = nowDate();
    if (planOnly) {
      const clock = plannerClock(market, stillDue);
      if (!clock || !livePlans || !runLivePlanner) return null;
      const call = new AbortController();
      livePlannerCalls.set(market, call);
      try {
        const plan = await runLivePlanner({ config: plannerConfig, routes: llmConfig?.roles, signal: call.signal, market, trigger, stocks, now: clock });
        if (call.signal.aborted) return null;
        plannerStore.savePlan(plan);
        loopStore.logEvent(nowIso(), 'planner', null, `Codex drafted the ${market.toUpperCase()} session plan for desktop review`);
        return plan;
      } catch (error) {
        if (!call.signal.aborted) loopStore.logEvent(nowIso(), 'error', null, 'Live session plan unavailable', error instanceof Error ? error.message : 'Unknown');
        return null;
      } finally {
        livePlannerCalls.delete(market);
      }
    }
    if (signedOnly || !runPlanner || (real && options.feedPolicy?.source === 'tiingo')) return null;
    if (saxoCodeOnly && options.feedPolicy?.source !== 'tiingo') return null;
    if (isSaxoLive) {
      const claudeRefusal = hasClaudePlannerRoute(plannerConfig, llmConfig);
      if (claudeRefusal) {
        loopStore.logEvent(now.toISOString(), 'planner', null, `Saxo Live refused planning: ${claudeRefusal}`);
        return null;
      }
    }
    if (licensedPlanning) {
      const context = options.feedPlanning;
      const generation = options.feedPolicy?.generation;
      if (market !== 'us' || !context || !generation) return null;
      feedWaitingDay = londonDate(now);
      try {
        const feedSnapshots = feedPlanSnapshots(now);
        if (!feedSnapshots) return null;
        feedWaitingDay = null;
        const clock = plannerClock(market, stillDue);
        if (!clock) return null;
        const plan = await runPlanner({ config: plannerConfig, market: 'us', trigger, snapshots: [], store: context.plans,
          apiKey: anthropicApiKey, llmConfig, readLlmKey, spendCap, now: clock, date,
          refuseClaudeRoutes: isSaxoLive,
          licensedFeed: { binding: context.binding, generation, datasets: Object.keys(TIINGO_PRODUCTS) as FeedDataset[], snapshots: feedSnapshots } });
        if (!isFeedPlan(plan)) throw new Error('Unverified feed plan');
        feedActivePlan = plan;
        loopStore.logEvent(now.toISOString(), 'planner', null, 'Licensed US plan created');
        return plan;
      } catch {
        loopStore.logEvent(now.toISOString(), 'error', null, 'Licensed US planning unavailable');
        return null;
      }
    }
    const marketStocks = stocks.filter(s => (market === 'uk' ? s.market === 'UK' : s.market === 'US'));
    const snapshots = marketStocks.map(s => buildSnapshot(marketStore, s, now));
    const clock = plannerClock(market, stillDue);
    if (!clock) return null;
    try {
      const plan = await runPlanner({
        config: ibkrCodeOnly ? { ...plannerConfig, mode: 'jev-only', fallbackToJev: true } : plannerConfig,
        market,
        trigger,
        snapshots,
        store: plannerStore,
        apiKey: anthropicApiKey,
        llmConfig,
        readLlmKey,
        spendCap,
        now: clock,
        date,
        venue: broker.venue,
      });
      loopStore.logEvent(
        now.toISOString(),
        'planner',
        null,
        `Planned ${market.toUpperCase()} (${trigger}, ${plan.mode}${plan.fallbackFrom ? ` fallback from ${plan.fallbackFrom}` : ''})`,
        plan.marketView,
      );
      return plan;
    } catch (error) {
      loopStore.logEvent(
        now.toISOString(),
        'error',
        null,
        `Planner failed for ${market.toUpperCase()} (${trigger})`,
        error instanceof Error ? error.message : 'unknown',
      );
      return null;
    }
  }

  async function tryEarlyExitForPosition(params: {
    heldPos: HeldPosition;
    today: string;
    at: string;
    snapshotsBySymbol: Map<string, Snapshot>;
    label: string;
  }) {
    const { heldPos, today, at, snapshotsBySymbol, label } = params;
    if (loopStore.isEarlyExitSubmitted(today, heldPos.symbol, heldPos.positionId)) return;
    if (riskEngine.killSwitch().on) return;
    const instrument = heldPos.instrument ?? keyFor(marketStore.instrumentId(heldPos.symbol));
    if (!instrument) return;
    const snap = snapshotsBySymbol.get(heldPos.symbol);
    const elig = eligibilityBySymbol.get(heldPos.symbol);
    if (snap?.session !== 'open' || elig?.canClose !== true) return;
    try {
      const exitResult = await placeEarlyExitThroughRiskEngine({
        action: { symbol: heldPos.symbol, blockBuy: true, proposeEarlyExit: true, requestReplan: false },
        riskEngine: { placeClose },
        journal,
        broker,
        position: heldPos,
        market: {
          instrument,
          exchangeOpen: true,
          currentlyTradable: true,
        },
      });
      if (exitResult.placed) {
        // An approved close whose send was refused reached no one, so the exit stays pending.
        const sent = exitResult.closeResult.approved && exitResult.closeResult.intent?.state !== 'refused';
        if (exitResult.closeResult.intent) journal.recordAttribution(exitResult.closeResult.intent.id, { exitReason: 'news-early-exit', ...provenance });
        if (sent) {
          loopStore.markEarlyExitSubmitted(today, heldPos.symbol, heldPos.positionId, at);
        }
        loopStore.logEvent(at, 'early-exit', heldPos.symbol, label, JSON.stringify(exitResult.closeResult));
      }
    } catch (error) {
      loopStore.logEvent(at, 'error', heldPos.symbol, `${label} failed`, error instanceof Error ? error.message : 'unknown');
    }
  }

  async function screenNewsWithJev(account: AccountInputs, snapshotsBySymbol: Map<string, Snapshot>) {
    if (real || !jevScreener || ibkrCodeOnly || saxoCodeOnly) return;
    const now = nowDate();
    const at = now.toISOString();
    const today = londonDate(now);
    const theses: Record<string, string> = {};
    for (const market of ['uk', 'us'] as const) {
      const plan = plannerStore.latestPlan(today, market);
      if (!plan) continue;
      for (const [sym, entry] of Object.entries(plan.stocks)) {
        theses[sym] = entry.thesis;
      }
    }

    async function screenOneItem(params: {
      feedStock: WatchedStock;
      headline: string;
      summary: string | null;
      publisher: string | null;
      source: string | null;
      publishedAt: string;
      markScreened: () => void;
    }) {
      const minutes = ageMinutes(params.publishedAt, now);
      const result = await jevScreener!.screenNewsItem({
        item: {
          headline: params.headline,
          summary: params.summary,
          publisher: params.publisher,
          source: params.source,
          ageMinutes: minutes,
          ageBucket: ageBucket(minutes),
        },
        watchlist: stocks.map(s => s.symbol),
        theses,
      }, spendCap);
      const isHeld = account.positions.some(p => p.symbol === result.ticker);
      const recorded = jevStore.recordNewsScreenAndApplyPolicy({
        result,
        headline: params.headline,
        at: now,
        isHeld,
        thresholds: {
          newsBlockScore: riskConfig.newsBlockScore,
          escalateScore: riskConfig.escalateScore,
          maxEscalationsPerDay: riskConfig.maxEscalationsPerDay,
        },
        escalationsToday: plannerStore.escalationsOn(today),
      });
      params.markScreened();
      loopStore.logEvent(
        at,
        'jev-news',
        result.ticker,
        `Screened ${params.source ?? 'news'} (${result.direction}, mat=${result.material.toFixed(2)}, esc=${result.escalate.toFixed(2)})`,
        params.headline,
      );

      if (recorded.action.proposeEarlyExit) {
        const heldPos = account.positions.find(p => p.symbol === recorded.action.symbol) ?? null;
        if (heldPos) {
          loopStore.addPendingEarlyExit(today, heldPos.symbol, heldPos.positionId, at);
          await tryEarlyExitForPosition({
            heldPos,
            today,
            at,
            snapshotsBySymbol,
            label: 'Placed early exit on contradicting news',
          });
        }
      }

      if (recorded.action.requestReplan) {
        const targetStock = result.ticker !== 'none'
          ? stocks.find(s => s.symbol === result.ticker) ?? params.feedStock
          : params.feedStock;
        const market = targetStock.market === 'UK' ? 'uk' : 'us';
        // A re-plan already running for the market built its inputs, news included, when it started,
        // so it does not see this item and no second run can start beside it; the item asks for no
        // run and takes no slot from the day's escalation cap. A plan for the market that starts while
        // the item is inside the 24-hour news window (NEWS_WINDOW_MS) reads it; a later one does not.
        if (plannerInFlight.has(market)) {
          loopStore.logEvent(at, 'jev-news', result.ticker, 'Re-plan already running; no escalation slot used', params.headline);
        } else if (admitEscalation(plannerStore, riskConfig.maxEscalationsPerDay, now, params.headline).admitted) {
          schedulePlanForMarket(market, 'jev-escalation');
        }
      }
    }

    // A saved story tagged to several watchlist stocks is one story: the first stock that reaches it
    // sends the one Jev request (which already carries the whole watchlist), applies its policy once and
    // marks its own tag; each other tag of the story is marked, without a request, when the pass reaches
    // it, as is a tag a later poll adds to a story already screened in this feed generation. A failed attempt is not retried by a later stock in
    // the same pass, so a failure cannot multiply paid calls; no stock is marked and the next pass tries again.
    const attemptedNews = new Set<number>();
    const generation = options.feedPolicy?.generation;
    for (const stock of stocks) {
      if (!hasNewsFeed(stock)) continue;
      const items = marketStore.news(stock.symbol, at, 24 * 60 * 60_000);
      for (const item of items) {
        if (loopStore.isNewsScreened(item.id, stock.symbol, generation)) continue;
        if (loopStore.isNewsScreenedAny(item.id, generation)) {
          try {
            loopStore.markNewsScreened(item.id, stock.symbol, at, generation);
          } catch (error) {
            loopStore.logEvent(at, 'error', stock.symbol, 'Jev news marker failed', error instanceof Error ? error.message : 'unknown');
          }
          continue;
        }
        if (attemptedNews.has(item.id)) continue;
        attemptedNews.add(item.id);
        try {
          await screenOneItem({
            feedStock: stock,
            headline: item.headline,
            summary: item.summary,
            publisher: item.publisher,
            source: item.source,
            publishedAt: item.publishedAt,
            markScreened: () => loopStore.markNewsScreened(item.id, stock.symbol, at, generation),
          });
        } catch (error) {
          loopStore.logEvent(at, 'error', stock.symbol, 'Jev news screen failed', error instanceof Error ? error.message : 'unknown');
        }
      }

      const filings = marketStore.filings(stock.symbol, at, 7 * 24 * 60 * 60_000);
      for (const filing of filings) {
        if (loopStore.isFilingScreened(filing.accession, stock.symbol, options.feedPolicy?.generation)) continue;
        try {
          await screenOneItem({
            feedStock: stock,
            headline: `${stock.symbol} SEC ${filing.form}${filing.description ? `: ${filing.description}` : ''}`,
            summary: null,
            publisher: 'SEC EDGAR',
            source: 'sec-edgar',
            publishedAt: filing.acceptedAt ?? `${filing.filedOn}T00:00:00.000Z`,
            markScreened: () => loopStore.markFilingScreened(filing.accession, stock.symbol, at, options.feedPolicy?.generation),
          });
        } catch (error) {
          loopStore.logEvent(at, 'error', stock.symbol, 'Jev filing screen failed', error instanceof Error ? error.message : 'unknown');
        }
      }
    }
  }

  async function screenChartsWithJev(
    plans: { uk: SessionPlan | null; us: SessionPlan | null },
    snapshotsBySymbol: Map<string, Snapshot>,
    registrySignals: ReadonlyMap<string, Signal>,
  ) {
    if (codeOnly || !jevScreener || ibkrCodeOnly || saxoCodeOnly) return;
    const now = nowDate();
    const at = now.toISOString();
    for (const stock of stocks) {
      const plan = stock.market === 'UK' ? plans.uk : plans.us;
      const planned = plan?.stocks[stock.symbol];
      const signed = registrySignals.get(stock.symbol);
      if (!planned || !riskConfig.buyRatings.includes(planned.rating) || (!signed && planned.entryCondition === 'none')) continue;
      const snapshot = snapshotsBySymbol.get(stock.symbol);
      if (!snapshot?.buckets || snapshot.session !== 'open') continue;
      if (!signed && !evaluateChartCondition(planned.entryCondition, snapshot)) continue;

      const question = chartQuestion(planned, signed);
      const existing = jevStore.latestChartScreen(stock.symbol, now, DEFAULT_CHART_MAX_AGE_MS, question);
      if (existing) continue;

      try {
        const result = await jevScreener.screenChart({
          symbol: stock.symbol,
          buckets: snapshot.buckets,
          entry: signed ? signedEntryText(signed.entry) : planned.entryCondition,
          invalidation: planned.invalidation,
          ...(signed && { signalSession: signed.observations }),
        }, spendCap);
        jevStore.recordChartScreen({ symbol: stock.symbol, result, at: now, question });
        loopStore.logEvent(
          at,
          'jev-chart',
          stock.symbol,
          `Chart screen entry_match=${result.entryMatch.toFixed(2)}, invalidated=${result.invalidated.toFixed(2)}`,
        );
      } catch (error) {
        loopStore.logEvent(at, 'error', stock.symbol, 'Jev chart screen failed', error instanceof Error ? error.message : 'unknown');
      }
    }
  }

  // A Real engine whose orders eToro rejected rejectionsToHalt times in a row turns its kill switch on;
  // a person turning it off again starts a new count. It runs after every buy and every
  // reconciliation; the guard refuses the next order on the count itself even before this runs.
  function checkRejections() {
    if (!real) return;
    try {
      const streak = realGuard!.streak();
      if (streak >= real.limits.rejectionsToHalt && !riskEngine.killSwitch().on) {
        setKillSwitch(true, `${streak} orders rejected by ${venueName} in a row`);
      }
    } catch (error) {
      // A count that cannot be read cannot show the account is fine, so the switch goes on.
      if (!riskEngine.killSwitch().on) setKillSwitch(true, `rejection count unreadable: ${error instanceof Error ? error.message : 'unknown'}`);
    }
  }

  // Asks a person to approve a buy that passes every gate now, with nothing counted or reserved, for
  // the one decision that proposed it.
  function requestApproval(proposal: Parameters<typeof riskEngine.previewBuy>[1], inputs: Parameters<typeof riskEngine.previewBuy>[2], at: string, decision: string) {
    const verdict = riskEngine.previewBuy(journal, proposal, inputs);
    if (!verdict.approved) {
      loopStore.logEvent(at, 'blocked', proposal.symbol, licensedPlanning ? `Blocked at gate ${verdict.gate}` : `Blocked at gate ${verdict.gate}: ${verdict.reason}`);
      return;
    }
    const opened = real!.store.request(nowDate(), real!.limits.approvalExpiryMinutes * 60_000, {
      kind: 'buy', symbol: proposal.symbol, instrument: proposal.instrument, costCents: verdict.costCents, units: verdict.order.units, limitRate: verdict.order.limitRate, decision });
    if (!opened) return;
    approvalTokens.set(opened.approval.id, opened.token);
    loopStore.logEvent(at, 'approval', proposal.symbol, `Waiting for approval of a US$${(verdict.costCents / 100).toFixed(2)} buy until ${opened.approval.expiresAt}`);
  }

  // Every order a Real engine sends counts toward its first approvals, closes as well as buys: a
  // close the engine approves, whatever asked for it, is held for a person's approval of that
  // position until the first orders have gone. Its check runs inside placeClose after every gate.
  function realCloseCheck(position: HeldPosition): (() => Promise<SendCheck>) | undefined {
    if (!realGuard || !real) return undefined;
    const instrument = position.instrument;
    return async () => {
      if (instrument === null) return 'The position names no instrument';
      if (realGuard.ordersArmed && realGuard.approvalsNeeded() && real.store.openFor(nowDate(), { kind: 'close', positionId: position.positionId }) === null) {
        const opened = real.store.request(nowDate(), real.limits.approvalExpiryMinutes * 60_000, {
          kind: 'close', symbol: position.symbol, instrument, positionId: position.positionId, costCents: Math.max(0, position.valueCents), units: null });
        if (opened) {
          approvalTokens.set(opened.approval.id, opened.token);
          loopStore.logEvent(nowIso(), 'approval', position.symbol, `Waiting for approval to close position ${position.positionId} until ${opened.approval.expiresAt}`);
        }
      }
      return realGuard.beforeClose({ positionId: position.positionId, instrument });
    };
  }

  const placeClose: typeof riskEngine.placeClose = (closeJournal, closeBroker, position, market, purpose = 'ordinary') =>
    riskEngine.placeClose(closeJournal, closeBroker, position, market, purpose, realCloseCheck(position));

  // A person's answer on the dashboard to one approval request. An approval runs a tick at once, in
  // which the buy passes every gate and the costs check again before it is sent.
  function decideApproval(id: number, token: string, approve: boolean, by = 'dashboard'): { ok: true } | { ok: false; reason: string } {
    if (!real) return { ok: false, reason: 'This engine trades Demo, which needs no approvals' };
    const result = real.store.decide(nowDate(), id, token, approve, by);
    if (!result.ok) {
      noteDashboardRefusal(approve ? 'approval' : 'decline', result.reason);
      return result;
    }
    approvalTokens.delete(id);
    const what = result.approval.kind === 'buy' ? `the US$${(result.approval.costCents / 100).toFixed(2)} buy` : `the close of position ${result.approval.positionId}`;
    loopStore.logEvent(nowIso(), 'approval', result.approval.symbol, `${approve ? 'Approved' : 'Declined'} ${what}`, by);
    if (approve && running) tick().catch(() => undefined);
    return { ok: true };
  }

  function realState(): RealDashboard | null {
    if (!real) return null;
    const at = nowDate();
    return {
      ordersArmed: real.ordersArmed,
      venueName,
      approvalsLeft: Math.max(0, real.limits.approvalsRequired - realGuard!.sentOrders()),
      approvals: real.store.pending(at).map(approval => ({ ...approval, token: approval.state === 'waiting' ? approvalTokens.get(approval.id) ?? null : null })),
      recentApprovals: real.store.recent(),
      costQuotes: real.store.costQuotes(),
      rejectionStreak: realGuard!.streak(),
      limits: real.limits,
      venue: broker.venue,
      accountMode: isSaxoLive ? saxoAccountMode : null,
    };
  }

  function resumableFeedApproval(symbol: string, now: Date, generation: string, planId: string) {
    const last = loopStore.lastDecision(symbol);
    const instrumentId = marketStore.instrumentId(symbol);
    const age = last ? now.getTime() - Date.parse(last.fireAt) : NaN;
    if (!real || !last || instrumentId === null || age < 0 || age >= DECISION_WINDOW_MS || !Number.isFinite(age)) return null;
    const open = real.store.openFor(now, { kind: 'buy', instrument: broker.key(instrumentId) });
    const admitted = boundApproval(open, buyApprovalDecision({ source: 'tiingo', generation }, last.fireAt, planId));
    return admitted?.state === 'approved' ? { id: admitted.id, fireAt: last.fireAt, barEnd: decisionBarEnd(Date.parse(last.fireAt)) } : null;
  }

  async function screenFeedWithJev(plan: SessionPlan | null, planSeq: number | null, account: AccountInputs) {
    const context = options.feedHistory ?? options.feedPlanning;
    const screens = options.feedScreens;
    const generation = options.feedPolicy?.generation;
    if (!context || !screens || !generation || !isLicensedJevScreener(jevScreener)) return;
    if (plan && (!(isFeedPlan(plan) || isRestoredFeedPlan(plan)) || planSeq === null || !plan.marketProvenance?.planId)) return;
    for (const stock of stocks.filter(item => item.market === 'US')) {
      if (plan && feedActivePlan !== plan) return;
      const position = account.positions.find(item => item.symbol === stock.symbol);
      if (plan && position && planSeq !== null && plan.stocks[stock.symbol]) screens.savePositionThesis(plan, planSeq, generation, stock.symbol, position.positionId);
      const thesis = !plan && position ? screens.positionThesis(generation, stock.symbol, position.positionId, londonDate(nowDate())) : null;
      if (!plan && !thesis) continue;
      const planId = plan?.marketProvenance?.planId ?? thesis!.planId;
      const screenPlanSeq = planSeq ?? thesis!.planSeq;
      const now = nowDate();
      let barEnd = new Date(Math.floor(now.getTime() / 300_000) * 300_000);
      let chartDue = true;
      if (schedule.mode === 'cron' && cron) {
        const gate = decisionGate({ schedule, cron, market: 'US', now, last: loopStore.lastDecision(stock.symbol),
          barFinished: end => buildFeedSnapshot(context.store, stock.symbol, now, end, true).ready });
        const resumed = !gate.decide && plan ? resumableFeedApproval(stock.symbol, now, generation, planId) : null;
        chartDue = gate.decide || !!resumed;
        if (gate.decide) barEnd = gate.barEnd;
        else if (resumed) barEnd = resumed.barEnd;
      }
      const snapshot = buildFeedSnapshot(context.store, stock.symbol, now, barEnd, schedule.mode === 'cron', marketStore);
      const filings = eligiblePublicFilings(snapshot, stock.cik);
      const articles = [...(snapshot.news ?? []).map(item => ({ ...item, accession: null as string | null })), ...filings];
      for (const article of articles) {
        if (plan && feedActivePlan !== plan) return;
        try {
          let result = screens.news(generation, planId, screenPlanSeq, stock.symbol, article.id, article.observedAt)?.result;
          if (!result) {
            const input = article.accession && stock.cik !== undefined
              ? feedFilingInput(snapshot, plan ?? thesis, generation, article.accession, stock.cik)
              : plan ? feedNewsInput(snapshot, plan, generation, article.id) : feedPositionNewsInput(snapshot, thesis, generation, article.id);
            result = await jevScreener.screenNewsItem(input, spendCap);
            if (plan && feedActivePlan !== plan) return;
            screens.saveNews(generation, planId, screenPlanSeq, stock.symbol, article.id, article.observedAt, nowDate().toISOString(), result);
          }
          const checked = nowDate();
          const current = buildFeedSnapshot(context.store, stock.symbol, checked, new Date(Math.floor(checked.getTime() / 300_000) * 300_000), false, marketStore);
          const currentArticle = article.accession
            ? eligiblePublicFilings(current, stock.cik).some(item => item.accession === article.accession && item.observedAt === article.observedAt)
            : current.news?.some(item => item.id === article.id && item.observedAt === article.observedAt);
          if (aiPauseReason() || (!plan && (!position || (feedActivePlan && feedActivePlan.marketProvenance?.planId !== thesis?.planId) || !screens.positionThesis(generation, stock.symbol, position.positionId, londonDate(checked)))) || !currentArticle) continue;
          const held = account.positions.find(position => position.symbol === result.ticker);
          const action = evaluateNewsPolicy({ result, isHeld: !!held, escalationsToday: plannerStore.escalationsOn(londonDate(checked)), thresholds: riskConfig });
          if (!isSaxoLive && action.proposeEarlyExit && held && screens.claimNewsExit(article, held.symbol, held.positionId)) {
            loopStore.addPendingEarlyExit(londonDate(checked), held.symbol, held.positionId, checked.toISOString());
            screens.completeNewsExit(article, held.symbol, held.positionId);
            const pendingTick = tickPromise;
            if (running) void (pendingTick ?? Promise.resolve()).catch(() => undefined).then(() => { if (running) void tick().catch(() => undefined); });
          }
          if (plan && options.feedPlanning && action.requestReplan && !plannerInFlight.has('us') && stocks.filter(item => item.market === 'US').every(item => buildFeedSnapshot(context.store, item.symbol, checked, new Date(Math.floor(checked.getTime() / 300_000) * 300_000)).planningReady) && screens.claimNewsEffect('replan', article)) {
            if (admitEscalation(plannerStore, riskConfig.maxEscalationsPerDay, checked, 'Licensed feed news signal').admitted) schedulePlanForMarket('us', 'jev-escalation');
            else screens.releaseNewsEffect('replan', article);
          }
        } catch {
          loopStore.logEvent(nowIso(), 'error', stock.symbol, 'Licensed news screen unavailable');
        }
      }
      if (!plan || planSeq === null) continue;
      if (feedActivePlan !== plan) return;
      const planned = plan.stocks[stock.symbol];
      if (!chartDue || !snapshot.ready || !planned || !riskConfig.buyRatings.includes(planned.rating) || planned.entryCondition === 'none' || !evaluateChartCondition(planned.entryCondition, snapshot)) continue;
      try {
        const input = feedChartInput(snapshot, plan, generation);
        const existing = screens.chart(generation, planId, planSeq, stock.symbol, snapshot.pricedAt);
        const age = existing ? now.getTime() - Date.parse(existing.screenedAt) : NaN;
        if (existing && age >= 0 && age < DEFAULT_CHART_MAX_AGE_MS && JSON.stringify(existing.input) === JSON.stringify(input)) continue;
        const result = await jevScreener.screenChart(input, spendCap);
        if (feedActivePlan !== plan) return;
        screens.saveChart(generation, planId, planSeq, stock.symbol, snapshot.pricedAt, nowDate().toISOString(), input, result);
      } catch {
        loopStore.logEvent(nowIso(), 'error', stock.symbol, 'Licensed chart screen unavailable');
      }
    }
  }

  async function placeFeedBuys(now: Date, account: AccountInputs, plan: SessionPlan, planSeq: number) {
    const context = options.feedPlanning;
    const screens = options.feedScreens;
    const generation = options.feedPolicy?.generation;
    const planId = plan.marketProvenance?.planId;
    if (!context || !screens || !generation || !planId || !(isFeedPlan(plan) || isRestoredFeedPlan(plan)) || !isLicensedJevScreener(jevScreener)) return;
    if (isSaxoLive) {
      const codexApproved = plan.mode === 'providers' && plan.marketProvenance?.source === 'tiingo' &&
        !hasClaudePlannerRoute(plannerConfig, llmConfig) && real!.liveCodexPlanApproved?.(plan) === true;
      if (!codexApproved) {
        loopStore.logEvent(now.toISOString(), 'blocked', null, 'Saxo Live refused buy: operator-approved Codex plan (AGT-263) from a non-Saxo feed is not active');
        return;
      }
    }
    const openExposure = new Set(journal.openExposure().map(item => intentInstrument(item.payload)).filter((key): key is InstrumentKey => key !== null));
    for (const stock of stocks.filter(item => item.market === 'US')) {
      if (feedActivePlan !== plan) return;
      const instrumentId = marketStore.instrumentId(stock.symbol);
      if (instrumentId === null) continue;
      const instrument = broker.key(instrumentId);
      if (account.positions.some(position => position.symbol === stock.symbol || position.instrument === instrument) || openExposure.has(instrument)) continue;
      if (riskEngine.buyBrakeHold(stock.symbol, instrument, since => journal.tradeHistory(since)) !== null) continue;
      let barEnd = new Date(Math.floor(now.getTime() / 300_000) * 300_000);
      let fireAt: string | null = null;
      let resumedApproval: number | undefined;
      const decisionKey = (fire: string) => buyApprovalDecision({ source: 'tiingo', generation }, fire, planId);
      if (schedule.mode === 'cron' && cron) {
        const last = loopStore.lastDecision(stock.symbol);
        const gate = decisionGate({ schedule, cron, market: 'US', now, last,
          barFinished: end => buildFeedSnapshot(context.store, stock.symbol, now, end, true).ready });
        if (gate.decide) {
          barEnd = gate.barEnd;
          fireAt = gate.fireAt;
        } else {
          const admitted = resumableFeedApproval(stock.symbol, now, generation, planId);
          if (!admitted) continue;
          fireAt = admitted.fireAt;
          barEnd = admitted.barEnd;
          resumedApproval = admitted.id;
        }
      }
      const evidence = feedBuyEvidence({ store: context.store, publicStore: marketStore, expectedCik: stock.cik, screens, plan, planSeq, generation, symbol: stock.symbol, now, barEnd, fixedBar: schedule.mode === 'cron' });
      if (!evidence) continue;
      const at = now.toISOString();
      const storedRate = marketStore.latestRate(instrumentId, at);
      const elig = eligibilityBySymbol.get(stock.symbol);
      const stockInputs: StockInputs = {
        symbol: stock.symbol, instrument, exchangeOpen: sessionState(marketStore, stock.market, instrumentId, at) === 'open', currentlyTradable: elig?.canOpen ?? false,
        quote: storedRate ? { instrument: broker.key(storedRate.instrumentId), ask: storedRate.ask, bid: storedRate.bid, at: storedRate.quotedAt } : null,
        usdPerQuoteUnit: 1,
        eligibility: elig && elig.instrument !== null ? { instrument: elig.instrument, minimumCents: elig.minimumCents, maxUnits: elig.maxUnits, fractionalUnits: elig.fractionalUnits } : null,
        chartCondition: evaluateChartCondition(plan.stocks[stock.symbol].entryCondition, evidence.snapshot),
        entryMatch: evidence.chart.entryMatch, invalidated: evidence.chart.invalidated, chartScreenedAt: evidence.chart.screenedAt, news: evidence.news,
      };
      if (fireAt) loopStore.recordDecision(stock.symbol, fireAt, at);
      const decision = evaluateBuyCandidate({ stock, plan, snapshot: evidence.snapshot, chartScreen: evidence.chart, news: evidence.news,
        account, stockInputs, riskConfig, now, maxOrderCents });
      if (!decision.propose) continue;
      const selected = JSON.stringify({ buckets: evidence.snapshot.buckets, indicators: evidence.snapshot.indicators, chart: evidence.chart, news: evidence.news });
      const buyInputs = { account, stock: stockInputs, plan: { date: plan.date, market: plan.market, ratings: plan.ratings } };
      const approvalDecision = decisionKey(fireAt ?? EVERY_CHECK_DECISION);
      try {
        let approval = resumedApproval;
        if (real && realGuard!.ordersArmed && approval === undefined) {
          const open = real.store.openFor(now, { kind: 'buy', instrument });
          const bound = boundApproval(open, approvalDecision);
          if (bound?.state === 'approved') approval = bound.id;
          else if (realGuard!.approvalsNeeded()) {
            if (open && !bound) real.store.supersede(now, open.id);
            if (!bound) requestApproval(decision.proposal, buyInputs, at, approvalDecision);
            continue;
          }
        }
        const placed = await riskEngine.placeBuy(journal, broker, decision.proposal, buyInputs,
          realGuard ? (order, costCents) => realGuard.beforeSend(order, costCents, approval) : undefined, () => {
          if (feedActivePlan !== plan) return false;
          const checkedAt = nowDate();
          if (fireAt && (checkedAt.getTime() < Date.parse(fireAt) || checkedAt.getTime() - Date.parse(fireAt) >= DECISION_WINDOW_MS)) return false;
          const fresh = feedBuyEvidence({ store: context.store, publicStore: marketStore, expectedCik: stock.cik, screens, plan, planSeq, generation, symbol: stock.symbol, now: checkedAt, barEnd, fixedBar: schedule.mode === 'cron' });
          return !!fresh && selected === JSON.stringify({ buckets: fresh.snapshot.buckets, indicators: fresh.snapshot.indicators, chart: fresh.chart, news: fresh.news });
        });
        checkRejections();
        if (placed.intent) journal.recordAttribution(placed.intent.id, { strategyId: 'licensed-feed', planSeq, ...provenance });
        loopStore.logEvent(nowIso(), placed.verdict.approved ? 'order' : 'blocked', stock.symbol,
          placed.verdict.approved ? `Order ${placed.intent?.state ?? 'submitted'}` : `Blocked at gate ${placed.verdict.gate}`);
      } catch {
        loopStore.logEvent(nowIso(), 'error', stock.symbol, 'Licensed buy submission failed');
      }
    }
  }

  async function runReconcile() {
    if (reconcilePromise) return reconcilePromise;
    reconcilePromise = (async () => {
      try {
        const open = await journal.reconcile(reconcilingBroker);
        lastReconcileAt = nowIso();
        checkRejections();
        return open;
      } catch (error) {
        lastError = error instanceof Error ? error.message : 'reconcile failed';
        loopStore.logEvent(nowIso(), 'error', null, 'Reconciliation failed', lastError);
        return journal.unresolved();
      } finally {
        reconcilePromise = null;
      }
    })();
    return reconcilePromise;
  }

  // A stock waiting on a due fire is noted once per fire, so the event list shows why it was not decided.
  const notedWaits = new Set<string>();

  // Each stock decided this check, with the decision a Real buy approval must name: the scheduled
  // run's fire time, or every-check for an engine deciding at every check. fireAt is set only for a
  // new scheduled decision, which the tick records. approval is the approved request a resumed decision
  // was admitted on, which its buy is sent on or not at all.
  function decideThisCheck(now: Date, current: Map<string, Snapshot>): Map<string, { fireAt: string | null; decision: string; approval: number | null; snapshot: Snapshot }> {
    const bindDecision = (decision: string) => signedOnly ? decision : buyApprovalDecision(options.feedPolicy?.source === 'legacy' ? options.feedPolicy : { source: 'legacy', generation: null }, decision);
    const out = new Map<string, { fireAt: string | null; decision: string; approval: number | null; snapshot: Snapshot }>();
    for (const stock of stocks) {
      const snapshot = current.get(stock.symbol);
      if (!snapshot) continue;
      if (cron === null || schedule.mode !== 'cron') { out.set(stock.symbol, { fireAt: null, decision: bindDecision(EVERY_CHECK_DECISION), approval: null, snapshot }); continue; }
      const instrumentId = snapshot.instrumentId;
      if (instrumentId === null) continue;
      const gate = decisionGate({ schedule, cron, market: stock.market, now, last: loopStore.lastDecision(stock.symbol),
        barFinished: barEnd => closedBarRead(marketStore, instrumentId, barEnd, now) });
      if (!gate.decide) {
        // A scheduled decision that asked for a Real approval is already recorded, so the gate refuses
        // its fire again. Once a person approves it, that same decision is resumed on its own bar, with
        // no new decision recorded: the buy is evaluated again and every gate and the costs check run
        // before it is sent, and only within the approval's 10 minutes. An approval another decision
        // asked for, an earlier fire or an every-check tick, resumes nothing.
        const last = loopStore.lastDecision(stock.symbol);
        const open = real && last ? real.store.openFor(now, { kind: 'buy', instrument: broker.key(instrumentId) }) : null;
        // The approval's decision may carry the strategy it was asked for; the buy checks that again.
        const base = last ? bindDecision(last.fireAt) : null;
        const admitted = base ? askedForDecision(open, base) : null;
        if (last && admitted?.state === 'approved') {
          out.set(stock.symbol, { fireAt: null, decision: bindDecision(last.fireAt), approval: admitted.id, snapshot: buildSnapshot(marketStore, stock, now, decisionBarEnd(Date.parse(last.fireAt))) });
          continue;
        }
        const key = `${stock.symbol} ${gate.fireAt}`;
        if (gate.waiting !== null && !notedWaits.has(key)) {
          notedWaits.add(key);
          loopStore.logEvent(now.toISOString(), 'decision-waits', stock.symbol, `Scheduled decision for the ${gate.fireAt} run waits: ${gate.waiting}`);
        }
        continue;
      }
      out.set(stock.symbol, { fireAt: gate.fireAt, decision: bindDecision(gate.fireAt), approval: null, snapshot: buildSnapshot(marketStore, stock, now, gate.barEnd) });
    }
    return out;
  }

  async function tick() {
    if (tickPromise) return tickPromise;
    tickPromise = (async () => {
      try {
        // 1. Poll eToro market data, Finnhub news, and SEC filings.
        await poller.runDue();
        await refreshMetadataIfNeeded();

        // The poller stamps each row with the moment its answer arrived, and the store reads only rows
        // stamped by the moment asked for, so the tick takes its moment once the poll has finished:
        // taken before it, the tick would decide on the previous tick's quotes, bars and open flags.
        const now = nowDate();
        const at = now.toISOString();
        const today = londonDate(now);

        // 2. Refresh portfolio and mark equity only when every open position is valued in USD.
        const portfolio = ownBook(await broker.portfolio());
        latestPortfolioSnapshot = portfolio;
        const needsGbpUsd = stocks.some(s => s.market === 'UK') || portfolio.positions.length > 0 || portfolio.cashCurrency === 'GBP';
        // An unresolved instrument can turn out to be a London holding during this valuation.
        const mayHoldLondon = etoroReal && portfolio.positions.some(p => {
          const symbol = symbolForInstrumentId(broker.native(p.instrument));
          return symbol.startsWith('ID:') || symbol.toUpperCase().endsWith('.L');
        });
        const fx = needsGbpUsd ? await getGbpUsdRate(mayHoldLondon) : null;
        latestGbpUsdRate = fx?.rate ?? null;
        // A Real book that cannot be valued keeps showing its last valued reading, never the whole
        // account's equity, which the reading below would otherwise leave on the dashboard.
        const lastValued = lastAccount;
        const built = await buildAccountInputs(portfolio, fx);
        const { account, valuationGaps } = built;
        let valuationComplete = built.valuationComplete;
        if (real && valuationComplete) {
          const equity = bookEquityCents(account.positions, new Map(portfolio.positions.map(item => [item.positionId, item.units])));
          if (equity === null) {
            valuationComplete = false;
            valuationGaps.push(`the book's filled cost or a closed trade's result is not recorded, or ${venueName}'s positions and the journal's fills disagree`);
            lastAccount = lastValued;
          } else {
            account.equityCents = equity;
            if (lastAccount?.at === account.at) lastAccount.equityCents = equity;
          }
        }
        if (valuationComplete && lastValued === null) {
          resolveAccountValued();
          // With recorded answers the engine otherwise gets no turn to post positions or handle a waiting HALT.
          await setImmediate();
        }

        const forceClose = async (positions: HeldPosition[]) => {
          for (const pos of positions) {
            const nativeId = broker.native(pos.instrument);
            if (!pos.instrument || nativeId === null) continue;
            const open = sessionState(marketStore, marketOfSymbol(pos.symbol), nativeId, at) === 'open';
            const elig = eligibilityBySymbol.get(pos.symbol);
            try {
              const placed = await placeClose(journal, broker, pos, {
                instrument: pos.instrument,
                exchangeOpen: open,
                currentlyTradable: elig?.canClose ?? true,
              });
              if (placed.intent) journal.recordAttribution(placed.intent.id, { exitReason: 'drawdown-halt', ...provenance });
            } catch (error) {
              loopStore.logEvent(at, 'error', pos.symbol, 'Forced close skipped', error instanceof Error ? error.message : 'unknown');
            }
          }
        };

        // Cancels the app's own resting buys and closes every position this portfolio read lists,
        // each through the engine, which blocks it while the kill switch or a halt file is on. An
        // order or position that already has an unresolved intent is left to that intent.
        const flattenAll = async (positions: HeldPosition[]) => {
          const unresolved = journal.unresolved();
          const busy = new Set(unresolved.map(intent => intent.subject));
          for (const intent of unresolved) {
            if (intent.kind !== 'open' || !intent.orderId || !['pending', 'partial'].includes(intent.state) || busy.has(`order:${intent.orderId}`)) continue;
            const payload = intent.payload as { symbol: string };
            const instrument = intentInstrument(intent.payload);
            if (instrument === null) continue;
            try {
              const placed = await riskEngine.placeCancel(journal, broker, { orderId: intent.orderId, instrument, symbol: payload.symbol });
              if (placed.intent) loopStore.logEvent(at, 'flatten', payload.symbol, `Flatten cancel of order ${intent.orderId}: ${placed.intent.state}`, placed.intent.detail);
            } catch (error) {
              loopStore.logEvent(at, 'error', payload.symbol, 'Flatten cancel skipped', error instanceof Error ? error.message : 'unknown');
            }
          }
          for (const pos of positions) {
            const nativeId = broker.native(pos.instrument);
            if (!pos.instrument || nativeId === null || busy.has(`position:${pos.positionId}`)) continue;
            const elig = eligibilityBySymbol.get(pos.symbol);
            try {
              const placed = await placeClose(journal, broker, pos, {
                instrument: pos.instrument,
                exchangeOpen: sessionState(marketStore, marketOfSymbol(pos.symbol), nativeId, at) === 'open',
                currentlyTradable: elig?.canClose ?? true,
              }, 'flatten');
              if (placed.intent) {
                journal.recordAttribution(placed.intent.id, { exitReason: 'flatten', ...provenance });
                loopStore.logEvent(at, 'flatten', pos.symbol, `Flatten close of position ${pos.positionId}: ${placed.intent.state}`, placed.intent.detail);
              }
            } catch (error) {
              loopStore.logEvent(at, 'error', pos.symbol, 'Flatten close skipped', error instanceof Error ? error.message : 'unknown');
            }
          }
        };

        if (!valuationComplete) {
          lastError = `Incomplete position valuation in USD (${valuationGaps.join('; ')}); skipping equity mark and new buys`;
          if (!valuationErrorLogged) {
            loopStore.logEvent(at, 'error', null, lastError);
            valuationErrorLogged = true;
          }
          // Equity cannot be marked without every position's value, but a drawdown halt already in
          // force needs none: it closes every position this fresh portfolio read lists.
          if (riskStore.lossHalted()) await forceClose(account.positions);
        } else {
          valuationErrorLogged = false;
          const equityResult = riskEngine.markEquity(account);
          if (equityResult.closeAll.length > 0) await forceClose(equityResult.closeAll);
        }
        const flattenState = riskEngine.flatten();
        if (flattenState.readable && flattenState.on) await flattenAll(account.positions);
        else if (codeOnly && signedFiles && !riskStore.lossHalted() && account.positions.length > 0) {
          // Operational closes above never need a registry. A template exit uses the original trial,
          // even after ladder demotion, and leaves the resting bracket in place if it cannot be read.
          try {
            const signed = loadRegistry(signedFiles.registry, signedFiles.publicKeyPem());
            const opening = journal.openExposure();
            const busy = new Set(journal.unresolved().map(intent => intent.subject));
            for (const position of account.positions) {
              if (busy.has(`position:${position.positionId}`)) continue;
              try {
                const instrument = position.instrument;
                const nativeId = broker.native(instrument);
                const stock = stocks.find(item => item.symbol === position.symbol);
                if (!stock || !instrument || nativeId === null) continue;
                const intent = opening.find(item => item.positionId === position.positionId && intentInstrument(item.payload) === instrument);
                const attributed = intent && journal.attributionOf(intent.id)?.strategyId;
                const entry = attributed && signed.find(item => attributedStrategy(item) === attributed);
                const openedAt = entry && journal.openedAt(position.positionId);
                if (!entry || !openedAt) continue;
                const daily = marketStore.candles(nativeId, 'OneDay', at, REGISTRY_DAILY_BARS).map(bar => ({ ...bar, date: bar.fromDate.slice(0, 10) }));
                const reason = strategyExitDue(entry, stock.market, daily, openedAt.slice(0, 10), at.slice(0, 10));
                if (!reason) continue;
                const placed = await placeClose(journal, broker, position, { instrument,
                  exchangeOpen: sessionState(marketStore, stock.market, nativeId, at) === 'open',
                  currentlyTradable: eligibilityBySymbol.get(position.symbol)?.canClose ?? false,
                });
                if (placed.intent) journal.recordAttribution(placed.intent.id, { strategyId: attributed, exitReason: reason, ...provenance });
              } catch (error) {
                loopStore.logEvent(at, 'error', position.symbol, 'Signed strategy exit skipped', error instanceof Error ? error.message : 'unknown');
              }
            }
          } catch (error) {
            loopStore.logEvent(at, 'error', null, 'A signed strategy exit could not be checked', error instanceof Error ? error.message : 'unknown');
          }
        }

        // While nothing may be bought, planner and Jev calls would only spend: they stay paused
        // until the kill switch, flatten and the drawdown halt are all off.
        const pausedFor = aiPauseReason() ?? (licensedPlanning && !options.feedPlanning ? 'licensed feed planning is not ready' : null);
        if (pausedFor !== aiPausedFor) {
          loopStore.logEvent(at, pausedFor ? 'ai-paused' : 'ai-resumed', null, pausedFor ? `Planner and Jev paused: ${pausedFor}` : 'Planner and Jev resumed');
          aiPausedFor = pausedFor;
        }

        // 3. Kick off scheduled planner in the background so slow LLM calls never starve the loop.
        // The span is read on a fresh clock: the broker reads above can carry a check that began inside the
        // window past its end. Such a plan is caught up, if the catch-up span still holds as the planner starts.
        if (planOnly || (!signedOnly && options.feedPolicy?.source !== 'tiingo' && !saxoCodeOnly)) {
          // Admission reads the clock again: the tick's own moment was taken before broker and exit work.
          const admittedAt = nowDate();
          for (const due of pausedFor ? [] : scheduledPlansDue(plannerStore, plannerConfig, admittedAt, aheadFor)) {
            const { market } = due;
            if (!readyForPlan(market, due.catchUp, admittedAt)) continue;
            // Preserve the admitted London date even if planning crosses midnight.
            schedulePlanForMarket(market, 'scheduled', londonDate(admittedAt), when => {
              const entry = planEntry(plannerConfig, market, londonDate(admittedAt), when, aheadFor);
              return entry && { catchUp: entry.catchUp, missed: entry.catchUp ? entry.windowStart.toISOString() : undefined };
            });
          }
        }

        // 4. Build current snapshots & run Jev screening.
        const snapshotsBySymbol = new Map<string, Snapshot>();
        for (const stock of stocks) {
          snapshotsBySymbol.set(stock.symbol, buildSnapshot(marketStore, stock, now));
        }
        // The stocks whose buy is decided on this check and the snapshot each is decided on: every stock
        // on its current snapshot under every-check, else only those a schedule fire makes due, each on
        // a snapshot priced at the close of the finished 5-minute bar the fire falls on.
        const decided: ReturnType<typeof decideThisCheck> = licensedPlanning ? new Map() : decideThisCheck(now, snapshotsBySymbol);

        if (!real && !pausedFor && !licensedPlanning) await screenNewsWithJev(account, snapshotsBySymbol);

        // Retry any blocked early exit only for the specific positionId held when news arrived, and only
        // when the exchange is open, close-eligible, and kill switch is off. One whose position is gone
        // is dropped.
        for (const pending of real ? [] : loopStore.pendingEarlyExits()) {
          const heldPos = account.positions.find(p => p.symbol === pending.symbol && p.positionId === pending.positionId);
          if (!heldPos) {
            loopStore.dropPendingEarlyExit(pending.symbol, pending.positionId);
            continue;
          }
          await tryEarlyExitForPosition({
            heldPos,
            today,
            at,
            snapshotsBySymbol,
            label: 'Retried early exit on contradicting news',
          });
        }

        if (publicFilingsPoller && !filingsPromise && now.getTime() - lastFilingsPoll >= 600_000) {
          lastFilingsPoll = now.getTime();
          filingsPromise = publicFilingsPoller.pollFilings()
            .catch(() => { loopStore.logEvent(nowIso(), 'error', null, 'Public filings polling failed'); })
            .finally(() => { filingsPromise = null; });
        }
        if (licensedPlanning && options.feedScheduler) {
          void options.feedScheduler.runDue().catch(() => {
            loopStore.logEvent(nowIso(), 'error', null, 'Licensed feed polling failed');
          });
        }
        const feedHistory = options.feedHistory ?? options.feedPlanning;
        const storedFeedPlan = licensedPlanning && feedHistory && options.feedPolicy?.generation
          ? feedHistory.plans.latestFeedPlanEntry(today, options.feedPolicy.generation, stocks.filter(stock => stock.market === 'US').map(stock => stock.symbol), now.toISOString()) : null;
        if (licensedPlanning) {
          const coversWatchlist = storedFeedPlan && stocks.filter(stock => stock.market === 'US').every(stock => !!storedFeedPlan.plan.stocks[stock.symbol]);
          if (storedFeedPlan && coversWatchlist && isRestoredFeedPlan(storedFeedPlan.plan)) {
            if (!feedActivePlan || JSON.stringify(storedFeedPlan.plan) !== JSON.stringify(feedActivePlan)) feedActivePlan = storedFeedPlan.plan;
          } else if (!storedFeedPlan || !feedActivePlan || JSON.stringify(storedFeedPlan.plan) !== JSON.stringify(feedActivePlan)) feedActivePlan = null;
        }
        // Awaited work since the tick began (news screens, early exits) may have moved the clock past midnight
        // or switched a pause on, so this admission reads the clock and the pause again.
        if (licensedPlanning && options.feedPlanning && !plannerInFlight.has('us') && !(aiPauseReason() ?? null)) {
          const admittedAt = nowDate();
          const admittedDay = londonDate(admittedAt);
          const feedState = feedDue(admittedAt);
          if (feedState && readyForPlan('us', feedState === 'catch-up', admittedAt)) {
            if (feedState === 'window') feedPlanAttemptMs = admittedAt.getTime();
            schedulePlanForMarket('us', 'scheduled', admittedDay, when => {
              const state = feedPlanningState(plannerConfig, when, aheadFor && (() => aheadFor('us', admittedDay, when)));
              return state && { catchUp: state === 'catch-up', missed: planningTime(plannerConfig.schedule, 'US') };
            });
          }
        }
        const planEntries = signedOnly || (real && !planOnly && options.feedPolicy?.source === 'tiingo') ? { uk: null, us: null } : licensedPlanning
          ? { uk: null, us: storedFeedPlan && feedActivePlan && JSON.stringify(storedFeedPlan.plan) === JSON.stringify(feedActivePlan) ? { seq: storedFeedPlan.seq, plan: feedActivePlan } : null }
          : { uk: plannerStore.latestPlanEntry(today, 'uk'), us: plannerStore.latestPlanEntry(today, 'us') };
        const plans = { uk: planEntries.uk?.plan ?? null, us: planEntries.us?.plan ?? null };
        const planSeqs = { uk: planEntries.uk?.seq ?? null, us: planEntries.us?.seq ?? null };
        if (licensedPlanning && !aiPauseReason() && feedHistory && !feedScreenPromise) {
          feedScreenPromise = screenFeedWithJev(planEntries.us?.plan ?? null, planEntries.us?.seq ?? null, account)
            .catch(() => { loopStore.logEvent(nowIso(), 'error', null, 'Licensed screening unavailable'); })
            .finally(() => { feedScreenPromise = null; });
        }

        // A stock the churn brakes hold gets no chart screen: no buy of it could pass gate 9 this check.
        const screened = new Map<string, Snapshot>();
        for (const [symbol, due] of decided) {
          const instrumentId = due.snapshot.instrumentId;
          if (instrumentId !== null && riskEngine.buyBrakeHold(symbol, broker.key(instrumentId), since => journal.tradeHistory(since)) !== null) continue;
          screened.set(symbol, due.snapshot);
        }
        // Read the ladder at the check and again at the write. A demotion or bad signature must
        // not leave an earlier signal authorized. Only the legacy path requires model screening.
        const read = readStrategies?.() ?? { strategies: [], problem: null };
        const withheld = !codeOnly && real !== null && real.etoroModelPermission !== true;
        if (withheld && !signedWithheldLogged && read.strategies.length > 0) {
          signedWithheldLogged = true;
          loopStore.logEvent(at, 'registry', null, 'No approved strategy trades the Real account: eToro\'s written permission to send its values to a model is not recorded');
        }
        const approved = withheld ? { strategies: [], problem: read.problem } : read;
        if (approved.problem !== lastRegistryProblem) {
          lastRegistryProblem = approved.problem;
          if (approved.problem !== null) loopStore.logEvent(at, 'registry', null, 'No approved strategy trades: the registry or ladder could not be trusted', approved.problem);
        }
        const signalDay = at.slice(0, 10);
        const heldBack = (entry: ApprovedEntry, stock: WatchedStock, among?: ReadonlySet<string>) => {
          const buys = journal.strategyBuys(attributedStrategy(entry), stock.symbol);
          return entryHold(entry, stock.market, among ? buys.filter(buy => among.has(buy.id)) : buys, signalDay) !== null;
        };
        const registrySignals = new Map<string, Signal>();
        if (approved.strategies.length > 0) {
          for (const stock of stocks) {
            const instrumentId = decided.get(stock.symbol)?.snapshot.instrumentId ?? null;
            if (instrumentId === null) continue;
            const bars = marketStore.candles(instrumentId, 'OneDay', at, REGISTRY_DAILY_BARS).map(bar => ({ ...bar, date: bar.fromDate.slice(0, 10) }));
            for (const { entry } of approved.strategies) {
              const fixed = signedOnly ? strategySignal(entry, stock.market, bars, signalDay) : null;
              const observations = signedOnly ? fixed?.entry ?? null : entrySignalNow(entry, stock.market, bars, signalDay);
              if (observations === null || (signedOnly && !(fixed?.atr && fixed.atr > 0)) || heldBack(entry, stock)) continue;
              registrySignals.set(stock.symbol, { entry, observations, atr: fixed?.atr ?? undefined });
              break;
            }
          }
        }
        if (!codeOnly && !pausedFor && !licensedPlanning) await screenChartsWithJev(plans, screened, registrySignals);
        if (valuationComplete && licensedPlanning && !pausedFor && planEntries.us) {
          await placeFeedBuys(now, account, planEntries.us.plan, planEntries.us.seq);
        }

        // 5. Evaluate strategy rules -> sizer -> 9 risk gates -> journal/broker, for the stocks decided.
        if (valuationComplete && !licensedPlanning) {
          const openExposure = new Set(
            journal.openExposure()
              .map(i => intentInstrument(i.payload))
              .filter((key): key is InstrumentKey => key !== null),
          );

          for (const stock of stocks) {
            const due = decided.get(stock.symbol);
            if (!due) continue;
            if (due.fireAt !== null) {
              loopStore.recordDecision(stock.symbol, due.fireAt, at);
              loopStore.logEvent(at, 'decision', stock.symbol, `Scheduled decision for the ${due.fireAt} run, on the 5-minute bar closed at ${due.snapshot.pricedAt}`);
            }
            const plan = stock.market === 'UK' ? plans.uk : plans.us;
            const planned = plan?.stocks[stock.symbol];
            if (!signedOnly && !planned) continue;
            const snapshot = due.snapshot;
            const instrumentId = snapshot?.instrumentId ?? marketStore.instrumentId(stock.symbol);
            if (instrumentId === null) continue;
            const instrument = broker.key(instrumentId);

            // Skip stocks already held or carrying open journal exposure so the dashboard isn't flooded.
            if (account.positions.some(p => p.symbol === stock.symbol || p.instrument === instrument)) continue;
            if (openExposure.has(instrument)) continue;

            const storedRate = marketStore.latestRate(instrumentId, at);
            const elig = eligibilityBySymbol.get(stock.symbol);
            // Asked again of the journal as it is now: reconciliation can record a loss while the screens
            // are awaited, and the buy it came from no longer shows as open exposure.
            const found = registrySignals.get(stock.symbol);
            const signalled = found && !heldBack(found.entry, stock) ? found : null;
            const registryStrategyId = signalled ? attributedStrategy(signalled.entry) : null;
            if (signedOnly && !signalled) continue;
            const chartScreen = !codeOnly && planned
              ? jevStore.latestChartScreen(stock.symbol, now, DEFAULT_CHART_MAX_AGE_MS, chartQuestion(planned, signalled)) : null;
            const news = codeOnly ? [] : jevStore.recentNewsForRiskEngine(stock.symbol, now, riskConfig.newsBlockMinutes);

            const stockInputs: StockInputs = {
              symbol: stock.symbol,
              instrument,
              exchangeOpen: sessionState(marketStore, stock.market, instrumentId, at) === 'open',
              currentlyTradable: elig?.canOpen ?? false,
              quote: storedRate ? { instrument: broker.key(storedRate.instrumentId), ask: storedRate.ask, bid: storedRate.bid, at: storedRate.quotedAt } : null,
              usdPerQuoteUnit: usdPerQuoteUnitFor(stock, fx?.rate ?? null),
              eligibility: elig && elig.instrument !== null
                ? { instrument: elig.instrument, minimumCents: elig.minimumCents, maxUnits: elig.maxUnits, fractionalUnits: elig.fractionalUnits }
                : null,
              chartCondition: registryStrategyId !== null || (!!planned && evaluateChartCondition(planned.entryCondition, snapshot)),
              entryMatch: chartScreen?.entryMatch ?? null,
              invalidated: chartScreen?.invalidated ?? null,
              chartScreenedAt: chartScreen?.screenedAt ?? null,
              news,
            };

            const planSeq = stock.market === 'UK' ? planSeqs.uk : planSeqs.us;
            const reviewed = livePlans && planSeq !== null ? approvedPlanBuy({ gate: livePlans, stock, planSeq, snapshot, account,
              latestChart: () => buildSnapshot(marketStore, stock, nowDate()), marketInput: stockInputs, risk: riskConfig, maxOrderCents }) : null;
            const amount = signedOnly ? sizeProposalCents({ equityCents: account.equityCents,
              perStockPct: riskConfig.perStockPct, conviction: 1, maxOrderCents }) : 0;
            const decision = signedOnly ? (amount > 0 && stockInputs.quote ? {
              propose: true as const, strategyId: registryStrategyId, entryCondition: null, conviction: 1,
              proposal: { side: 'buy' as const, symbol: stock.symbol, instrument, notionalCents: amount, limitRate: stockInputs.quote.ask },
            } : { propose: false as const }) : planOnly
              ? reviewed && planned && { propose: true as const, proposal: reviewed.proposal, strategyId: null, entryCondition: planned.entryCondition, conviction: planned.conviction }
              : evaluateBuyCandidate({
              stock,
              plan,
              snapshot,
              chartScreen,
              news,
              account,
              stockInputs,
              riskConfig,
              now,
              maxOrderCents,
              registryStrategyId,
            });

            if (!decision?.propose) continue;

            if (isSaxoLive) {
              const signedActive = decision.strategyId !== null && approved.problem === null &&
                (signedOnly ? real!.liveSignedStrategiesActive !== false : real!.liveSignedStrategiesActive === true);
              const codexActive = decision.strategyId === null && plan !== null && plan.mode === 'providers' &&
                plan.marketProvenance?.source === 'tiingo' && !hasClaudePlannerRoute(plannerConfig, llmConfig) &&
                real!.liveCodexPlanApproved?.(plan) === true;
              if (!signedActive && !codexActive) {
                loopStore.logEvent(
                  at,
                  'blocked',
                  stock.symbol,
                  decision.strategyId !== null
                    ? 'Saxo Live refused buy: operator-signed strategy live path (AGT-262) is not active'
                    : 'Saxo Live refused buy: unreviewed AI plans cannot buy live without an approved Codex plan (AGT-263)',
                );
                continue;
              }
            }

            loopStore.logEvent(
              at,
              'proposal',
              stock.symbol,
              `Proposed buy US$${(decision.proposal.notionalCents / 100).toFixed(2)} @ ${decision.proposal.limitRate} (${shortTrial(decision.strategyId ?? decision.entryCondition ?? 'none')}, conv=${decision.conviction.toFixed(2)})`,
            );

            try {
              const earlier = signalled && new Set(journal.strategyBuys(attributedStrategy(signalled.entry), stock.symbol).map(buy => buy.id));
              const stillEligible = !signalled || !earlier ? undefined : () => {
                const current = readStrategies?.();
                return current?.problem === null && current.strategies.some(item => canonical(item.entry) === canonical(signalled.entry))
                  && !heldBack(signalled.entry, stock, earlier);
              };
              const liveBuySource: SignedBuy | undefined = signedOnly && signalled?.atr && registryStrategyId && stillEligible ? {
                kind: 'signed-strategy', strategyId: registryStrategyId, day: londonDate(now), verify: stillEligible,
                stopDistance: signalled.atr * signalled.entry.chosen.stopAtr,
                targetDistance: signalled.atr * signalled.entry.chosen.targetAtr,
              } : undefined;
              const buyInputs = {
                liveBuySource: reviewed?.source ?? liveBuySource,
                account,
                stock: stockInputs,
                plan: plan ? { date: plan.date, market: plan.market, ratings: plan.ratings } : null,
              };
              // While a Real engine's first buys need a person's approval, a buy that passes every gate
              // without an approved request asks for one instead of being sent; once approved, the next
              // tick runs every gate and the costs check again before it is sent.
              // An unarmed engine asks for nothing: its guard refuses the buy and logs why.
              // Only a request this decision asked for can send it, and once selected it is used even
              // if another buy became the tenth order meanwhile; a request another decision asked for
              // is ended so this one can ask afresh. A resumed decision was admitted on its approval at
              // the start of the check, and its buy is sent on that approval or not at all: looked up
              // again here, an approval that ran out meanwhile could leave it to go with none once
              // another buy became the tenth order.
              const buyTarget = { kind: 'buy' as const, instrument };
              const approvalDecision = approvalSource(due.decision, reviewed ? `plan:${reviewed.source.planId}` : decision.strategyId);
              let selected: number | undefined = due.approval ?? undefined;
              // A resumed approval was admitted before the strategy was chosen: if this check's source
              // differs from the one it was asked for, it is not this buy's approval and the buy waits.
              if (selected !== undefined && boundApproval(real!.store.openFor(now, buyTarget), approvalDecision)?.id !== selected) continue;
              if (real && realGuard!.ordersArmed && selected === undefined) {
                const open = real.store.openFor(now, buyTarget);
                const bound = boundApproval(open, approvalDecision);
                if (bound?.state === 'approved') selected = bound.id;
                else if (realGuard!.approvalsNeeded()) {
                  if (open && !bound) {
                    real.store.supersede(now, open.id);
                    loopStore.logEvent(at, 'approval', stock.symbol, `The approval request for the ${shortTrial(open.decision ?? 'earlier')} decision ended: a new decision replaces it`);
                  }
                  if (!bound) requestApproval(decision.proposal, buyInputs, at, approvalDecision);
                  continue;
                }
              }
              // The attribution is saved with the intent, before anything is sent, so a stop between the
              // venue's acceptance and a later write cannot leave a fill the parity replay never credits.
              const placed = await riskEngine.placeBuy(journal, broker, decision.proposal, buyInputs,
                realGuard ? (order, costCents) => realGuard.beforeSend(order, costCents, selected,
                  reviewed ? () => reviewed.source.verify() ? null : 'Live plan approval or chart condition changed before the buy' : undefined) : undefined, codeOnly ? undefined : stillEligible, {
                  refusal: 'The approved strategy, its ladder stage or its cooldown changed before the order write',
                  attribution: {
                    strategyId: decision.strategyId ?? (plan ? `plan:${plan.mode}` : null),
                    planSeq: reviewed?.planSeq ?? planSeq,
                    ...(reviewed ? { planId: reviewed.source.planId } : {}),
                    // A signed buy's chart rule is the strategy's; the plan's condition played no part.
                    entryCondition: decision.strategyId === null ? decision.entryCondition : null,
                    conviction: decision.conviction,
                    ...provenance,
                  },
                });
              checkRejections();

              loopStore.logEvent(
                at,
                placed.verdict.approved ? 'order' : 'blocked',
                stock.symbol,
                placed.verdict.approved
                  ? `Order ${placed.intent?.state ?? 'submitted'} (${placed.intent?.id ?? 'none'})`
                  : `Blocked at gate ${placed.verdict.gate}: ${placed.verdict.reason}`,
              );
            } catch (error) {
              loopStore.logEvent(at, 'error', stock.symbol, 'Buy submission failed', error instanceof Error ? error.message : 'unknown');
            }
          }
        }

        checkRejections();
        lastTickAt = at;
        if (valuationComplete) lastError = null;
      } catch (error) {
        lastError = error instanceof Error ? error.message : 'tick failed';
        loopStore.logEvent(nowIso(), 'error', null, 'Loop tick failed', lastError);
      } finally {
        tickPromise = null;
      }
    })();
    return tickPromise;
  }

  async function start() {
    if (running) return;
    running = true;
    startedAt = nowIso();
    startPromise = (async () => {
      try {
        // Crash/restart recovery: reconcile any unresolved intents from the SQLite journal before new ticks.
        await runReconcile();
        if (!running) return;
        await refreshMetadataIfNeeded(true);
        if (!running) return;

        reconciler = startReconciler(journal, reconcilingBroker, reconcileIntervalMs, () => {
          lastReconcileAt = nowIso();
          checkRejections();
        });

        await tick();
        if (!running) return;
        tickTimer = setInterval(() => {
          tick().catch(() => undefined);
        }, tickIntervalMs);
        tickTimer.unref();
      } finally {
        startPromise = null;
      }
    })();
    return startPromise;
  }

  async function flush() {
    await Promise.allSettled([startPromise, tickPromise, reconcilePromise]);
    await Promise.allSettled([feedScreenPromise, filingsPromise]);
    await Promise.allSettled([...plannerInFlight.values()]);
    if (options.feedScheduler) await Promise.allSettled([options.feedScheduler.drain()]);
  }

  async function stop() {
    running = false;
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (reconciler) {
      reconciler.stop();
      reconciler = null;
    }
    for (const call of livePlannerCalls.values()) call.abort();
    await Promise.allSettled([startPromise, tickPromise, reconcilePromise]);
    for (const call of livePlannerCalls.values()) call.abort();
    if (planOnly) await Promise.allSettled([...plannerInFlight.values()]);
  }

  function setKillSwitch(on: boolean, reason = 'dashboard') {
    riskEngine.setKillSwitch(on, reason);
    if (!on) realGuard?.resetStreak();
    loopStore.logEvent(nowIso(), 'kill-switch', null, `Kill switch turned ${on ? 'ON' : 'OFF'}`, reason);
  }

  function setFlatten(on: boolean, reason = 'dashboard') {
    riskEngine.setFlatten(on, reason);
    loopStore.logEvent(nowIso(), 'flatten', null, `Flatten turned ${on ? 'ON' : 'OFF'}`, reason);
  }

  // A Real engine not armed for orders may buy nothing, and its eToro-derived charts and plans may not
  // go to a model provider before eToro's clearance, so it sends no planner or Jev call either.
  function aiPauseReason(state?: Pick<DashboardState, 'killSwitch' | 'flatten'>): string | null {
    if (signedOnly) return 'Only signed strategies can trade this live engine';
    if (!planOnly && saxoCodeOnly && options.feedPolicy?.source !== 'tiingo') return 'Saxo market data is code-only; AI model calls are paused';
    if (isSaxoLive) {
      const claudeRefusal = hasClaudePlannerRoute(plannerConfig, llmConfig);
      if (claudeRefusal) return claudeRefusal;
    }
    if (real && !real.ordersArmed) return 'Real order writes are not armed';
    const switchState = state?.killSwitch ?? riskEngine.killSwitch();
    if (switchState.on) return `kill switch on (${switchState.reasons.join('; ')})`;
    const flattenState = state?.flatten ?? riskEngine.flatten();
    if (!flattenState.readable) return 'flatten state cannot be read';
    if (flattenState.on) return 'flatten on';
    try { if (riskStore.lossHalted()) return 'drawdown halt'; } catch { return 'loss state cannot be read'; }
    return null;
  }

  function noteDashboardRefusal(action: string, detail: string) {
    loopStore.logEvent(nowIso(), 'dashboard-refused', null, `Dashboard refused ${action}`, detail);
  }

  // The schedule's reading and next runs, worked out again only once the first of them has passed.
  let scheduleView: { until: number; view: DashboardState['schedule'] } | null = null;
  function scheduleState(now: Date): DashboardState['schedule'] {
    if (scheduleView && now.getTime() < scheduleView.until) return scheduleView.view;
    const review = checkSchedule(schedule, now);
    const view = { config: schedule, reading: review.reading, nextRuns: review.nextRuns, warnings: review.warnings };
    const next = review.nextRuns[0] ? Date.parse(review.nextRuns[0].at) : Infinity;
    scheduleView = { until: Math.min(next, now.getTime() + 60 * 60_000), view };
    return view;
  }

  const history = storedHistory(codeOnly ? { ...options, feedPolicy: undefined } : options, () => lastAccount?.positions ?? [], () => {
    const instruments = new Map<InstrumentKey, string>();
    for (const [id, symbol] of symbolByInstrumentId) instruments.set(broker.key(id), symbol);
    for (const stock of stocks) {
      const id = marketStore.instrumentId(stock.symbol);
      if (id !== null) instruments.set(broker.key(id), stock.symbol);
    }
    return instruments;
  });

  function chartData() {
    return { fills: journal.fills(40), chartScreens: history.charts(40) };
  }

  function getState(): DashboardState {
    const now = nowDate();
    const older = {} as DashboardState['older'];
    function page<T>(list: keyof DashboardState['older'], read: (limit: number) => T[], limit = 40) {
      const rows = read(limit + 1);
      older[list] = rows.length > limit;
      if (older[list]) rows.pop();
      return rows;
    }
    const lookup = history.instruments();
    const revisions = {} as DashboardState['revisions'];
    for (const list of Object.keys(history.indexes) as (keyof typeof history.indexes)[]) {
      if (list !== 'plans') revisions[list] = history.revision(list);
    }
    const fills = page('fills', journal.fills);
    const chartScreens = page('charts', history.charts);
    const today = londonDate(now);
    const loss = riskStore.lossState();
    const killSwitch = riskEngine.killSwitch();
    const flatten = riskEngine.flatten();
    const plans = licensedPlanning ? options.feedPlanning?.plans : plannerStore;
    const ukReview = livePlans?.review('uk');
    const usReview = livePlans?.review('us');
    const paused = aiPauseReason({ killSwitch, flatten }) ?? (!plans ? 'licensed feed planning is not ready' : null);
    const positions = lastAccount?.positions ?? [];
    const at = now.toISOString();
    const dayStartCents = loss.day === today ? loss.dayStartCents : null;
    const equityCents = lastAccount?.equityCents ?? loss.lastCents;
    const pnlCents = equityCents !== null && dayStartCents !== null ? equityCents - dayStartCents : null;

    return {
      status: {
        startedAt,
        lastTickAt,
        lastReconcileAt,
        running,
        jevConfigured: jevScreener !== null,
        plannerMode: plannerConfig.mode,
        ...(sourceKind && { liveBuySource: sourceKind }),
        plannerFallbackToJev: plannerConfig.fallbackToJev,
        lastError,
      },
      account: {
        at: lastAccount?.at ?? loss.lastAt,
        equityCents,
        cashCents: lastAccount?.cashCents ?? null,
        dayStartCents,
        peakCents: loss.peakCents,
        pnlCents,
        drawdownHalted: loss.halted,
        dayPaused: loss.pausedDay === today,
        positions,
      },
      killSwitch,
      flatten,
      aiPausedFor: paused,
      markets: { uk: inRegularHours('UK', at), us: inRegularHours('US', at) },
      plans: {
        next: !paused && plans ? nextPlan(plans, now, licensedPlanning) : null,
        today,
        times: { uk: planningTime(plannerConfig.schedule, 'UK'), us: planningTime(plannerConfig.schedule, 'US') },
        uk: real ? ukReview?.plan ?? null : licensedPlanning ? null : plannerStore.latestPlan(today, 'uk'),
        us: real ? usReview?.plan ?? null : licensedPlanning ? (feedActivePlan?.date === today ? feedActivePlan : null) : plannerStore.latestPlan(today, 'us'),
        ...(livePlans ? { liveReview: { uk: ukReview?.review ?? null, us: usReview?.review ?? null } } : {}),
      },
      jev: {
        newsScreens: page('news', history.news),
        chartScreens,
        escalationsToday: codeOnly ? 0 : plannerStore.escalationsOn(today),
        maxEscalationsPerDay: riskConfig.maxEscalationsPerDay,
      },
      orders: {
        ...history.named(page('orders', journal.recent), fills, journal.unresolved(), lookup),
        riskEvents: page('risk', history.risk, 50),
      },
      spend: {
        dayMicros: riskStore.spentOn(today),
        capUsd: riskConfig.aiDailySpendCapUsd,
      },
      limits: riskConfig,
      schedule: scheduleState(now),
      older,
      revisions, namedInstruments: [...lookup.keys()],
      loopEvents: page('events', history.events),
      lastLoopError: loopStore.lastError(),
      real: realState(),
    };
  }

  return {
    start,
    accountValued,
    stop,
    flush,
    tick,
    reconcile: runReconcile,
    setKillSwitch,
    setFlatten,
    noteDashboardRefusal,
    getState,
    history,
    chartData,
    approveSessionPlan: (market: PlanMarket, id: string) => livePlans?.approve(market, id) === true,
    decideApproval,
    riskEngine,
  };
}

export type TradingService = ReturnType<typeof createTradingService>;
