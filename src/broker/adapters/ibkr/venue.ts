import { instrumentKey, parseInstrumentKey } from '../../adapter.ts';
import type { InstrumentKey, VenueCapabilities, VenueCostModel } from '../../adapter.ts';

export const IBKR = 'ibkr';

export function ibkrKey(contractId: number): InstrumentKey {
  if (!Number.isSafeInteger(contractId) || contractId <= 0) throw new TypeError('Invalid IBKR contract id');
  return instrumentKey(IBKR, contractId);
}

export function ibkrContractId(key: InstrumentKey | null): number | null {
  const parsed = parseInstrumentKey(key);
  if (!parsed || parsed.venue !== IBKR || !/^[1-9]\d*$/.test(parsed.native)) return null;
  const id = Number(parsed.native);
  return Number.isSafeInteger(id) ? id : null;
}

// IOC bracket protection has not been established, so the engine must refuse this venue.
export const IBKR_CAPABILITIES: VenueCapabilities = Object.freeze({
  assetClasses: Object.freeze(['stock'] as const),
  supportsShort: false,
  supportsLeverage: false,
  supportsFractional: false,
  minOrderCents: null,
  orderTypes: Object.freeze([]),
  attachedStops: false,
  historyBarCap: 0,
  rateBudgets: Object.freeze({ trading: 0, data: 0 }),
  account: 'paper',
});

// Tiered commissions and the spread depend on the instrument and execution, so remain unknown.
export const IBKR_COSTS: VenueCostModel = Object.freeze({
  markets: Object.freeze({
    us: Object.freeze({ commissionCentsPerOrder: null, spreadBps: null, statutoryBuyTaxBps: 0, fxSpreadBps: 3, overnightFinancingBpsPerDay: 0, weekendMultiplier: 1 }),
    uk: Object.freeze({ commissionCentsPerOrder: null, spreadBps: null, statutoryBuyTaxBps: 50, fxSpreadBps: 3, overnightFinancingBpsPerDay: 0, weekendMultiplier: 1 }),
  }),
});
