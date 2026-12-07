// The lab's one backtester. A strategy decides at a bar's close and trades at the next bar's open,
// long or flat, and every round trip pays the venue's costs. No strategy brings its own.
//
// Exits within a bar, in this order:
// 1. A held position the strategy decided to sell at the last close sells at this bar's open.
// 2. An open at or under the stop fills at the open, worse than the stop: the price gapped through it.
//    An open at or over the target fills at the open.
// 3. A bar whose low reaches the stop exits at the stop, even when its high also reached the target:
//    daily bars do not say which came first, so the lab assumes the worse.
// 4. A bar whose high reaches the target exits at the target.
// 5. The last bar of the range, or of a delisted stock, sells at its close.
// The bar a position opens on can exit by 3 or 4, since it opened at the open.

import { roundTripCostBps } from '../broker/adapter.ts';
import type { MarketCosts, VenueCostModel } from '../broker/adapter.ts';
import type { DailyBar, Security } from './data.ts';
import { signals } from './templates.ts';
import type { Params, Signals, TemplateKind } from './templates.ts';

export type ExitReason = 'signal' | 'time' | 'stop-gap' | 'target-gap' | 'stop' | 'target' | 'end' | 'delisted';

export interface Trade {
  symbol: string;
  entryDate: string;
  entryPrice: number;
  stop: number;
  target: number;
  exitDate: string;
  exitPrice: number;
  reason: ExitReason;
  bars: number;
  costBps: number;
  // After costs, as a fraction of the entry.
  netReturn: number;
}

export interface CostLegs {
  // Charged on the entry, in basis points: half the spread, a conversion and a commission, each
  // times the stress, and the statutory buy tax as written.
  buyBps: number;
  // Charged on the exit: the other half of the spread, a conversion and a commission, times stress.
  sellBps: number;
  financingBpsPerDay: number;
  weekendMultiplier: number;
}

export class UnknownCostError extends Error {}

// What one trade on `market` pays. A cost figure the venue has not measured may be supplied by the
// run as `assumed`, which the journal keeps beside the result; a measured figure cannot be replaced.
export function costLegs(model: VenueCostModel, market: string, notionalCents: number, stress: number, assumed: Partial<MarketCosts> = {}): CostLegs {
  const venue = Object.hasOwn(model.markets, market) ? model.markets[market] : null;
  if (!venue) throw new UnknownCostError(`The venue's cost model has no market ${market}`);
  for (const [field, value] of Object.entries(assumed)) {
    if (venue[field as keyof MarketCosts] !== null) throw new Error(`${market} ${field} is measured at ${venue[field as keyof MarketCosts]}; only an unmeasured figure can be assumed`);
    if (typeof value !== 'number' || !(value >= 0)) throw new Error(`The assumed ${market} ${field} must be a number of at least 0`);
  }
  const costs = { ...venue, ...assumed } as MarketCosts;
  const single = { markets: { [market]: costs } };
  const total = roundTripCostBps(single, market, { notionalCents, stress });
  if (total === null) throw new UnknownCostError(`The ${market} spread, conversion fee or commission is unmeasured; give an assumed figure for it`);
  const sellBps = (total - costs.statutoryBuyTaxBps) / 2;
  return { buyBps: total - sellBps, sellBps, financingBpsPerDay: costs.overnightFinancingBpsPerDay, weekendMultiplier: costs.weekendMultiplier };
}

const DAY_MS = 86_400_000;
const dayNumber = (date: string) => Date.parse(`${date}T00:00:00Z`) / DAY_MS;

// The nights between two session dates, and how many of them run into a Saturday or a Sunday.
export function nightsBetween(from: string, to: string): { nights: number; weekendNights: number } {
  const start = dayNumber(from), end = dayNumber(to);
  let weekendNights = 0;
  for (let d = start + 1; d <= end; d++) {
    const weekday = new Date(d * DAY_MS).getUTCDay();
    if (weekday === 0 || weekday === 6) weekendNights++;
  }
  return { nights: end - start, weekendNights };
}

export interface SleeveResult {
  // The stock's return on each date of its bars in the range, 0 while flat.
  returns: Map<string, number>;
  trades: Trade[];
}

export interface SimulateOptions {
  from: string;
  to: string;
  legs: CostLegs;
  delisted: boolean;
  cooldownLosses: number;
  cooldownBars: number;
  stopAtr: number;
  targetAtr: number;
  maxHoldBars: number;
}

