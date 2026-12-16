import type { TradingServiceOptions } from '../../../loop/service.ts';
// The live IBKR engine: the shared loop over IBKR's adapter, held to the limits of config/risk-ibkr-real.json
// and the Real guard, with its own data folder, engine lock and computer-wide lock. It sends nothing until
// started armed. No live connection is wired yet, so it starts only over a stand-in Gateway.

import { fileURLToPath } from 'node:url';
import { acquireMachineLock } from '../../../loop/engine-lock.ts';
import { DEFAULT_PLANNER_CONFIG_PATH, loadPlannerConfig } from '../../../planner/config.ts';
import { loadRealRiskConfig } from '../../../real/config.ts';
import { judgeCosts } from '../../../real/guard.ts';
import type { GuardVenue, HeldMark } from '../../../real/guard.ts';
import { openRealStore } from '../../../real/store.ts';
import { DEFAULT_REAL_SCHEDULE_CONFIG_PATH, loadScheduleConfig } from '../../../schedule/config.ts';
import type { IntentState } from '../../../orders/journal.ts';
import { BrokerUnconfirmedError, NotSentError } from '../../errors.ts';
import type { CostQuote, Eligibility, InstrumentKey, OpenOrder, Portfolio } from '../../adapter.ts';
import { systemClock } from '../../budget.ts';
import type { Clock } from '../../budget.ts';
import type { IbGateway } from './gateway.ts';
import { isGatewayStandIn, preserveStandIn } from './gateway-stand-in.ts';
import { createIbkrLoop } from './loop.ts';
import type { IbkrLoopBroker, IbkrLoopEngine, IbkrPaperLoopOptions } from './loop.ts';
import { notionalCents } from './paper-broker.ts';
import type { DatedCostQuote } from './paper-broker.ts';
import { createLiveSession } from './paper-session.ts';
import { ibkrContractId } from './venue.ts';

export const IBKR_LIVE_DEFAULTS = Object.freeze({
  dataDir: 'data-ibkr-real',
  port: 3003,
  // Its own limits file, so an edit to eToro's never changes IBKR's.
  riskConfigPath: fileURLToPath(new URL('../../../../config/risk-ibkr-real.json', import.meta.url)),
  // One live IBKR engine per computer, apart from the eToro Real engine's lock: two over one account would
  // each count the caps without the other's orders.
  lockPort: 47303,
  // Only stand-in runs exist, so the stores are stamped as recorded ones; a live connection gets its own owner.
  owner: 'ibkr-real-recorded' as const,
});

// Intent states in which IBKR is known to have taken the order. The journal saves IBKR's order number before
// the write, so a number alone does not show that the order arrived; one saved, only placed, unknown or refused
// before sending never stands in for one of the first orders a person approves.
const ANSWERED: ReadonlySet<IntentState> = new Set(['pending', 'partial', 'filled', 'partial-terminal', 'filled-closed', 'rejected', 'cancelled', 'closed', 'terminal-partial', 'done']);
export const IBKR_GUARD_VENUE = Object.freeze<GuardVenue>({ name: 'IBKR', answered: intent => ANSWERED.has(intent.state) });

// An unarmed engine's Gateway refuses every write where it is dispatched, whatever path asked for it.
function holdWrites(gateway: IbGateway): IbGateway {
  const refuse = async (): Promise<never> => { throw new NotSentError('Real order writes are not armed for this engine'); };
  return preserveStandIn(gateway, { ...gateway, place: refuse, cancel: refuse });
}

