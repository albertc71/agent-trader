// What eToro offers as this adapter drives it, and what a round trip costs there.
import { instrumentKey, parseInstrumentKey } from '../../adapter.ts';
import type { BrokerAdapter, InstrumentKey, VenueCapabilities, VenueCostModel } from '../../adapter.ts';
import type { Environment } from '../../../environment.ts';
import { DEFAULT_LIMITS } from './transport.ts';

export const ETORO = 'etoro';

// eToro's instrument ids are positive whole numbers, so etoro:1001 names instrument 1001.
export const etoroKey = (instrumentId: number): InstrumentKey => instrumentKey(ETORO, instrumentId);
export function etoroInstrumentId(key: InstrumentKey | null): number | null {
  const parsed = parseInstrumentKey(key);
  if (!parsed || parsed.venue !== ETORO || !/^[1-9]\d{0,15}$/.test(parsed.native)) return null;
  const id = Number(parsed.native);
  return Number.isSafeInteger(id) ? id : null;
}

export const ETORO_CAPABILITIES: VenueCapabilities = Object.freeze({
  // The adapter buys real shares only; eToro's other asset classes are not traded here.
  assetClasses: Object.freeze(['stock'] as const),
  // Shorts and leverage exist on eToro only as CFDs, which this adapter never opens.
  supportsShort: false,
  supportsLeverage: false,
  supportsFractional: true,
  // Each stock's eligibility names its own minimum; the Demo probe read US$10.00 for the watchlist.
  minOrderCents: null,
  orderTypes: Object.freeze(['limit-ioc'] as const),
  attachedStops: true,
  // Measured on Demo: one candles request returns at most 1,000 bars.
  historyBarCap: 1000,
  rateBudgets: Object.freeze({ ...DEFAULT_LIMITS }),
  // The Demo engine's allowlist in routes.ts holds Demo routes only.
  account: 'paper',
});

// The Real engine's venue: the same orders, sent on the Real account's routes.
export const ETORO_REAL_CAPABILITIES: VenueCapabilities = Object.freeze({ ...ETORO_CAPABILITIES, account: 'real' });

// For a UK-resident account, as this app's is: no commission on real, unleveraged shares, and the
// UK's 0.50% stamp duty reserve tax on London buys. No financing is charged on unleveraged shares.
// eToro's live spreads, and its conversion fee on pence-quoted stocks bought in dollars, have not
// been measured, so they stay null and any cost worked out from them is unknown.
export const ETORO_COSTS: VenueCostModel = Object.freeze({
  markets: Object.freeze({
    us: Object.freeze({ commissionCentsPerOrder: 0, spreadBps: null, statutoryBuyTaxBps: 0, fxSpreadBps: 0, overnightFinancingBpsPerDay: 0, weekendMultiplier: 1 }),
    uk: Object.freeze({ commissionCentsPerOrder: 0, spreadBps: null, statutoryBuyTaxBps: 50, fxSpreadBps: null, overnightFinancingBpsPerDay: 0, weekendMultiplier: 1 }),
  }),
});

// What every eToro adapter states about its venue, the one built on the API and stand-ins alike.
export const ETORO_VENUE: Pick<BrokerAdapter, 'venue' | 'capabilities' | 'costs' | 'key' | 'native'> = Object.freeze({
  venue: ETORO, capabilities: ETORO_CAPABILITIES, costs: ETORO_COSTS, key: etoroKey, native: etoroInstrumentId,
});

export function etoroVenue(environment: Environment): typeof ETORO_VENUE {
  return environment === 'real' ? Object.freeze({ ...ETORO_VENUE, capabilities: ETORO_REAL_CAPABILITIES }) : ETORO_VENUE;
}
