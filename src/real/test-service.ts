// A Real trading service for the Real engine's tests: its own scratch stores, the committed
// config/risk-real.json, and a stand-in eToro Real broker that records every close, cancel and stop
// edit. Answers are shaped as the eToro adapter returns them for Vodafone (instrument 7078).
import { join } from 'node:path';
import type { BrokerAdapter, InstrumentKey, OpenState } from '../broker/adapter.ts';
import { etoroKey, etoroVenue } from '../broker/adapters/etoro/venue.ts';
import { NotSentError } from '../broker/errors.ts';
import { openJevStore } from '../jev/store.ts';
import { createTradingService, type TradingServiceOptions } from '../loop/service.ts';
import { openLoopStore } from '../loop/store.ts';
import { openMarketStore } from '../market/store.ts';
import { openJournal, type Journal } from '../orders/journal.ts';
import { DEFAULT_PLANNER_CONFIG_PATH, loadPlannerConfig } from '../planner/config.ts';
import { openPlannerStore } from '../planner/store.ts';
import { openRiskStore } from '../risk/store.ts';
import { DEFAULT_REAL_CONFIG_PATH, loadRealRiskConfig } from './config.ts';
import { openRealStore } from './store.ts';

export const VOD = etoroKey(7078);
// Monday 7 December 2026, 10:00 in London: the London session is open.
export const LONDON_OPEN = Date.parse('2026-12-07T10:00:00.000Z');

export interface StubState {
  nowMs: number;
  positions: { positionId: number; instrument: InstrumentKey | null }[];
  touched: number[];
  cancelled: number[];
  // Each close request as the broker received it.
  closes?: { positionId: number; instrument: InstrumentKey }[];
  // Units every listed holding has, and Vodafone's last price in pence; 10 and 68.1 when not set.
  units?: number;
  price?: number;
  // What eToro's open lookup answers; unknown when not set.
  openLookup?: OpenState;
}

// Pence to dollars at the stand-in's pound of US$1.27, as eToro's fill reports it for a London stock.
export const PENCE_RATE = 0.0127;

// Opens each position in the journal through its own submit and reconcile, as the engine's buys
// would, filled at 68.2 pence a share with no fees, so the book's cost basis is known.
export async function journalOwned(journal: Journal, owned: { positionId: number; instrument: InstrumentKey }[], units = 10) {
  for (const [i, item] of owned.entries()) {
    const orderId = 13_900_000 + i;
    await journal.submitOpen({ open: async () => ({ orderId }) }, { symbol: 'VOD.L', instrument: item.instrument, units, limitRate: 68.2, stopLossRate: 64, takeProfitRate: 74 });
    await journal.reconcile({
      lookupOpen: async () => ({ state: 'filled', orderId, positionId: item.positionId,
        fill: { price: 68.2, units, at: new Date(LONDON_OPEN).toISOString(), conversionRate: PENCE_RATE, feesUsd: 0 } }),
      lookupClose: async () => ({ state: 'pending' }),
      portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [] }),
      closedPositions: async () => [],
    });
  }
}

export function realStub(state: StubState): BrokerAdapter {
  return {
    ...etoroVenue('real'),
    async portfolio() {
      return { cashCents: 500_000, heldOrders: [], positions: state.positions.map(p => ({ ...p, units: state.units ?? 10, openRate: 68, stopLossRate: 64, takeProfitRate: 74 })) };
    },
    async eligibility(symbols) {
      return symbols.map(symbol => ({ symbol, instrument: VOD, canOpen: true, canClose: true, allowOpenPosition: true, allowEntryOrders: true,
        fractionalUnits: true, maxUnits: 10000, minimumCents: 1000, allowedOrderQuantityType: 'All', unitsQuantityType: 'Fractional' }));
    },
    async open() { throw new NotSentError('no buys through this stand-in'); },
    async lookupOpen() { return state.openLookup ?? { state: 'unknown' }; },
    async close(positionId, instrument, _requestId, guard) { guard?.(); state.touched.push(positionId); state.closes?.push({ positionId, instrument }); return { orderId: 9900 + state.touched.length }; },
    async lookupClose() { return { state: 'pending' }; },
    async closedPositions() { return []; },
    async cancel(orderId, _requestId, guard) { guard?.(); state.cancelled.push(orderId); return { accepted: true }; },
    async editStops(positionId) { state.touched.push(positionId); return { accepted: true }; },
    async quoteCosts() { return { charges: [] }; },
    async search() { return [{ instrumentId: 7078, symbol: 'VOD.L', displayName: 'Vodafone', exchangeId: 7, isCurrentlyTradable: true, currentRate: 68 }]; },
    async instruments() { return [{ instrumentId: 7078, symbol: 'VOD.L' }]; },
    async rates() {
      const price = state.price ?? 68.1;
      return [{ instrumentId: 7078, ask: price + 0.1, bid: price - 0.1, lastExecution: price, date: new Date(state.nowMs - 5_000).toISOString() }];
    },
    async candles() { return { bars: [], rejected: 0 }; },
  };
}

// Opens every store in dir, passing each to keep so the caller closes it, and builds a Real service
// on them; the journal is opened first so a test can fill it before the service reads it. The
// service is armed to send orders unless armed is false.
export function openRealService(dir: string, keep: <T extends { close(): void }>(item: T) => T, state: StubState, extra: Partial<TradingServiceOptions> = {}, armed = true) {
  const { risk, real } = loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH);
  const journal = keep(openJournal(join(dir, 'orders.sqlite'), () => new Date(state.nowMs)));
  const riskStore = keep(openRiskStore(join(dir, 'risk.sqlite')));
  const realStore = keep(openRealStore(join(dir, 'real.sqlite')));
  const loopStore = keep(openLoopStore(join(dir, 'loop.sqlite')));
  const build = (liveBuySource?: "approved-plan") => createTradingService({
    broker: realStub(state), journal, riskStore, loopStore,
    marketStore: keep(openMarketStore(join(dir, 'market.sqlite'))), jevStore: keep(openJevStore(join(dir, 'jev.sqlite'))), plannerStore: keep(openPlannerStore(join(dir, 'planner.sqlite'))),
    riskConfig: risk, plannerConfig: { ...loadPlannerConfig(DEFAULT_PLANNER_CONFIG_PATH), mode: 'jev-only' as const },
    finnhub: null, edgar: null, jevScreener: null, stocks: [{ symbol: 'VOD.L', market: 'UK' }], haltFile: join(dir, 'HALT'),
    clock: { now: () => state.nowMs, sleep: async () => {} }, tickIntervalMs: 60_000, reconcileIntervalMs: 60_000, readGbpUsdRate: async () => 1.27,
    real: { limits: real, store: realStore, ordersArmed: armed, liveBuySource },
    ...extra,
  });
  return { journal, riskStore, realStore, loopStore, real, build };
}
