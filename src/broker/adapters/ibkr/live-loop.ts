// The live IBKR engine: the shared loop over IBKR's adapter, held to the Real limits of config/risk-real.json
// and the Real guard, with its own data folder, engine lock and computer-wide lock. It sends nothing until
// started armed. No live connection is wired yet, so it starts only over a stand-in Gateway.

import { acquireMachineLock } from '../../../loop/runtime.ts';
import { DEFAULT_PLANNER_CONFIG_PATH, loadPlannerConfig } from '../../../planner/config.ts';
import { DEFAULT_REAL_CONFIG_PATH, loadRealRiskConfig } from '../../../real/config.ts';
import type { GuardVenue } from '../../../real/guard.ts';
import { openRealStore } from '../../../real/store.ts';
import { DEFAULT_REAL_SCHEDULE_CONFIG_PATH, loadScheduleConfig } from '../../../schedule/config.ts';
import type { IntentState } from '../../../orders/journal.ts';
import { NotSentError } from '../../errors.ts';
import type { Eligibility, InstrumentKey, OpenOrder } from '../../adapter.ts';
import type { IbGateway } from './gateway.ts';
import { isGatewayStandIn, preserveStandIn } from './gateway-stand-in.ts';
import { createIbkrLoop } from './paper-loop.ts';
import type { IbkrLoopBroker, IbkrPaperLoopOptions } from './paper-loop.ts';
import { createLiveSession } from './paper-session.ts';
import { ibkrContractId } from './venue.ts';

export const IBKR_LIVE_DEFAULTS = Object.freeze({
  dataDir: 'data-ibkr-real',
  port: 3003,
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
function dollarsOnly(broker: IbkrLoopBroker): IbkrLoopBroker {
  const currencyOf = async (instrument: InstrumentKey): Promise<unknown> => {
    const conId = ibkrContractId(instrument);
    return conId === null ? null : (await broker.instruments([conId]))[0]?.currency ?? null;
  };
  const NOT_DOLLARS = 'The live IBKR engine buys only dollar stocks: it cannot value a fill in another currency';

  async function eligibility(symbols: readonly string[]): Promise<Eligibility[]> {
    const rows = await broker.eligibility(symbols);
    return Promise.all(rows.map(async row => row.instrument !== null && await currencyOf(row.instrument) === 'USD'
      ? row : { ...row, canOpen: false, allowOpenPosition: false, allowEntryOrders: false }));
  }

  // The last check before a buy is written: its value and every charge on it come out of the cash held, so it
  // never borrows. The risk gates size a buy to the cash, without the charges.
  async function open(order: OpenOrder, requestId: string, beforeWrite?: (orderId?: number) => void) {
    if (await currencyOf(order.instrument) !== 'USD') throw new NotSentError(NOT_DOLLARS);
    const { charges } = await broker.quoteCosts!(order);
    const cost = Math.ceil((order.units * order.limitRate + charges.reduce((sum, charge) => sum + charge.amount, 0)) * 100 - 1e-9);
    const { cashCents } = await broker.reading();
    if (!(cost <= cashCents)) throw new NotSentError('The buy and its charges are more than the cash held; the engine does not borrow');
    return broker.open(order, requestId, beforeWrite);
  }

  // A sale of more shares than IBKR says the account holds would open a short. It is refused before the lot's
  // stop and target are cancelled.
  async function close(...args: Parameters<IbkrLoopBroker['close']>) {
    const [, instrument] = args;
    const conId = ibkrContractId(instrument);
    const { positions, venuePositions } = await broker.reading();
    const own = positions.filter(item => item.instrument === instrument).reduce((sum, item) => sum + item.units!, 0);
    const held = venuePositions.filter(item => item.conId === conId).reduce((sum, item) => sum + item.pos, 0);
    if (!(held >= own)) throw new NotSentError(`IBKR holds ${held} shares, fewer than the ${own} this engine bought; nothing is sold`);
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

export async function createIbkrLiveLoop(options: IbkrLiveLoopOptions) {
  if (!isGatewayStandIn(options.gateway)) throw new NotSentError('No live IBKR connection is wired yet; the live engine runs only over a stand-in Gateway');
  const armed = options.armRealOrders === true;
  const isa = options.isa === true;
  const session = createLiveSession(options.account);
  const { risk, real } = loadRealRiskConfig(options.riskConfigPath ?? DEFAULT_REAL_CONFIG_PATH);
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
      broker: { venueAccount: 'real', isa },
      serve: ({ broker, keep, path }) => ({
        broker: dollarsOnly(broker),
        real: { limits: real, store: keep(openRealStore(path('real.sqlite'))), ordersArmed: armed, venue: IBKR_GUARD_VENUE },
      }),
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
