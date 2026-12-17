// What Saxo UK OpenAPI offers as this adapter drives it, and its SIM defaults and cost model.
import { instrumentKey, parseInstrumentKey } from '../../adapter.ts';
import type { BrokerAdapter, InstrumentKey, VenueCapabilities, VenueCostModel } from '../../adapter.ts';

export const SAXO = 'saxo';

export const SAXO_ENVIRONMENTS = ['sim', 'live'] as const;
export type SaxoEnvironment = typeof SAXO_ENVIRONMENTS[number];

export const SAXO_AUTH_ORIGIN: Readonly<Record<SaxoEnvironment, string>> = Object.freeze({
  sim: 'https://sim.logonvalidation.net',
  live: 'https://live.logonvalidation.net',
});

export const SAXO_ACCOUNT_MODES = ['isa', 'general'] as const;
export type SaxoAccountMode = typeof SAXO_ACCOUNT_MODES[number];

// Isolated store defaults for Saxo Sim: separate data folder, dashboard port, and store stamp.
export const SAXO_SIM_DEFAULTS = Object.freeze({
  dataDir: 'data-saxo-sim',
  port: 3004,
  owner: 'saxo-sim' as const,
});

// Isolated defaults for Saxo UK Live: separate data folder, dashboard port, computer lock port, and store stamps.
export const SAXO_LIVE_DEFAULTS = Object.freeze({
  dataDir: 'data-saxo-live',
  port: 3005,
  lockPort: 47305,
  owner: 'saxo-live' as const,
  recordedOwner: 'saxo-live-recorded' as const,
  riskConfig: 'config/risk-saxo-live.json',
  scheduleConfig: 'config/schedule-saxo-live.json',
  accountMode: 'isa' as SaxoAccountMode,
});

// Saxo's instrument ids are positive integer Uics, so saxo:211 names Stock Uic 211.
export function saxoKey(uic: number): InstrumentKey {
  if (!Number.isSafeInteger(uic) || uic <= 0) throw new TypeError('Invalid Saxo Uic');
  return instrumentKey(SAXO, uic);
}

export function saxoUic(key: InstrumentKey | null): number | null {
  const parsed = parseInstrumentKey(key);
  if (!parsed || parsed.venue !== SAXO || !/^[1-9]\d{0,15}$/.test(parsed.native)) return null;
  const uic = Number(parsed.native);
  return Number.isSafeInteger(uic) ? uic : null;
}

// Saxo OpenAPI service groups, each carrying a 120 requests/minute rolling budget.
export const SAXO_SERVICE_GROUPS = ['trade', 'port', 'ref', 'chart', 'dm', 'cs'] as const;
export type SaxoServiceGroup = typeof SAXO_SERVICE_GROUPS[number];

export const SAXO_GROUP_LIMIT_PER_MIN = 120;
export const SAXO_ORDER_LIMIT_PER_SEC = 1;
export const SAXO_HISTORY_BAR_CAP = 1200;

export const SAXO_CAPABILITIES: VenueCapabilities = Object.freeze({
  assetClasses: Object.freeze(['stock'] as const),
  supportsShort: false,
  supportsLeverage: false,
  supportsFractional: false,
  minOrderCents: null,
  orderTypes: Object.freeze(['limit-ioc'] as const),
  attachedStops: true,
  historyBarCap: SAXO_HISTORY_BAR_CAP,
  rateBudgets: Object.freeze({ trading: SAXO_GROUP_LIMIT_PER_MIN, data: SAXO_GROUP_LIMIT_PER_MIN, costs: SAXO_GROUP_LIMIT_PER_MIN }),
  account: 'paper',
});

export const SAXO_LIVE_CAPABILITIES: VenueCapabilities = Object.freeze({
  ...SAXO_CAPABILITIES,
  account: 'real',
});

// UK Classic / ISA costs: 0.08% commission (min 0.01), 0.60% FX on US buys from GBP,
// 0.50% UK stamp duty on LSE buys, zero overnight financing on cash shares. Live spreads
// depend on the instrument quote, so spreadBps stays null until prechecked.
export const SAXO_COSTS: VenueCostModel = Object.freeze({
  markets: Object.freeze({
    us: Object.freeze({ commissionCentsPerOrder: null, spreadBps: null, statutoryBuyTaxBps: 0, fxSpreadBps: 60, overnightFinancingBpsPerDay: 0, weekendMultiplier: 1 }),
    uk: Object.freeze({ commissionCentsPerOrder: null, spreadBps: null, statutoryBuyTaxBps: 50, fxSpreadBps: 0, overnightFinancingBpsPerDay: 0, weekendMultiplier: 1 }),
  }),
});

export const SAXO_GENERAL_COSTS: VenueCostModel = Object.freeze({
  markets: Object.freeze({
    us: Object.freeze({ commissionCentsPerOrder: null, spreadBps: null, statutoryBuyTaxBps: 0, fxSpreadBps: 0, overnightFinancingBpsPerDay: 0, weekendMultiplier: 1 }),
    uk: Object.freeze({ commissionCentsPerOrder: null, spreadBps: null, statutoryBuyTaxBps: 50, fxSpreadBps: 60, overnightFinancingBpsPerDay: 0, weekendMultiplier: 1 }),
  }),
});

export function saxoCostsFor(accountMode: SaxoAccountMode = 'isa'): VenueCostModel {
  return accountMode === 'general' ? SAXO_GENERAL_COSTS : SAXO_COSTS;
}

export const SAXO_VENUE: Pick<BrokerAdapter<number>, 'venue' | 'capabilities' | 'costs' | 'key' | 'native'> = Object.freeze({
  venue: SAXO,
  capabilities: SAXO_CAPABILITIES,
  costs: SAXO_COSTS,
  key: saxoKey,
  native: saxoUic,
});

export function saxoVenue(environment: SaxoEnvironment = 'sim', accountMode: SaxoAccountMode = 'isa'): typeof SAXO_VENUE {
  return environment === 'live'
    ? Object.freeze({ ...SAXO_VENUE, capabilities: SAXO_LIVE_CAPABILITIES, costs: saxoCostsFor(accountMode) })
    : SAXO_VENUE;
}
