import type { CheckInputs, Proposal } from './engine.ts';
import { NOW, inputs, etoro } from './test-inputs.ts';

export const SEED = 20261204;
const DAY_MS = 86_400_000;

// Inputs for the case's own London day, so each case starts with no orders approved that day.
function dayInputs(day: number): { now: Date; input: CheckInputs } {
  const now = new Date(NOW.getTime() + day * DAY_MS);
  const input = inputs();
  input.plan!.date = now.toISOString().slice(0, 10);
  input.stock.quote!.at = new Date(now.getTime() - 5_000).toISOString();
  input.account.at = new Date(now.getTime() - 20_000).toISOString();
  input.stock.chartScreenedAt = new Date(now.getTime() - 120_000).toISOString();
  return { now, input };
}

export const pick = <T>(next: () => number, items: readonly T[]) => items[Math.floor(next() * items.length)];
export const between = (next: () => number, low: number, high: number) => low + Math.floor(next() * (high - low + 1));

// A price with 0 to 4 decimal places, as eToro quotes US and UK stocks.
function price(next: () => number) {
  const places = between(next, 0, 4);
  const whole = pick(next, [1, 5, 18, 95, 280, 410, 1200, 4500]);
  return Number((whole * (0.5 + next())).toFixed(places)) || 1;
}

// A random account, stock and proposal across the shapes real ones take and their edges: tiny and
// large accounts, no cash, many holdings, sizes from one cent to twice the equity, limits inside and
// outside the band, whole-unit stocks, low unit maximums, and drawdowns from none to past the halt.
export function randomCase(next: () => number, day: number) {
  const { now, input } = dayInputs(day);
  const equity = pick(next, [1, 20, 1_000, 99_999, 10_000_000, 25_000_000, 500_000_000, between(next, 1, 50_000_000)]);
  input.account.equityCents = equity;
  input.account.cashCents = pick(next, [0, 1, Math.floor(equity * next()), equity, equity * 2]);
  const holdings = between(next, 0, 9);
  input.account.positions = Array.from({ length: holdings }, (_, i) => ({ positionId: 900 + i, instrument: etoro(2000 + i), symbol: `H${i}`, valueCents: Math.floor(equity * next() * 0.2) }));
  input.pending = Array.from({ length: between(next, 0, 2) }, (_, i) => ({ instrument: etoro(3000 + i), notionalCents: Math.floor(equity * next() * 0.1), orderId: null }));
  // A third of cases are London stocks quoted in pence, at a pound worth US$1.05 to US$1.45.
  const uk = next() < 0.3;
  input.plan!.market = uk ? 'uk' : 'us';
  input.stock.usdPerQuoteUnit = uk ? Number((0.0105 + next() * 0.004).toFixed(6)) : 1;
  const limitRate = price(next);
  const spread = next() < 0.8 ? 0.94 + next() * 0.12 : 0.85 + next() * 0.3;
  input.stock.quote!.ask = Number((limitRate * spread).toFixed(between(next, 2, 4))) || limitRate;
  input.stock.eligibility = { instrument: input.stock.instrument, minimumCents: pick(next, [0, 1000, 5000]), maxUnits: pick(next, [0.5, 1, 10, 10_000]), fractionalUnits: next() < 0.7 };
  const symbol = uk ? 'VOD.L' : 'AAPL';
  input.plan!.ratings[symbol] = 'Buy';
  const proposal: Proposal = { side: 'buy', symbol, instrument: etoro(next() < 0.1 ? 2000 : 1001), limitRate,
    notionalCents: pick(next, [1, 999, 1000, between(next, 1, equity * 2), Math.floor(equity / 20), Math.floor(equity / 20) + 1, equity]) || 1 };
  forStock(input, proposal);
  const peak = Math.floor(equity * (1 + next() * 0.12)) || 1;
  return { now, input, proposal, peak, uk };
}

// Names the proposal's stock on every market input, as the data part reads them for that stock.
export function forStock(input: CheckInputs, proposal: Proposal) {
  input.stock.symbol = proposal.symbol;
  input.stock.instrument = proposal.instrument;
  input.stock.quote!.instrument = proposal.instrument;
  input.stock.eligibility!.instrument = proposal.instrument;
}

// What an approved order costs in US cents, worked out from its own units, limit and the quote's
// dollar rate, apart from the engine: units have 6 decimal places, prices 4 and rates 10, so the
// product is cents x 10^18. Returned rounded down and up.
export function independentCost(order: { units: number; limitRate: number }, usdPerQuoteUnit: number) {
  const product = BigInt(Math.round(order.units * 1e6)) * BigInt(Math.round(order.limitRate * 1e4)) * BigInt(Math.round(usdPerQuoteUnit * 1e10));
  const scale = 10n ** 18n;
  return { floor: product / scale, ceil: (product + scale - 1n) / scale };
}
export const pendingSum = (input: CheckInputs) => input.pending.reduce((sum, item) => sum + item.notionalCents, 0);
