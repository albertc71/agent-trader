// The live IBKR engine: the shared loop over IBKR's adapter, held to the limits of config/risk-ibkr-real.json
// and the Real guard, with its own data folder, engine lock and computer-wide lock. It sends nothing until
// started armed. No live connection is wired yet, so it starts only over a stand-in Gateway.

import { fileURLToPath } from 'node:url';
import { acquireMachineLock } from '../../../loop/runtime.ts';
import { DEFAULT_PLANNER_CONFIG_PATH, loadPlannerConfig } from '../../../planner/config.ts';
import { loadRealRiskConfig } from '../../../real/config.ts';
import { judgeCosts } from '../../../real/guard.ts';
import type { GuardVenue } from '../../../real/guard.ts';
import { openRealStore } from '../../../real/store.ts';
import { DEFAULT_REAL_SCHEDULE_CONFIG_PATH, loadScheduleConfig } from '../../../schedule/config.ts';
import type { IntentState } from '../../../orders/journal.ts';
import { BrokerUnconfirmedError, NotSentError } from '../../errors.ts';
import type { CostQuote, Eligibility, InstrumentKey, OpenOrder } from '../../adapter.ts';
import { systemClock } from '../../budget.ts';
import type { Clock } from '../../budget.ts';
import type { IbGateway } from './gateway.ts';
import { isGatewayStandIn, preserveStandIn } from './gateway-stand-in.ts';
import { createIbkrLoop } from './paper-loop.ts';
import type { IbkrLoopBroker, IbkrPaperLoopOptions } from './paper-loop.ts';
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
function dollarsOnly(broker: IbkrLoopBroker, clock: Clock, quoteMaxAgeMs: number, judge: (order: OpenOrder, costCents: number, quote: CostQuote) => string | null): IbkrLoopBroker {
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

  // The last check before a buy is written. The costs read here are judged again, since they may differ from the
  // ones the guard saw, and the same charges with the value come out of the cash held, so it never borrows.
  async function open(order: OpenOrder, requestId: string, beforeWrite?: (orderId?: number) => void) {
    const asOfMs = await beforeWriting(async () => {
      if (await currencyOf(order.instrument) !== 'USD') throw new NotSentError(NOT_DOLLARS);
      const quote = await broker.quoteCosts!(order) as DatedCostQuote;
      const refused = judge(order, Math.ceil(order.units * order.limitRate * 100 - 1e-9), quote);
      if (refused !== null) throw new NotSentError(refused);
      const cost = Math.ceil((order.units * order.limitRate + quote.charges.reduce((sum, charge) => sum + charge.amount, 0)) * 100 - 1e-9);
      const { cashCents, cashError, shortfall, cashAsOfMs } = await broker.reading();
      if (cashError !== null || shortfall !== null) throw new NotSentError((cashError ?? shortfall)!);
      if (!(cost <= cashCents)) throw new NotSentError('The buy and its charges are more than the cash held; the engine does not borrow');
      return Math.min(quote.asOfMs, cashAsOfMs ?? quote.asOfMs);
    });
    // The quotes must still be fresh at the moment of the write, after every paced read the broker makes.
    const fresh = (orderId?: number) => {
      if (clock.now() - asOfMs > quoteMaxAgeMs) throw new NotSentError('The quotes this buy was judged on are too old to send it');
      beforeWrite?.(orderId);
    };
    try { return await broker.open(order, requestId, fresh); } catch (error) {
      // The broker reports a failure after dispatch as unconfirmed; anything else stopped it before.
      if (error instanceof BrokerUnconfirmedError) throw error;
      throw error instanceof NotSentError ? error : new NotSentError(error instanceof Error ? error.message : 'IBKR could not be read');
    }
  }

  async function close(...args: Parameters<IbkrLoopBroker['close']>) {
    await beforeWriting(() => broker.reconcileNow());
    return broker.close(...args);
  }

  return Object.freeze({ ...broker, eligibility, open, close });
}

export interface IbkrLiveLoopOptions extends Pick<IbkrPaperLoopOptions, 'dataDir' | 'gateway' | 'account' | 'clientId' | 'clock' | 'stocks' | 'tickIntervalMs' | 'reconcileIntervalMs' |
  'refreshMetadataIntervalMs' | 'schedule' | 'maxOrderCents' | 'buyGates' | 'orderFlow' | 'supervisor' | 'readGbpUsdRate'> {
  // Without it the engine places, changes and cancels nothing.
  armRealOrders?: boolean;
  // A UK ISA: cash in pounds, only what has settled, and no margin.
  isa?: boolean;
  riskConfigPath?: string;
  // The port that holds the one-live-IBKR-engine lock; only a test names another.
  machineLockPort?: number;
}