// Fills are valued only in dollars, so a lot bought in another currency would leave the engine's book and
// its day-loss pause unmeasured: only dollar stocks are bought.
function dollarsOnly(broker: IbkrLoopBroker, clock: Clock, quoteMaxAgeMs: number, maxOpenCents: number, judge: (order: OpenOrder, costCents: number, quote: CostQuote) => string | null,
  marked: (marks: readonly HeldMark[] | null) => void): IbkrLoopBroker {
  const currencyOf = async (instrument: InstrumentKey): Promise<unknown> => {
    const conId = ibkrContractId(instrument);
    return conId === null ? null : (await broker.instruments([conId]))[0]?.currency ?? null;
  };
  const NOT_DOLLARS = 'The live IBKR engine buys only dollar stocks: it cannot value a fill in another currency';

  // Nothing has been written while these reads run, so their failure is a refusal, never an unknown order
  // that would lock the stock until a person releases it.
  async function beforeWriting<T>(read: () => Promise<T>): Promise<T> {
    try { return await read(); } catch (error) { throw error instanceof NotSentError ? error : new NotSentError(error instanceof Error ? error.message : 'IBKR could not be read'); }
  }

  async function eligibility(symbols: readonly string[]): Promise<Eligibility[]> {
    const rows = await broker.eligibility(symbols);
    return Promise.all(rows.map(async row => row.instrument !== null && await currencyOf(row.instrument) === 'USD'
      ? row : { ...row, canOpen: false, allowOpenPosition: false, allowEntryOrders: false }));
  }

  // What each lot held is worth at quotes read now, in cents, and the source time of the oldest of them. The
  // guard's figures may rest on marks that have moved since, and the open cap and the loss rules hold at the write.
  async function heldNow(positions: Portfolio['positions']): Promise<{ cents: number; marks: HeldMark[]; asOfMs: number }> {
    const ids = [...new Set(positions.map(position => ibkrContractId(position.instrument)!))];
    const rates = ids.length === 0 ? [] : await broker.rates(ids);
    const marks: HeldMark[] = [];
    let cents = 0, asOfMs = Infinity;
    for (const position of positions) {
      const rate = rates.find(item => item.instrumentId === ibkrContractId(position.instrument));
      const at = Date.parse(rate?.date ?? '');
      if (!rate || position.units === null || !(clock.now() - at >= 0 && clock.now() - at <= quoteMaxAgeMs)) throw new NotSentError('A held stock has no current price, so the open cap cannot be checked');
      const price = rate.lastExecution ?? (rate.ask + rate.bid) / 2;
      const valueCents = Math.round(position.units * price * 100);
      marks.push({ positionId: position.positionId, instrument: position.instrument!, units: position.units, price, valueCents });
      cents += valueCents;
      asOfMs = Math.min(asOfMs, at);
    }
    return { cents, marks, asOfMs };
  }

  // The last check before a buy is written. The costs read here are judged again, since they may differ from the
  // ones the guard saw, and the same charges with the value come out of the cash held, so it never borrows.
  async function open(order: OpenOrder, requestId: string, beforeWrite?: (orderId?: number) => void) {
    const checked = await beforeWriting(async () => {
      if (await currencyOf(order.instrument) !== 'USD') throw new NotSentError(NOT_DOLLARS);
      const quote = await broker.quoteCosts!(order) as DatedCostQuote;
      const refused = judge(order, notionalCents(order.units, order.limitRate), quote);
      if (refused !== null) throw new NotSentError(refused);
      const cost = Math.ceil((order.units * order.limitRate + quote.charges.reduce((sum, charge) => sum + charge.amount, 0)) * 100 - 1e-9);
      const funds = await broker.reading();
      const { cashCents, cashError, shortfall, cashAsOfMs, positions, venuePositions, heldOrders } = funds;
      if (cashError !== null || shortfall !== null) throw new NotSentError((cashError ?? shortfall)!);
      // Buying into a short would close someone else's position, and the bracket's sales would open a new one.
      const holdings = venuePositions.filter(item => item.conId === ibkrContractId(order.instrument));
      if (holdings.length > 1 || (holdings[0]?.pos ?? 0) < 0) throw new NotSentError('The account is short this stock or reports it twice, so it is not bought');
      if (!(cost <= cashCents)) throw new NotSentError('The buy and its charges are more than the cash held; the engine does not borrow');
      const held = await heldNow(positions);
      if (held.cents + heldOrders.reduce((sum, item) => sum + item.cents, 0) + cost > maxOpenCents) throw new NotSentError(`The buy would bring the book over its US$${(maxOpenCents / 100).toFixed(2)} open cap`);
      return { funds, marks: held.marks, asOfMs: Math.min(quote.asOfMs, cashAsOfMs ?? quote.asOfMs, held.asOfMs) };
    });
    // The quotes must still be fresh at the moment of the write, after every paced read the broker makes.
    const fresh = (orderId?: number) => {
      if (clock.now() - checked.asOfMs > quoteMaxAgeMs) throw new NotSentError('The quotes this buy was judged on are too old to send it');
      // The caller's guard runs synchronously, so these marks are only ever read for this buy.
      marked(checked.marks);
      try { beforeWrite?.(orderId); } finally { marked(null); }
    };
    try { return await broker.open(order, requestId, fresh, checked.funds); } catch (error) {
      // The broker reports a failure after dispatch as unconfirmed; anything else stopped it before.
      if (error instanceof BrokerUnconfirmedError) throw error;
      throw error instanceof NotSentError ? error : new NotSentError(error instanceof Error ? error.message : 'IBKR could not be read');
    }
  }

  return Object.freeze({ ...broker, eligibility, open });
}