// One stock under one strategy over the dates from..to. `bars` may start before `from`, so
// indicators are warm when the range starts, and must end at or before `to`.
export function simulate(symbol: string, bars: readonly DailyBar[], sig: Signals, o: SimulateOptions): SleeveResult {
  const returns = new Map<string, number>();
  const trades: Trade[] = [];
  let first = bars.findIndex(bar => bar.date >= o.from);
  let last = -1;
  for (let i = bars.length - 1; i >= 0; i--) if (bars[i].date <= o.to) { last = i; break; }
  if (first < 0 || last < first) return { returns, trades };
  const lastIsDelisting = o.delisted && last === bars.length - 1;
  let held: { entryIndex: number; entry: number; stop: number; target: number; heldDays: number; weekendNights: number } | null = null;
  let pendingExit: 'signal' | 'time' | null = null;
  let losses = 0;
  let blockedThrough = -1;
  for (let i = first; i <= last; i++) {
    const bar = bars[i];
    let dayReturn = 0;
    let enteredToday = false;
    // Only a decision made inside the range opens a position, so a range starts flat.
    if (!held && i > first && sig.entry[i - 1] && i > blockedThrough && sig.atr[i - 1] !== null) {
      const range = sig.atr[i - 1]!;
      held = { entryIndex: i, entry: bar.open, stop: bar.open - o.stopAtr * range, target: bar.open + o.targetAtr * range, heldDays: 0, weekendNights: 0 };
      enteredToday = true;
      pendingExit = null;
    }
    if (held) {
      if (!enteredToday) {
        const nights = nightsBetween(bars[i - 1].date, bar.date);
        held.heldDays += nights.nights;
        held.weekendNights += nights.weekendNights;
      }
      let exit: { price: number; reason: ExitReason } | null = null;
      if (!enteredToday && pendingExit) exit = { price: bar.open, reason: pendingExit };
      else if (!enteredToday && bar.open <= held.stop) exit = { price: bar.open, reason: 'stop-gap' };
      else if (!enteredToday && bar.open >= held.target) exit = { price: bar.open, reason: 'target-gap' };
      else if (bar.low <= held.stop) exit = { price: held.stop, reason: 'stop' };
      else if (bar.high >= held.target) exit = { price: held.target, reason: 'target' };
      else if (i === last) exit = { price: bar.close, reason: lastIsDelisting ? 'delisted' : 'end' };
      const from = enteredToday ? held.entry : bars[i - 1].close;
      const to = exit ? exit.price : bar.close;
      dayReturn = to / from - 1;
      if (enteredToday) dayReturn -= o.legs.buyBps / 10_000;
      if (exit) {
        const financingDays = held.heldDays - held.weekendNights + held.weekendNights * o.legs.weekendMultiplier;
        const exitCostBps = o.legs.sellBps + financingDays * o.legs.financingBpsPerDay;
        dayReturn -= exitCostBps / 10_000;
        const costBps = o.legs.buyBps + exitCostBps;
        const netReturn = exit.price / held.entry - 1 - costBps / 10_000;
        trades.push({ symbol, entryDate: bars[held.entryIndex].date, entryPrice: held.entry, stop: held.stop, target: held.target, exitDate: bar.date,
          exitPrice: exit.price, reason: exit.reason, bars: i - held.entryIndex + 1, costBps, netReturn });
        losses = netReturn < 0 ? losses + 1 : 0;
        if (o.cooldownLosses > 0 && losses >= o.cooldownLosses) {
          blockedThrough = i + o.cooldownBars;
          losses = 0;
        }
        held = null;
        pendingExit = null;
      } else {
        const heldBars = i - held.entryIndex + 1;
        pendingExit = sig.exit[i] ? 'signal' : heldBars >= o.maxHoldBars ? 'time' : null;
      }
    }
    returns.set(bar.date, dayReturn);
  }
  return { returns, trades };
}

export interface PortfolioResult {
  dates: string[];
  // The equal-weight mean of every listed stock's return on each date: each stock a sleeve of the
  // same size, earning nothing while flat.
  returns: number[];
  trades: Trade[];
}

export interface BacktestSpec {
  kind: TemplateKind;
  params: Params;
  from: string;
  to: string;
  legsFor: (market: string) => CostLegs;
}

// Bars up to `to` only, so nothing after the range can reach a signal inside it.
function barsThrough(bars: readonly DailyBar[], to: string): DailyBar[] {
  let end = bars.length;
  while (end > 0 && bars[end - 1].date > to) end--;
  return bars.slice(0, end);
}

export function backtest(securities: readonly Security[], spec: BacktestSpec, signalCache?: Map<string, Signals>): PortfolioResult {
  const byDate = new Map<string, { sum: number; count: number }>();
  const trades: Trade[] = [];
  for (const security of securities) {
    if (security.lastDate < spec.from || security.firstDate > spec.to) continue;
    const bars = barsThrough(security.bars, spec.to);
    const sig = signalCache?.get(security.symbol) ?? signals(spec.kind, spec.params, bars);
    const sleeve = simulate(security.symbol, bars, sig, {
      from: spec.from, to: spec.to, legs: spec.legsFor(security.market),
      delisted: security.delisted && security.lastDate <= spec.to,
      cooldownLosses: spec.params.cooldownLosses, cooldownBars: spec.params.cooldownBars,
      stopAtr: spec.params.stopAtr, targetAtr: spec.params.targetAtr, maxHoldBars: spec.params.maxHoldBars,
    });
    for (const [date, value] of sleeve.returns) {
      const slot = byDate.get(date) ?? { sum: 0, count: 0 };
      slot.sum += value;
      slot.count += 1;
      byDate.set(date, slot);
    }
    trades.push(...sleeve.trades);
  }
  const dates = [...byDate.keys()].sort();
  return { dates, returns: dates.map(date => byDate.get(date)!.sum / byDate.get(date)!.count), trades };
}