// The whole engine, its raw broker and stores included, which write past the guard, the approvals and the
// journal. Only createIbkrLiveLoop and the checks' harness take it.
export async function assembleIbkrLiveLoop(options: IbkrLiveLoopOptions) {
  if (!isGatewayStandIn(options.gateway)) throw new NotSentError('No live IBKR connection is wired yet; the live engine runs only over a stand-in Gateway');
  const armed = options.armRealOrders === true;
  const clock = options.clock ?? systemClock;
  const isa = options.isa === true;
  const session = createLiveSession(options.account);
  const { risk, real } = loadRealRiskConfig(options.riskConfigPath ?? IBKR_LIVE_DEFAULTS.riskConfigPath);
  const schedule = options.schedule ?? loadScheduleConfig(DEFAULT_REAL_SCHEDULE_CONFIG_PATH);
  // No model is given to this engine: a live buy may come only from a signed strategy or an approved session
  // plan, and neither is wired to it, so its own loop only plans in code.
  const plannerConfig = { ...loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH), mode: 'jev-only' as const };
  const machine = await acquireMachineLock(options.machineLockPort ?? IBKR_LIVE_DEFAULTS.lockPort, 'A live IBKR engine');
  try {
    const loop = createIbkrLoop({
      dataDir: options.dataDir, gateway: armed ? options.gateway : holdWrites(options.gateway), account: options.account, clientId: options.clientId,
      baseCurrency: isa ? 'GBP' : 'USD', protection: 'verified', clock: options.clock, riskConfig: risk, plannerConfig, schedule,
      stocks: options.stocks, tickIntervalMs: options.tickIntervalMs, reconcileIntervalMs: options.reconcileIntervalMs,
      refreshMetadataIntervalMs: options.refreshMetadataIntervalMs, maxOrderCents: options.maxOrderCents, buyGates: options.buyGates,
      orderFlow: options.orderFlow, supervisor: options.supervisor, readGbpUsdRate: options.readGbpUsdRate,
    }, {
      owner: IBKR_LIVE_DEFAULTS.owner,
      session,
      stores: ['real.sqlite'],
      broker: { venueAccount: 'real', isa, quoteMaxAgeMs: risk.quoteMaxAgeSeconds * 1000 },
      serve: ({ broker, keep, path }) => {
        const store = keep(openRealStore(path('real.sqlite')));
        // An approval is for one account and mode, so the folder stays with the first it was started for.
        const bound = `${options.account} ${isa ? 'isa' : 'margin'}`;
        const saved = store.getState('ibkr.account');
        if (saved === null) store.setState('ibkr.account', bound);
        else if (saved !== bound) throw new Error(`${options.dataDir} belongs to the engine for account ${saved}; use another data folder`);
        const judge = (order: OpenOrder, costCents: number, quote: CostQuote): string | null => {
          // Only dollar stocks reach this, so no stamp duty is owed by law.
          const verdict = judgeCosts(quote, order.symbol, costCents, real, { uk: 0, us: 0 }, IBKR_GUARD_VENUE.name);
          store.recordCosts({ at: new Date(clock.now()).toISOString(), symbol: order.symbol, instrument: order.instrument, costCents, spreadBps: verdict.spreadBps, totalBps: verdict.totalBps,
            verdict: verdict.reason ?? 'within limits', answer: quote });
          return verdict.reason;
        };
        return {
          broker: dollarsOnly(broker, clock, risk.quoteMaxAgeSeconds * 1000, judge),
          real: { limits: real, store, ordersArmed: armed, venue: IBKR_GUARD_VENUE },
        };
      },
    });
    const close = async () => {
      try { await loop.close(); } finally { machine.release(); }
    };
    return Object.freeze({ ...loop, limits: real, ordersArmed: armed, isa, close });
  } catch (error) {
    machine.release();
    throw error;
  }
}

// What a launcher gets: the trading service, whose every order passes the guard, and no broker to order through.
export async function createIbkrLiveLoop(options: IbkrLiveLoopOptions) {
  const { owner, service, limits, ordersArmed, isa, close } = await assembleIbkrLiveLoop(options);
  return Object.freeze({ owner, service, limits, ordersArmed, isa, close });
}