export interface IbkrLiveLoopOptions extends Pick<IbkrPaperLoopOptions, 'dataDir' | 'gateway' | 'account' | 'clientId' | 'clock' | 'stocks' | 'tickIntervalMs' | 'reconcileIntervalMs' |
  'refreshMetadataIntervalMs' | 'schedule' | 'maxOrderCents' | 'buyGates' | 'orderFlow' | 'supervisor' | 'readGbpUsdRate' | 'additionalHaltFiles' | 'runLivePlanner' | 'plannerConfig' | 'llmConfig'> {
  // Without it the engine places, changes and cancels nothing.
  armRealOrders?: boolean;
  // A UK ISA: cash in pounds, only what has settled, and no margin.
  isa?: boolean;
  riskConfigPath?: string;
  signedStrategies?: TradingServiceOptions['signedStrategies'];
  plannerConfigPath?: string;
  liveBuySource?: NonNullable<TradingServiceOptions['real']>['liveBuySource'];
  // The port that holds the one-live-IBKR-engine lock; only a test names another.
  machineLockPort?: number;
}

// The loaded limits are shared with the guard and shown on the dashboard, so nothing may change them.
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

// How the shared loop is set up as the live engine, and the port of its lock. It builds nothing: whoever
// builds a loop from it holds that lock first.
export function ibkrLiveEngine(options: IbkrLiveLoopOptions) {
  if (!isGatewayStandIn(options.gateway)) throw new NotSentError('No live IBKR connection is wired yet; the live engine runs only over a stand-in Gateway');
  const armed = options.armRealOrders === true;
  const signedStrategies = options.signedStrategies;
  // Read once: the options may change while the lock is awaited, and approvals stay with the identity started.
  const { account, clientId, dataDir } = options;
  const clock = options.clock ?? systemClock;
  const isa = options.isa === true;
  const session = createLiveSession(account);
  const { risk, real } = deepFreeze(loadRealRiskConfig(options.riskConfigPath ?? IBKR_LIVE_DEFAULTS.riskConfigPath));
  const quoteMaxAgeMs = risk.quoteMaxAgeSeconds * 1000;
  const schedule = options.schedule ?? loadScheduleConfig(DEFAULT_REAL_SCHEDULE_CONFIG_PATH);
  const liveBuySource = options.liveBuySource ?? 'signed-strategy';
  const plannerConfig = liveBuySource === 'approved-plan' ? options.plannerConfig ?? loadPlannerConfig(options.plannerConfigPath ?? DEFAULT_PLANNER_CONFIG_PATH)
    : { ...loadPlannerConfig(options.plannerConfigPath ?? DEFAULT_PLANNER_CONFIG_PATH), mode: 'jev-only' as const };
  const loop: IbkrPaperLoopOptions = {
    dataDir, gateway: armed ? options.gateway : holdWrites(options.gateway), account, clientId,
    baseCurrency: isa ? 'GBP' : 'USD', protection: 'verified', clock: options.clock, riskConfig: risk, plannerConfig, schedule,
    llmConfig: liveBuySource === 'approved-plan' ? options.llmConfig : undefined,
    runLivePlanner: liveBuySource === 'approved-plan' ? options.runLivePlanner : undefined,
    stocks: options.stocks, tickIntervalMs: options.tickIntervalMs, reconcileIntervalMs: options.reconcileIntervalMs,
    refreshMetadataIntervalMs: options.refreshMetadataIntervalMs, maxOrderCents: options.maxOrderCents, buyGates: options.buyGates,
    orderFlow: options.orderFlow, supervisor: options.supervisor, additionalHaltFiles: options.additionalHaltFiles, readGbpUsdRate: options.readGbpUsdRate,
  };
  const engine: IbkrLoopEngine = {
    owner: IBKR_LIVE_DEFAULTS.owner,
    session,
    stores: ['real.sqlite'],
    broker: { venueAccount: 'real', isa, quoteMaxAgeMs },
    serve: ({ broker, keep, path }) => {
      const store = keep(openRealStore(path('real.sqlite')));
      // An approval is for one account and mode, and lookups, exits and the order pause know only the orders
      // of one API client, so the folder stays with the first of each it was started for.
      const bound = `${account} ${isa ? 'isa' : 'margin'} client ${clientId}`;
      const saved = store.getState('ibkr.account');
      if (saved === null) store.setState('ibkr.account', bound);
      else if (saved !== bound) throw new Error(`${dataDir} belongs to the engine for account ${saved}; use another data folder`);
      const judge = (order: OpenOrder, costCents: number, quote: CostQuote): string | null => {
        // Only dollar stocks reach this, so no stamp duty is owed by law.
        const verdict = judgeCosts(quote, order.symbol, costCents, real, { uk: 0, us: 0 }, IBKR_GUARD_VENUE.name);
        store.recordCosts({ at: new Date(clock.now()).toISOString(), symbol: order.symbol, instrument: order.instrument, costCents, spreadBps: verdict.spreadBps, totalBps: verdict.totalBps,
          verdict: verdict.reason ?? 'within limits', answer: quote });
        return verdict.reason;
      };
      let atWrite: readonly HeldMark[] | null = null;
      return {
        signedStrategies,
        broker: dollarsOnly(broker, clock, quoteMaxAgeMs, real.maxOpenCents, judge, marks => { atWrite = marks; }),
        real: { limits: real, store, ordersArmed: armed, liveBuySource, venue: Object.freeze({ ...IBKR_GUARD_VENUE, markMaxAgeMs: quoteMaxAgeMs, heldAtWrite: () => atWrite }) },
      };
    },
  };
  return { loop, engine, limits: real, ordersArmed: armed, isa, lockPort: options.machineLockPort ?? IBKR_LIVE_DEFAULTS.lockPort };
}

// What a launcher gets: the trading service, whose every order passes the guard, and no broker to order through.
export async function createIbkrLiveLoop(options: IbkrLiveLoopOptions) {
  const { loop, engine, limits, ordersArmed, isa, lockPort } = ibkrLiveEngine(options);
  const machine = await acquireMachineLock(lockPort, 'A live IBKR engine');
  try {
    const { owner, service, close: closeLoop } = createIbkrLoop(loop, engine);
    const close = async () => {
      try { await closeLoop(); } finally { machine.release(); }
    };
    return Object.freeze({ owner, service, limits, ordersArmed, isa, close });
  } catch (error) {
    machine.release();
    throw error;
  }
}
