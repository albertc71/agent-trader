// The cost model of each venue a lab or research run may cost trades on, and the operator's
// assumptions for figures a venue has not measured. A second platform needs only an entry here.
import type { MarketCosts, VenueCostModel } from '../broker/adapter.ts';
import { ETORO, ETORO_COSTS } from '../broker/adapters/etoro/venue.ts';

export const VENUE_COSTS: Readonly<Record<string, VenueCostModel>> = Object.freeze({ [ETORO]: ETORO_COSTS });

export function costsFor(venue: string): VenueCostModel {
  const model = Object.hasOwn(VENUE_COSTS, venue) ? VENUE_COSTS[venue] : null;
  if (!model) throw new Error(`The lab knows no venue ${venue}; it knows ${Object.keys(VENUE_COSTS).join(', ')}`);
  return model;
}

// Each text is market.field=number, such as us.spreadBps=4.
export function parseAssumptions(texts: readonly string[]): Record<string, Partial<MarketCosts>> {
  const out: Record<string, Partial<MarketCosts>> = {};
  for (const text of texts) {
    const match = /^([a-z][a-z0-9-]*)\.([A-Za-z]+)=(\d+(\.\d+)?)$/.exec(text);
    if (!match) throw new Error(`--assume ${text} is not market.field=number`);
    out[match[1]] = { ...out[match[1]], [match[2]]: Number(match[3]) };
  }
  return out;
}
