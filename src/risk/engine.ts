import { statSync } from 'node:fs';
import { bps } from './config.ts';
import type { Rating, RiskConfig } from './config.ts';
import { londonDate } from './store.ts';
import type { LossState, RiskStore } from './store.ts';
import { NotSentError } from '../broker/errors.ts';
import { isInstrumentKey } from '../broker/adapter.ts';
import type { BrokerAdapter, HeldOrder, InstrumentKey, OpenOrder } from '../broker/adapter.ts';
import { intentInstrument } from '../orders/journal.ts';
import type { Attribution, Intent, Journal } from '../orders/journal.ts';
import { buyBrake, HISTORY_LOOKBACK_MS, NO_HISTORY, ownCloseBrake } from './brakes.ts';
import type { TradeHistory } from './brakes.ts';
import { PRICE_PLACES, RATE_PLACES, UNIT_PLACES, exactDecimal, quoteCostCents, scaledDecimal, unitsForCents, unscaled } from '../money.ts';

// Conviction requests, risk disposes: a proposed buy passes nine gates in a fixed order, and each
// gate may only block it or shrink its size. Size a gate removes is never spent elsewhere; it stays
// cash. Every clamp and block is written to the clamp journal with its limit, stock, size before
// and size after. Any failure inside the engine, and any input it cannot read, blocks the order.
//
// Sizes, cash, equity and the venue's minimums are US cents. Prices stay in the quote's own unit,
// such as pence for a London stock, and usdPerQuoteUnit turns a price into dollars.
//
// The engine serves any venue's adapter: it names instruments only by their venue-scoped keys, such
// as etoro:1001, and reads the venue's answers only in the broker-neutral shapes of adapter.ts.

export interface Proposal {
  side: 'buy' | 'sell';
  symbol: string;
  instrument: InstrumentKey;
  // The size the strategy asks for, in whole US cents.
  notionalCents: number;
  // In the quote's price unit.
  limitRate: number;
}

export interface NewsItem {
  at: string;
  contradicts: number;
  promotional: number;
}

// Every market input names the instrument it was read for, so inputs joined to the wrong stock
// block instead of passing for the stock ordered.
export interface StockInputs {
  symbol: string;
  instrument: InstrumentKey;
  exchangeOpen: boolean;
  // Whether the venue says the instrument can be traded now.
  currentlyTradable: boolean;
  quote: { instrument: InstrumentKey; ask: number; bid: number; at: string } | null;
  // US dollars one unit of the quote's price is worth: exactly 1 for a stock quoted in dollars, the
  // pound's dollar rate divided by 100 for a London stock quoted in pence. At most 10 decimals.
  usdPerQuoteUnit: number | null;
  // From the venue's eligibility: the smallest position in US cents, the most units per order, and
  // whether fractional units are allowed.
  eligibility: { instrument: InstrumentKey; minimumCents: number | null; maxUnits: number | null; fractionalUnits: boolean } | null;
  // The code's own chart condition, computed from candles.
  chartCondition: boolean;
  // Jev's entry_match and invalidated for the stock's latest chart check, and when that check ran.
  entryMatch: number | null;
  invalidated: number | null;
  chartScreenedAt: string | null;
  // Screened news items about this stock.
  news: NewsItem[];
}

export interface HeldPosition {
  positionId: number;
  instrument: InstrumentKey | null;
  symbol: string;
  valueCents: number;
}

export interface AccountInputs {
  // When the portfolio these figures come from was read.
  at: string;
  // A held price may expire before the portfolio read. Keep its time separate: losses are
  // ordered by the portfolio read, not by the oldest quote used to value it.
  oldestMarkMs?: number;
  equityCents: number;
  // The venue's cash less the holds for its open orders, as the adapter's portfolio returns it.
  cashCents: number;
  // The holds already out of cashCents, by order number and cents held.
  heldOrders: HeldOrder[];
  positions: HeldPosition[];
}

export interface Plan {
  // London calendar day and market session the plan was written for.
  date: string;
  market: 'uk' | 'us';
  ratings: Record<string, Rating>;
}

// An open order sent earlier that the account snapshot does not show: unsettled, or filled with a
// position the snapshot does not list. It counts as a position of its stock at the cost it was
// approved for.
export interface PendingOpen {
  instrument: InstrumentKey;
  notionalCents: number;
  orderId: number | null;
}

export interface SignedBuy {
  kind: 'signed-strategy';
  strategyId: string;
  day: string;
  verify: () => boolean;
  stopDistance: number;
  targetDistance: number;
}

export interface ApprovedPlanBuy {
  kind: 'approved-plan';
  planId: string;
  symbol: string;
  verify: () => boolean;
}

export type LiveBuySource = SignedBuy | ApprovedPlanBuy;

export interface CheckInputs {
  account: AccountInputs;
  stock: StockInputs;
  plan: Plan | null;
  liveBuySource?: LiveBuySource;
  pending: PendingOpen[];
  // Recent closes for the churn brakes. placeBuy reads them from its journal; a check without a
  // journal, such as a preview, passes them or is judged on none.
  history?: TradeHistory;
}

export interface Clamp {
  gate: number;
  gateName: string;
  limit: string;
  beforeCents: number;
  afterCents: number;
}

export type Verdict =
  | { approved: true; order: OpenOrder; costCents: number; clamps: Clamp[] }
  | { approved: false; gate: number; gateName: string; reason: string; clamps: Clamp[] };

export interface CloseMarket {
  instrument: InstrumentKey;
  exchangeOpen: boolean;
  currentlyTradable: boolean;
}

export const GATES = ['kill switch', 'market open', 'fresh inputs', 'plan permits', 'two signals', 'size caps', 'loss rules', 'order shape', 'churn brakes'] as const;

// A gate blocks, or lists the clamps it applies in order, each to the size the one before left.
type GateResult = { block: string } | { clamps: { sizeCents: number; limit: string }[] } | null;

interface Context {
  config: RiskConfig;
  real: RealCaps | null;
  now: Date;
  proposal: Proposal;
  inputs: CheckInputs;
  killSwitch: { on: boolean; reasons: string[] };
  loss: LossState;
  ordersToday: number;
  // Set when the journal's unsettled orders could not be read; gate 6 blocks on it in its turn.
  pendingUnreadable: boolean;
  // The journal's recent closes, or null when they could not be read; gate 9 blocks on that.
  history: TradeHistory | null;
  // Orders approved for the stock over the brakes' lookback, newest first.
  orders: { at: string; kind: 'buy' | 'close' }[];
  // Whether the stock's exchange is inside its hours, read when gate 2 runs: after the saved state
  // read before it, never at the inputs' time.
  inHours: () => boolean;
}

export const marketOf = (symbol: string): 'uk' | 'us' => symbol.toUpperCase().endsWith('.L') ? 'uk' : 'us';

// A Real engine's dollar caps on its own book, and the tax a buy pays on top of its cost on each
// market (London's 0.5% stamp duty), which counts toward every cap.
export interface RealCaps {
  maxOrderCents: number;
  maxOpenCents: number;
  dayLossPauseCents: number;
  buyTaxBps: { uk: number; us: number };
}

// What a buy of costCents takes out of the account once its tax is added, rounded up.
export const withTax = (costCents: number, taxBps: number) => Math.ceil(costCents * (10_000 + taxBps) / 10_000);
// The largest cost whose cost with tax stays within capCents.
export const beforeTax = (capCents: number, taxBps: number) => Math.floor(capCents * 10_000 / (10_000 + taxBps));

// What the Real book already holds against its open cap: every position at its value and every
// unsettled buy at its approved cost, each with the higher of the two markets' taxes, since an
// unsettled buy names only its instrument.
function realHeldCents(real: RealCaps, inputs: CheckInputs): number {
  const tax = Math.max(real.buyTaxBps.uk, real.buyTaxBps.us);
  return inputs.account.positions.reduce((sum, item) => sum + withTax(item.valueCents, tax), 0) +
    inputs.pending.reduce((sum, item) => sum + withTax(item.notionalCents, tax), 0);
}

// The Real caps a shaped buy of costCents would break, or null. It is checked after every gate and
// the order's shaping, so no clamp, rounding or later step can carry a buy past them.
export function realCapBreach(real: RealCaps, maxPositions: number, proposal: Proposal, inputs: CheckInputs, costCents: number): string | null {
  const tax = real.buyTaxBps[marketOf(proposal.symbol)];
  const cost = withTax(costCents, tax);
  if (cost > real.maxOrderCents) return `Buy costs US$${(cost / 100).toFixed(2)} with tax, over the Real cap of US$${(real.maxOrderCents / 100).toFixed(2)} an order`;
  const held = realHeldCents(real, inputs);
  if (held + cost > real.maxOpenCents) return `Buy would bring the Real book to US$${((held + cost) / 100).toFixed(2)}, over its US$${(real.maxOpenCents / 100).toFixed(2)} open cap`;
  if (inputs.account.positions.length + inputs.pending.length + 1 > maxPositions) return `Buy would make more than ${maxPositions} Real positions`;
  return null;
}

const ONE_RATE = 10n ** BigInt(RATE_PLACES);
const pctOf = (cents: number, pct: number) => Math.floor(cents * bps(pct) / 10_000);
const wholeCents = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const positiveId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
// Jev's scores are probabilities.
const score = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value <= 1;

// A fall is measured from a peak read before the latest reading, never from one read at its time.
function drawdownBps(loss: LossState) {
  const peak = loss.drawdownPeakCents;
  if (!peak || loss.lastCents === null) return 0;
  return Math.max(0, Math.floor((peak - loss.lastCents) * 10_000 / peak));
}

const dayLossLabel = (config: RiskConfig, real: RealCaps | null) => real ? `US$${(real.dayLossPauseCents / 100).toFixed(2)}` : `${config.dayLossPausePct}%`;

// A Jev chart check older than one 5-minute screening cycle plus a minute of polling slack no
// longer describes the chart a buy would be placed on.
export const CHART_SCREEN_MAX_AGE_MS = 6 * 60_000;

export function freshHeldMark(quotedMs: number, nowMs: number, config: RiskConfig): boolean {
  const age = nowMs - quotedMs;
  return age >= 0 && age < config.quoteMaxAgeSeconds * 1000;
}

const GATE_CHECKS: ((ctx: Context, sizeCents: number) => GateResult)[] = [
  // 1 kill switch
  ({ killSwitch }) => killSwitch.on ? { block: `Kill switch on: ${killSwitch.reasons.join('; ')}` } : null,
  // 2 market open and tradable at the venue, for the stock ordered
  ({ inputs, proposal, inHours }) => {
    if (inputs.stock.symbol !== proposal.symbol || inputs.stock.instrument !== proposal.instrument) return { block: 'Market inputs are for another stock' };
    if (inputs.stock.exchangeOpen !== true || !inHours()) return { block: 'Exchange closed' };
    if (inputs.stock.currentlyTradable !== true) return { block: 'The venue says the stock is not currently tradable' };
    return null;
  },
  // 3 fresh quote and decision for the current session
  ({ inputs, now, config, proposal }) => {
    const quote = inputs.stock.quote;
    const quoteAt = quote && typeof quote.at === 'string' ? Date.parse(quote.at) : NaN;
    if (!Number.isFinite(quoteAt)) return { block: 'No quote' };
    if (quote!.instrument !== proposal.instrument) return { block: 'Quote is for another stock' };
    const age = now.getTime() - quoteAt;
    if (age >= config.quoteMaxAgeSeconds * 1000) return { block: `Quote is ${Math.floor(age / 1000)} s old` };
    if (age < -config.quoteMaxAgeSeconds * 1000) return { block: 'Quote is dated in the future' };
    // Cash, positions and held orders size the buy, so the portfolio is held to the quote's age.
    const readAt = typeof inputs.account?.at === 'string' ? Date.parse(inputs.account.at) : NaN;
    if (!Number.isFinite(readAt)) return { block: 'The portfolio reading has no time' };
    const readAge = now.getTime() - readAt;
    if (readAge >= config.quoteMaxAgeSeconds * 1000) return { block: `Portfolio was read ${Math.floor(readAge / 1000)} s ago` };
    const oldest = inputs.account.oldestMarkMs;
    if (oldest !== undefined && !freshHeldMark(oldest, now.getTime(), config)) return { block: 'A held price needs a fresh valuation' };
    if (inputs.liveBuySource?.kind === 'signed-strategy') return inputs.liveBuySource.day === londonDate(now) ? null : { block: 'Signed strategy signal has expired' };
    const plan = inputs.plan;
    if (!plan) return { block: 'No plan' };
    if (plan.date !== londonDate(now) || plan.market !== marketOf(proposal.symbol)) return { block: `Plan is for ${plan.date} ${plan.market}, not the current ${londonDate(now)} ${marketOf(proposal.symbol)} session` };
    return null;
  },
  // 4 buys only; a plan-based buy also needs a positive rating
  ({ inputs, config, proposal }) => {
    if (proposal.side !== 'buy') return { block: 'Only buys are allowed; a sell would open a short' };
    if (inputs.liveBuySource?.kind === 'signed-strategy') return null;
    const ratings = inputs.plan?.ratings;
    const rating = ratings && typeof ratings === 'object' && Object.hasOwn(ratings, proposal.symbol) ? ratings[proposal.symbol] : undefined;
    if (!rating || !config.buyRatings.includes(rating)) return { block: `Plan rates ${proposal.symbol} ${rating ?? 'nothing'}` };
    return null;
  },
  // 5 code must signal; a live buy verifies its selected source, while a practice plan also needs Jev.
  ({ inputs, config, now, proposal }) => {
    if (inputs.stock.chartCondition !== true) return { block: 'Chart condition is false' };
    const source = inputs.liveBuySource;
    if (source?.kind === 'signed-strategy') return source.verify() === true ? null : { block: 'Signed strategy is not verified for this buy' };
    if (source?.kind === 'approved-plan') return source.symbol === proposal.symbol && /^[a-f0-9]{64}$/.test(source.planId) && source.verify() === true
      ? null : { block: 'Live plan approval or chart condition is not valid for this buy' };
    const match = inputs.stock.entryMatch;
    if (match !== null && match !== undefined && !score(match)) return { block: `Jev entry_match ${match} is not a score from 0 to 1` };
    if (typeof match !== 'number' || !(match >= config.entryMatchMin)) return { block: `Jev entry_match ${match ?? 'missing'} is under ${config.entryMatchMin}` };
    const screenedAt = typeof inputs.stock.chartScreenedAt === 'string' ? Date.parse(inputs.stock.chartScreenedAt) : NaN;
    if (!Number.isFinite(screenedAt)) return { block: 'Jev chart check has no time' };
    const screenAge = now.getTime() - screenedAt;
    if (screenAge >= CHART_SCREEN_MAX_AGE_MS) return { block: `Jev chart check is ${Math.floor(screenAge / 60_000)} min old` };
    if (screenAge < -CHART_SCREEN_MAX_AGE_MS) return { block: 'Jev chart check is dated in the future' };
    const invalidated = inputs.stock.invalidated;
    if (invalidated !== null && invalidated !== undefined && !score(invalidated)) return { block: `Jev invalidated ${invalidated} is not a score from 0 to 1` };
    if (typeof invalidated !== 'number' || !(invalidated <= config.invalidatedMax)) return { block: `Jev invalidated ${invalidated ?? 'missing'} is over ${config.invalidatedMax}` };
    if (!Array.isArray(inputs.stock.news)) return { block: 'News for the stock cannot be read' };
    const since = now.getTime() - config.newsBlockMinutes * 60_000;
    for (const item of inputs.stock.news) {
      const at = item && typeof item.at === 'string' ? Date.parse(item.at) : NaN;
      // An item whose time cannot be read is treated as recent.
      if (Number.isFinite(at) && at < since) continue;
      if (!score(item?.contradicts) || !score(item.promotional)) return { block: 'A news item on the stock has no readable scores' };
      if (!(item.contradicts < config.newsBlockScore)) return { block: `A news item from ${item.at} contradicts the stock (${item.contradicts})` };
      if (!(item.promotional < config.newsBlockScore)) return { block: `A news item from ${item.at} is promotional (${item.promotional})` };
    }
    return null;
  },
  // 6 size caps: one position per stock, the position count, per stock, gross, and on a Real engine
  // its dollar caps per order and on the whole book, stamp duty included
  ({ inputs, config, proposal, pendingUnreadable, real }, sizeCents) => {
    if (pendingUnreadable) return { block: 'Unsettled orders cannot be read from the journal' };
    const { equityCents, positions } = inputs.account;
    if (!Array.isArray(positions) || !Array.isArray(inputs.pending)) return { block: 'Positions or unsettled orders cannot be read' };
    if (positions.some(item => !isInstrumentKey(item?.instrument) || !wholeCents(item.valueCents)) ||
        inputs.pending.some(item => !isInstrumentKey(item?.instrument) || !wholeCents(item.notionalCents) || (item.orderId !== null && !positiveId(item.orderId)))) {
      return { block: 'A position or unsettled order has no readable stock or value' };
    }
    if (positions.some(item => item.instrument === proposal.instrument) || inputs.pending.some(item => item.instrument === proposal.instrument)) return { block: `${proposal.symbol} already has a position or an unsettled order` };
    // Each position and each unsettled order counts. A position in the same stock as an unsettled
    // order does not show the order filled: it may be another holding, or only part of the order.
    const count = positions.length + inputs.pending.length;
    if (count >= config.maxPositions) return { block: `${count} positions open, the most is ${config.maxPositions}` };
    const grossCents = positions.reduce((sum, item) => sum + item.valueCents, 0) + inputs.pending.reduce((sum, item) => sum + item.notionalCents, 0);
    const room = pctOf(equityCents, config.grossPct) - grossCents;
    if (room <= 0) return { block: `Gross exposure is at ${config.grossPct}% of equity` };
    const clamps: { sizeCents: number; limit: string }[] = [];
    const perStock = pctOf(equityCents, config.perStockPct);
    if (sizeCents > perStock) clamps.push({ sizeCents: (sizeCents = perStock), limit: `${config.perStockPct}% of equity per stock` });
    if (sizeCents > room) clamps.push({ sizeCents: (sizeCents = room), limit: `${config.grossPct}% of equity gross` });
    if (real) {
      const tax = real.buyTaxBps[marketOf(proposal.symbol)];
      const openRoom = real.maxOpenCents - realHeldCents(real, inputs);
      if (openRoom <= 0) return { block: `The Real book is at its US$${(real.maxOpenCents / 100).toFixed(2)} open cap` };
      const perOrder = beforeTax(real.maxOrderCents, tax);
      if (sizeCents > perOrder) clamps.push({ sizeCents: (sizeCents = perOrder), limit: `US$${(real.maxOrderCents / 100).toFixed(2)} a Real order${tax > 0 ? ' with stamp duty' : ''}` });
      const openCap = beforeTax(openRoom, tax);
      if (sizeCents > openCap) clamps.push({ sizeCents: openCap, limit: `US$${(real.maxOpenCents / 100).toFixed(2)} Real book open cap${tax > 0 ? ' with stamp duty' : ''}` });
    }
    return clamps.length > 0 ? { clamps } : null;
  },
  // 7 loss rules: a day loss pauses buys for the rest of the day, a deep drawdown halts, a
  // smaller one halves the size
  ({ config, now, loss, real }, sizeCents) => {
    if (loss.halted) return { block: `Halted after a ${config.drawdownHaltPct}% drawdown until restarted` };
    if (loss.pausedDay === londonDate(now)) return { block: `Buys paused after a ${dayLossLabel(config, real)} day loss until the next day` };
    if (drawdownBps(loss) >= bps(config.drawdownHalvePct)) return { clamps: [{ sizeCents: Math.floor(sizeCents / 2), limit: `${config.drawdownHalvePct}% drawdown halves sizes` }] };
    return null;
  },
  // 8 order shape: the daily order count of buys and closes, the limit inside the band, and leverage 1, so the
  // size fits in the cash not already promised to unsettled orders; on a Real engine the buy's stamp
  // duty, and each unsettled buy's at the dearer market's rate, are paid from that cash too
  ({ inputs, config, proposal, ordersToday, real }, sizeCents) => {
    if (ordersToday >= config.maxOrdersPerDay) return { block: `${ordersToday} orders approved today, the most is ${config.maxOrdersPerDay}` };
    const ask = exactDecimal(inputs.stock.quote!.ask, 8);
    const limit = exactDecimal(proposal.limitRate, 8);
    if (ask === null || limit === null) return { block: 'Ask or limit cannot be read' };
    const band = BigInt(bps(config.limitBandPct));
    if (limit * 10_000n > ask * (10_000n + band) || limit * 10_000n < ask * (10_000n - band)) return { block: `Limit ${proposal.limitRate} is outside ${config.limitBandPct}% of the ask ${inputs.stock.quote!.ask}` };
    const { cashCents, heldOrders } = inputs.account;
    if (!wholeCents(cashCents) || !Array.isArray(heldOrders) || heldOrders.some(hold => !positiveId(hold?.orderId) || !wholeCents(hold.cents))) return { block: 'Cash or the orders it already holds for cannot be read' };
    // The venue's cash already leaves out each hold it names, so an unsettled order is taken from cash
    // for whatever part of its cost no hold under its own order number covers.
    const heldFor = (orderId: number | null) => heldOrders.reduce((sum, hold) => sum + (hold.orderId === orderId ? hold.cents : 0), 0);
    const tax = real ? real.buyTaxBps[marketOf(proposal.symbol)] : 0;
    const pendingTax = real ? Math.max(real.buyTaxBps.uk, real.buyTaxBps.us) : 0;
    const promised = inputs.pending.reduce((sum, item) => sum + Math.max(0, withTax(item.notionalCents, pendingTax) - heldFor(item.orderId)), 0);
    const free = beforeTax(cashCents - promised, tax);
    if (free <= 0) return { block: 'No cash left after unsettled orders' };
    if (sizeCents > free) return { clamps: [{ sizeCents: free, limit: `leverage ${config.leverage}: cash left after unsettled orders${tax > 0 ? ' with stamp duty' : ''}` }] };
    return null;
  },
  // 9 churn brakes (brakes.ts): one order per stock an hour, no re-entry for 4 hours after a close,
  // and no buys for the rest of a London day with three stop-loss exits
  ({ proposal, now, history, orders }) => {
    if (history === null) return { block: 'The journal\'s closes cannot be read' };
    const reason = buyBrake({ instrument: proposal.instrument, orderTimes: orders.map(order => order.at),
      closeOrderTimes: orders.filter(order => order.kind === 'close').map(order => order.at), history, now });
    return reason ? { block: reason } : null;
  },
];

// What a check before sending answers: a reason the order may not go, null to let it go, or, for an
// order a person approved, the time (ms since the epoch) the write must come before.
export type SendCheck = string | null | { approvedUntil: number };

export interface EngineOptions {
  config: RiskConfig;
  store: RiskStore;
  haltFile: string;
  additionalHaltFiles?: readonly string[];
  now?: () => Date;
  // Reads the halt file's status; statSync unless a test stands in a disk whose reads fail.
  statHalt?: (path: string) => unknown;
  // Whether a stock's exchange is inside its trading hours at a moment. Inputs are read for a fixed
  // moment that can pass a close while the loop is still working, so gate 2 and the last check before
  // a write read the hours again at their own moment. Always open unless given.
  inHours?: (symbol: string, at: Date) => boolean;
  // A Real engine's dollar caps; a Demo engine has none.
  real?: RealCaps | null;
  // Each enabled source must satisfy its own admission and attribution checks.
  allowedLiveBuySources?: readonly LiveBuySource['kind'][];
  // Whether a stock's regular session is open now, read again immediately before each order is
  // written, so a buy or close held up by the costs check or the request budget never goes out after
  // the close. Without it the market gate's reading at the check stands.
  sessionOpen?: (symbol: string) => boolean;
  // Why no order may be written now, read again immediately before every write; null lets it go.
  writeHold?: () => string | null;
  // Why no buy may be written now, read again immediately before each buy's write after the saved
  // loss state; closes do not read it, so an exit is never held by it.
  buyHold?: () => string | null;
  // Marks the account again just before a buy's write reads the loss state.
  beforeLossRead?: () => void;
}

export function createRiskEngine({ config, store, haltFile, additionalHaltFiles = [], now = () => new Date(), statHalt = statSync, inHours = () => true, real = null, allowedLiveBuySources, sessionOpen, writeHold, buyHold, beforeLossRead }: EngineOptions) {
  const hoursOpen = (symbol: unknown, at: Date) => typeof symbol === 'string' && inHours(symbol, at);

  // A halt file, or a switch state that cannot be read or is anything but a plain on or off, counts
  // as on.
  function killSwitch(): { on: boolean; reasons: string[] } {
    const reasons: string[] = [];
    for (const file of [haltFile, ...additionalHaltFiles]) {
      try { statHalt(file); reasons.push(`halt file ${file} exists`); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') reasons.push(`halt file ${file} cannot be read`);
      }
    }
    try {
      const button = store.get('killSwitch');
      if (button === undefined) { /* never switched */ } else if (button === null || typeof button !== 'object' || typeof (button as { on?: unknown }).on !== 'boolean') {
        reasons.push('switch state cannot be read');
      } else if ((button as { on: boolean }).on) reasons.push(`switched on by ${(button as { by?: unknown }).by} at ${(button as { at?: unknown }).at}`);
    } catch { reasons.push('switch state cannot be read'); }
    return { on: reasons.length > 0, reasons };
  }

  // Flatten winds the account down: buys are blocked, the app's resting orders are cancelled and
  // its positions closed. It sits under the kill switch, never beside it: while the switch or a halt
  // file is on, a flatten cancel or close is blocked like any other write. A flatten state that
  // cannot be read blocks buys but starts no cancel or close.
  function flatten(): { on: boolean; readable: boolean; by: string | null; at: string | null } {
    try {
      const saved = store.get('flatten');
      if (saved === undefined) return { on: false, readable: true, by: null, at: null };
      if (saved === null || typeof saved !== 'object' || typeof (saved as { on?: unknown }).on !== 'boolean') return { on: false, readable: false, by: null, at: null };
      const { on, by, at } = saved as { on: boolean; by?: unknown; at?: unknown };
      return { on, readable: true, by: typeof by === 'string' ? by : null, at: typeof at === 'string' ? at : null };
    } catch { return { on: false, readable: false, by: null, at: null }; }
  }

  function flattenBlock(): string | null {
    const state = flatten();
    if (!state.readable) return 'Flatten state cannot be read';
    return state.on ? `Flatten on: set by ${state.by} at ${state.at}` : null;
  }

  function flattenActive() {
    const state = flatten();
    return state.readable && state.on;
  }

  function setFlatten(on: boolean, by: string) {
    store.set('flatten', { on, by, at: now().toISOString() });
  }

  // Given to the broker so the switch is read again immediately before an order is written to
  // the venue: an order waiting for credentials or the request budget when the switch engages is not
  // sent, and the journal records it as not sent.
  function sendGuard() {
    const switchState = killSwitch();
    if (switchState.on) throw new NotSentError(`Kill switch on: ${switchState.reasons.join('; ')}`);
    let held: string | null;
    try { held = writeHold ? writeHold() : null; } catch { held = 'The write hold cannot be read'; }
    if (held) throw new NotSentError(held);
  }

  // A person's approval stands until its deadline, which the write itself must be inside.
  function approvedUntil(check: SendCheck) {
    return () => {
      if (check !== null && typeof check === 'object' && !(now().getTime() < check.approvedUntil)) throw new NotSentError('The approval expired before the write; the order needs a fresh approval');
    };
  }

  function inSession(symbol: string) {
    let open: boolean;
    try { open = sessionOpen ? sessionOpen(symbol) === true : true; } catch { open = false; }
    if (!open) throw new NotSentError(`The ${symbol} regular session is not open at the write`);
  }

  // An order approved just before its exchange closed may wait for credentials, the request budget
  // or a saved-state read past the close; it is not sent then. Each guard reads the hours last, after
  // every read that can wait.
  function hoursGuard(symbol: string) {
    if (!hoursOpen(symbol, now())) throw new NotSentError('Exchange closed at the write');
  }

  // An approval stands only for the London day it was counted on; one still waiting at midnight
  // needs a fresh check, so it never spends the next day's slot under the old day's count.
  function sameDay(approvedDay: string) {
    const today = londonDate(now());
    if (today !== approvedDay) throw new NotSentError(`Approved on ${approvedDay}; on ${today} the order needs a fresh check`);
  }

  // A buy's guard also rechecks what may have changed while the buy waited: the day it was counted
  // on (and so the plan's session), the quote's age, and the saved loss state - a day-loss pause, a
  // drawdown halt, or a drawdown that now halves sizes when the approved size was not halved - and,
  // last, the exchange's hours. Any of these stops the buy, which needs a fresh check; loss state that
  // cannot be read stops it too. A close is never stopped by the loss rules.
  function buyGuard(approved: { symbol: string; day: string; quoteAt: number; oldestMarkMs?: number; halved: boolean }) {
    return () => {
      sendGuard();
      inSession(approved.symbol);
      const flattening = flattenBlock();
      if (flattening) throw new NotSentError(flattening);
      sameDay(approved.day);
      const age = now().getTime() - approved.quoteAt;
      if (!(age < config.quoteMaxAgeSeconds * 1000)) throw new NotSentError(`Quote is ${Math.floor(age / 1000)} s old at the write`);
      try { beforeLossRead?.(); } catch (error) { throw error instanceof NotSentError ? error : new NotSentError('The account could not be marked again; the buy needs a fresh check'); }
      let loss: LossState;
      try { loss = store.lossState(); } catch { throw new NotSentError('Saved loss state cannot be read'); }
      if (loss.halted) throw new NotSentError(`Halted after a ${config.drawdownHaltPct}% drawdown until restarted`);
      if (loss.pausedDay === londonDate(now())) throw new NotSentError(`Buys paused after a ${dayLossLabel(config, real)} day loss until the next day`);
      if (loss.lastCents === null) throw new NotSentError('Saved loss state cannot be read');
      if (!approved.halved && drawdownBps(loss) >= bps(config.drawdownHalvePct)) throw new NotSentError(`A ${config.drawdownHalvePct}% drawdown now halves sizes; the buy needs a fresh check`);
      let held: string | null;
      try { held = buyHold ? buyHold() : null; } catch { held = 'The loss inputs cannot be read; the buy needs a fresh check'; }
      if (held) throw new NotSentError(held);
      if (approved.oldestMarkMs !== undefined && !freshHeldMark(approved.oldestMarkMs, now().getTime(), config)) {
        throw new NotSentError('A held price expired before the write; the buy needs a fresh valuation');
      }
      hoursGuard(approved.symbol);
    };
  }

  // A counted close must still be on the day it was counted; a forced close must still be under the
  // halt that exempted it, since a restart in between makes it an ordinary close to be counted.
  // A flatten close must still be under flatten, as it was approved uncounted for that reason. Every
  // close must still be inside its exchange's hours, read after the other checks.
  function closeGuard(approved: { symbol: string; day: string; forced: boolean; flatten: boolean }) {
    const approval = () => {
      if (approved.flatten && !approved.forced) {
        if (!flattenActive()) throw new NotSentError('Flatten has been turned off; the close needs a fresh check');
        return;
      }
      if (!approved.forced) return sameDay(approved.day);
      let halted: boolean;
      try { halted = store.lossHalted(); } catch { throw new NotSentError('Saved halt cannot be read'); }
      if (!halted) throw new NotSentError('The halt this forced close was approved under has been lifted; the close needs a fresh check');
    };
    return () => {
      sendGuard();
      inSession(approved.symbol);
      approval();
      hoursGuard(approved.symbol);
    };
  }

  // Gives the day's slot back for an approved order shown never to have been sent. A failure to
  // give it back leaves it counted.
  function release(approval: number | null) {
    if (approval === null) return;
    try { store.releaseApproval(approval); } catch { /* the slot stays spent */ }
  }

  function setKillSwitch(on: boolean, by: string) {
    store.set('killSwitch', { on, by, at: now().toISOString() });
  }

  // Records the account's equity for the loss rules and returns their state. It is called before
  // every check and by the trading loop on each portfolio read. While halted it lists every open
  // position to close, from the latest portfolio reading only: an older one may lack positions
  // opened since, so then closeAll is empty and refreshPortfolio asks for a fresh read.
  function markEquity(account: AccountInputs) {
    const equity = account.equityCents;
    if (!Number.isSafeInteger(equity) || equity <= 0) throw new RangeError('Equity must be a positive whole number of cents');
    const readAt = typeof account.at === 'string' ? Date.parse(account.at) : NaN;
    if (!Number.isFinite(readAt)) throw new RangeError('The account reading has no readable time');
    // A reading from after the engine's clock cannot be placed among today's, so it is refused.
    if (readAt > now().getTime()) throw new RangeError('The account reading is dated after the current time');
    // Readings can arrive out of order, so each is saved by the time it was read and the rules are
    // worked out from every reading by that time, not by arrival: the day's start is its earliest
    // reading and the pause stands while any of the day's readings is 2% under it, a peak counts
    // only against readings taken after it, and an older reading never replaces the latest. A
    // reading later than every other one, the usual case, needs only the saved values. Readings
    // with the same time cannot be ordered, so the latest equity is the lowest of them, whichever
    // arrived first, and only a strictly later reading lists the positions to close.
    const at = new Date(readAt).toISOString();
    const day = londonDate(new Date(readAt));
    // A Real book pauses on a fall of a fixed number of dollars; a Demo account on a share of its day start.
    const pauses = (start: number, low: number) => real ? start - low >= real.dayLossPauseCents : low * 10_000 <= start * (10_000 - bps(config.dayLossPausePct));
    const halts = (high: number, low: number) => (high - low) * 10_000 >= high * bps(config.drawdownHaltPct);
    let newest = false;
    const loss = store.transaction(() => {
      const state = store.lossState();
      // A reading already saved changes nothing, so its rules are not worked out again.
      if (!store.addReading(at, equity, 'reading')) return store.lossState();
      newest = state.lastAt === null || at > state.lastAt;
      if (newest) {
        if (state.day === null || day > state.day) { store.set('loss.day', day); store.set('loss.dayStart', equity); }
        else if (day === state.day && pauses(state.dayStartCents!, equity) && state.pausedDay !== day) store.set('loss.pausedDay', day);
        const peak = Math.max(state.peakCents ?? equity, equity);
        if (peak !== state.peakCents) store.set('loss.peak', peak);
        if (state.peakCents !== null) store.set('loss.drawdownPeak', state.peakCents);
        store.set('loss.last', equity); store.set('loss.lastAt', at);
        if (!state.halted && halts(peak, equity)) store.set('loss.halted', true);
        return store.lossState();
      }
      if (state.day === null || day > state.day) { store.set('loss.day', day); state.day = day; }
      if (day === state.day) {
        const { firstCents, lowCents } = store.dayReadings(day)!;
        if (firstCents !== state.dayStartCents) store.set('loss.dayStart', firstCents);
        if (lowCents !== null && pauses(firstCents, lowCents)) { if (state.pausedDay !== day) store.set('loss.pausedDay', day); } else if (state.pausedDay === day) store.clear('loss.pausedDay');
      }
      if (state.restartAt !== null && at <= state.restartAt) return store.lossState();
      if (at === state.lastAt && equity < state.lastCents!) store.set('loss.last', equity);
      if (at < state.lastAt! && equity > (state.drawdownPeakCents ?? 0)) store.set('loss.drawdownPeak', equity);
      const since = store.sinceRestart(state.restartAt);
      const peak = since.peakCents!;
      if (peak !== state.peakCents) store.set('loss.peak', peak);
      // Each pair of readings is judged when the later of the two arrives: this reading against the
      // highest taken before it, and the lowest taken after it against this one.
      const highest = since.highestBefore(at), lowest = since.lowestAfter(at);
      if (!state.halted && ((highest !== null && halts(highest, equity)) || (lowest !== null && halts(equity, lowest)))) store.set('loss.halted', true);
      return store.lossState();
    });
    return { ...loss, drawdownBps: drawdownBps(loss), closeAll: loss.halted && newest ? account.positions : [], refreshPortfolio: loss.halted && !newest };
  }

  // A person's restart after a halt: the halt clears, and the drawdown is measured from the equity
  // at restart so the old peak does not halt again at once; readings taken before the restart no
  // longer move the peak, the latest equity or the halt. A day-loss pause on the same London day
  // still holds until the next day.
  function restart(equityCents: number) {
    if (!Number.isSafeInteger(equityCents) || equityCents <= 0) throw new RangeError('Equity must be a positive whole number of cents');
    store.transaction(() => {
      // Every saved reading must lie at or before the restart, or one read after it would bring back
      // the old peak; a clock set back is refused rather than moving the boundary.
      const at = now().toISOString();
      const latest = store.latestReadingAt();
      if (latest !== null && at < latest) throw new RangeError(`The restart time ${at} is before the latest saved reading, read at ${latest}`);
      store.set('loss.halted', false); store.set('loss.peak', equityCents); store.set('loss.last', equityCents); store.clear('loss.drawdownPeak');
      store.set('loss.lastAt', at); store.set('loss.restartAt', at); store.addReading(at, equityCents, 'restart'); });
  }

  function logBlock(at: Date, gate: number, reason: string, symbol: string, sizeCents: number, detail: string | null = null) {
    try { store.logEvent(at, { kind: 'block', gate, gateName: GATES[gate - 1] ?? 'engine', limit: reason, symbol, beforeCents: wholeCents(sizeCents) ? sizeCents : 0, afterCents: 0, detail }); } catch { /* the block stands whether or not it was logged */ }
  }

  function refuse(proposal: Proposal, gate: number, reason: string): Verdict {
    const size = Number.isSafeInteger(proposal?.notionalCents) ? proposal.notionalCents : 0;
    logBlock(now(), gate, reason, typeof proposal?.symbol === 'string' ? proposal.symbol : '?', size);
    return { approved: false, gate, gateName: GATES[gate - 1] ?? 'engine', reason, clamps: [] };
  }

  // readHistory, when given, reads the journal's closes inside the check, as a buy to be sent does.
  function check(proposal: Proposal, inputs: CheckInputs, readHistory: ((since: string) => TradeHistory) | null = null): Verdict {
    return decide(proposal, inputs, null, readHistory).verdict;
  }

  type Decision = { verdict: Verdict; approval: number | null; day: string };

  // Admission is one write transaction: the switch, the unsettled orders, the buys other writers
  // have reserved, the daily count and the approval are all read and written while the store is
  // held, so two writers sharing the store cannot both take the last slot, position or cash. A buy
  // to be sent (readPending given) reads the journal inside it and reserves its stock and cost
  // before the transaction ends. approval is the approve row's seq.
  function decide(proposal: Proposal, inputs: CheckInputs, readPending: (() => PendingOpen[]) | null, readHistory: ((since: string) => TradeHistory) | null): Decision {
    try { return store.transaction(() => decideInside(proposal, inputs, readPending, readHistory)); } catch (error) {
      return { verdict: refuse(proposal, 0, `Engine error: ${error instanceof Error ? error.message : 'unknown'}`), approval: null, day: londonDate(now()) };
    }
  }

  // Why gate 9 would hold a buy of the stock now, read as check() reads it, or null when it would not.
  // The loop asks before it spends a Jev chart screen on a stock no buy of could pass.
  function buyBrakeHold(symbol: string, instrument: InstrumentKey, readHistory: (since: string) => TradeHistory): string | null {
    const at = now();
    const since = new Date(at.getTime() - HISTORY_LOOKBACK_MS).toISOString();
    let history: TradeHistory;
    try { history = readHistory(since); } catch { return 'The journal\'s closes cannot be read'; }
    const orders = store.approvedOrders(symbol, since);
    return buyBrake({ instrument, orderTimes: orders.map(order => order.at),
      closeOrderTimes: orders.filter(order => order.kind === 'close').map(order => order.at), history, now: at });
  }

  function decideInside(proposal: Proposal, given: CheckInputs, readPending: (() => PendingOpen[]) | null, readHistory: ((since: string) => TradeHistory) | null): Decision {
    const at = now();
    const day = londonDate(at);
    let inputs = given;
    const clamps: Clamp[] = [];
    const symbol = typeof proposal?.symbol === 'string' ? proposal.symbol : '?';
    const block = (gate: number, reason: string, sizeCents: number) => {
      logBlock(at, gate, reason, symbol, sizeCents);
      return { verdict: { approved: false as const, gate, gateName: GATES[gate - 1] ?? 'engine', reason, clamps }, approval: null, day };
    };
    let size = Number.isSafeInteger(proposal?.notionalCents) ? proposal.notionalCents : 0;
    let gate = 0;
    try {
      // The kill switch is read before anything else can fail, so an engaged switch is always the
      // reason reported.
      const switchState = killSwitch();
      if (switchState.on) return block(1, `Kill switch on: ${switchState.reasons.join('; ')}`, size);
      const flattening = flattenBlock();
      if (flattening) return block(1, flattening, size);
      if (typeof proposal.symbol !== 'string' || !Number.isSafeInteger(proposal.notionalCents) || proposal.notionalCents <= 0 || !isInstrumentKey(proposal.instrument)) return block(0, 'Invalid proposal', size);
      let fromJournal: PendingOpen[] | null;
      try { fromJournal = readPending ? readPending() : given.pending; } catch { fromJournal = null; }
      // Pending orders that are not a list, or a journal that cannot be read, are left for gate 6 to
      // block in its turn, so the gates before it still report first.
      if (Array.isArray(fromJournal)) inputs = { ...given, pending: [...fromJournal, ...store.openReservations(day)] };
      const since = new Date(at.getTime() - HISTORY_LOOKBACK_MS).toISOString();
      let history: TradeHistory | null;
      try { history = readHistory ? readHistory(since) : given.history ?? NO_HISTORY; } catch { history = null; }
      const ctx: Context = { config, real, now: at, proposal, inputs, killSwitch: switchState, loss: null!, ordersToday: 0, pendingUnreadable: fromJournal === null,
        history, orders: store.approvedOrders(proposal.symbol, since), inHours: () => hoursOpen(proposal.symbol, now()) };
      ctx.loss = markEquity(inputs.account);
      ctx.ordersToday = store.ordersApprovedOn(day);
      for (gate = 1; gate <= GATE_CHECKS.length; gate++) {
        if (gate === 3 && (allowedLiveBuySources ? !inputs.liveBuySource || !allowedLiveBuySources.includes(inputs.liveBuySource.kind) : inputs.liveBuySource !== undefined)) return block(gate, 'Buy has no permitted decision source', size);
        const result = GATE_CHECKS[gate - 1](ctx, size);
        if (!result) continue;
        if ('block' in result) return block(gate, result.block, size);
        for (const step of result.clamps) {
          // A gate may only shrink. One that returns a larger or invalid size blocks the order.
          if (!Number.isSafeInteger(step.sizeCents) || step.sizeCents > size) return block(gate, `Gate tried to change ${size} to ${step.sizeCents}`, size);
          if (step.sizeCents <= 0) return block(gate, step.limit, size);
          if (step.sizeCents === size) continue;
          clamps.push({ gate, gateName: GATES[gate - 1], limit: step.limit, beforeCents: size, afterCents: step.sizeCents });
          store.logEvent(at, { kind: 'clamp', gate, gateName: GATES[gate - 1], limit: step.limit, symbol, beforeCents: size, afterCents: step.sizeCents, detail: null });
          size = step.sizeCents;
        }
      }
      gate = 8;
      const order = shapeOrder(proposal, size, inputs.stock, inputs.liveBuySource?.kind === 'signed-strategy' ? inputs.liveBuySource : undefined);
      if ('block' in order) return block(8, order.block, size);
      if (order.costCents > size) return block(8, 'Order would cost more than the size left', size);
      if (real) {
        const breach = realCapBreach(real, config.maxPositions, proposal, inputs, order.costCents);
        if (breach) return block(6, breach, size);
      }
      if (order.costCents < size) {
        clamps.push({ gate: 8, gateName: GATES[7], limit: order.limit, beforeCents: size, afterCents: order.costCents });
        store.logEvent(at, { kind: 'clamp', gate: 8, gateName: GATES[7], limit: order.limit, symbol, beforeCents: size, afterCents: order.costCents, detail: null });
      }
      const approval = store.logEvent(at, { kind: 'approve', gate: 8, gateName: GATES[7], limit: 'buy', symbol, beforeCents: proposal.notionalCents, afterCents: order.costCents,
        detail: JSON.stringify(order.order) });
      if (readPending) store.reserveBuy(approval, day, proposal.instrument, order.costCents);
      return { verdict: { approved: true, order: order.order, costCents: order.costCents, clamps }, approval, day };
    } catch (error) {
      return block(gate, `Engine error: ${error instanceof Error ? error.message : 'unknown'}`, size);
    }
  }

  // Turns the approved size into units that cost no more than it in US dollars, inside the venue's unit
  // maximum and minimum position, with the stop and target set from the limit in the quote's unit.
  function shapeOrder(proposal: Proposal, sizeCents: number, stock: StockInputs, signedBuy?: SignedBuy): { block: string } | { order: OpenOrder; costCents: number; limit: string } {
    const eligibility = stock.eligibility;
    if (!eligibility || !wholeCents(eligibility.minimumCents) || typeof eligibility.fractionalUnits !== 'boolean') return { block: 'No readable eligibility for the stock' };
    if (eligibility.instrument !== proposal.instrument) return { block: 'Eligibility is for another stock' };
    const maxUnits = typeof eligibility.maxUnits === 'number' && eligibility.maxUnits > 0 ? scaledDecimal(eligibility.maxUnits, UNIT_PLACES).value : 0n;
    if (maxUnits <= 0n) return { block: 'No readable unit maximum for the stock' };
    const limitTicks = exactDecimal(proposal.limitRate, PRICE_PLACES);
    if (limitTicks === null) return { block: 'Limit must be a price with at most 4 decimal places' };
    const rate = exactDecimal(stock.usdPerQuoteUnit, RATE_PLACES);
    if (rate === null) return { block: 'No readable dollar rate for the quote\'s price unit' };
    if (marketOf(proposal.symbol) === 'uk' && rate >= ONE_RATE / 10n) return { block: 'A London stock is quoted in pence and needs a pence-to-dollar rate under 0.1' };
    if (marketOf(proposal.symbol) === 'us' && rate !== ONE_RATE) return { block: 'A US stock is quoted in dollars and needs a dollar rate of exactly 1' };
    const whole = 10n ** BigInt(UNIT_PLACES);
    let units = unitsForCents(sizeCents, limitTicks, rate);
    let limit = 'units rounded down to 6 decimal places';
    if (!eligibility.fractionalUnits) { units -= units % whole; limit = 'whole units only'; }
    if (units > maxUnits) { units = eligibility.fractionalUnits ? maxUnits : maxUnits - maxUnits % whole; limit = `the venue's ${eligibility.maxUnits} units per order`; }
    if (units <= 0n) return { block: 'Size buys no units' };
    const cost = quoteCostCents(units, limitTicks, rate);
    if (cost.ceil > BigInt(Number.MAX_SAFE_INTEGER)) return { block: 'Size is too large to compute' };
    // The venue states its minimum to the cent, and rounding units down to 6 places can leave a buy
    // sized at exactly the minimum a fraction of a cent under it (US$10.00 at US$3.00 buys 3.333333
    // units, US$9.999999), so the cost is compared at the nearest cent; the units, and so the cost,
    // stay within the approved size.
    if (cost.nearest < BigInt(eligibility.minimumCents)) return { block: `Size US$${(Number(cost.nearest) / 100).toFixed(2)} is under the venue's minimum US$${(eligibility.minimumCents / 100).toFixed(2)}` };
    let stop, target;
    if (signedBuy) {
      // Normalize indicator floats to the engine price grid before the venue rounds to its tick.
      const stopTicks = Math.round(signedBuy.stopDistance * 10 ** PRICE_PLACES);
      const targetTicks = Math.round(signedBuy.targetDistance * 10 ** PRICE_PLACES);
      if (!Number.isSafeInteger(stopTicks) || !Number.isSafeInteger(targetTicks) || stopTicks <= 0 || targetTicks <= 0) return { block: 'Signed strategy has no usable stop or target distance' };
      stop = limitTicks - BigInt(stopTicks);
      target = limitTicks + BigInt(targetTicks);
    } else {
      stop = limitTicks * BigInt(10_000 - bps(config.stopLossPct)) / 10_000n;
      target = (limitTicks * BigInt(10_000 + bps(config.takeProfitPct)) + 9_999n) / 10_000n;
    }
    if (stop <= 0n || stop >= limitTicks || target <= limitTicks) return { block: 'Stop or target cannot be set' };
    return { costCents: Number(cost.ceil), limit, order: { symbol: proposal.symbol, instrument: proposal.instrument, units: unscaled(units, UNIT_PLACES),
      limitRate: unscaled(limitTicks, PRICE_PLACES), stopLossRate: unscaled(stop, PRICE_PLACES), takeProfitRate: unscaled(target, PRICE_PLACES) } };
  }

  // The opens the account snapshot does not show: those the journal holds unsettled, and those it
  // saw fill whose position the snapshot does not list. A fill stays counted until a snapshot lists
  // its position or the venue's lookup says the position closed, never on a clock reading alone. Each
  // counts at the dollar cost saved for its own intent; one without a saved cost blocks every buy.
  function pendingFrom(journal: Pick<Journal, 'openExposure'>, account: AccountInputs): PendingOpen[] {
    if (!Array.isArray(account?.positions)) throw new Error('The account snapshot has no readable positions');
    const shown = new Set(account.positions.map(item => item?.positionId));
    const filled = (intent: Intent) => intent.state === 'filled' || intent.state === 'partial-terminal';
    const opens = journal.openExposure().filter(intent => !(filled(intent) && intent.positionId !== null && shown.has(intent.positionId)));
    return opens.map(intent => {
      const instrument = intentInstrument(intent.payload);
      const cost = store.intentCost(intent.id);
      if (cost === null || instrument === null) throw new Error(`Order ${intent.id} has no saved cost`);
      return { instrument, notionalCents: cost, orderId: intent.orderId };
    });
  }

  // Sends an approved order once through the journal. When the order is shown never to have been
  // sent - the journal refused it as busy, or a last check or the saved cost stopped it before the
  // write - its slot in the day's order count is given back. Any other outcome keeps the slot.
  async function submitApproved<T>(approval: number | null, submit: (notSent: () => void) => Promise<T>): Promise<T> {
    let notSent = false;
    try {
      const result = await submit(() => { notSent = true; });
      if (notSent) release(approval);
      return result;
    } catch (error) {
      if (error instanceof NotSentError) release(approval);
      throw error;
    }
  }

  // The journal's link saves the order number a venue chose; it runs only once the last checks pass.
  const guardThen = (guard: () => void, link?: (orderId?: number) => void) => (orderId?: number) => { guard(); link?.(orderId); };

  const markNotSent = async <T>(notSent: () => void, send: () => Promise<T>): Promise<T> => {
    try { return await send(); } catch (error) { if (error instanceof NotSentError) notSent(); throw error; }
  };

  // Checks a buy against the gates and, when it passes, sends it once through the journal. Inside
  // the admission transaction the switch is read first, then the journal's unsettled orders - the
  // journal, not the caller, says what is unsettled - then the gates. The buy's guard rechecks the
  // switch, the day, the quote's age, the loss state and, last, the exchange's hours immediately
  // before the order is written.
  //
  // beforeSend, when given, runs once the gates approve and before the order is saved or written; a
  // reason it returns, or a failure, blocks the buy and gives its slot and reservation back. A Real
  // engine asks the venue's costs there, and checks a person's approval.
  async function placeBuy(journal: Pick<Journal, 'openExposure' | 'submitOpen' | 'tradeHistory'>, broker: Pick<BrokerAdapter, 'open'>, proposal: Proposal, inputs: Omit<CheckInputs, 'pending' | 'history'>,
    beforeSend?: (order: OpenOrder, costCents: number) => Promise<SendCheck>, preSendCheck?: () => boolean,
    // refusal names why preSendCheck refused when it is not the licensed feed's evidence; attribution is
    // saved with the intent, before anything is sent.
    extra: { refusal?: string; attribution?: Attribution } = {}) {
    if (inputs.liveBuySource?.kind === 'signed-strategy' && (!inputs.liveBuySource.strategyId || inputs.liveBuySource.strategyId !== extra.attribution?.strategyId)) {
      return { verdict: refuse(proposal, 3, 'Order attribution does not name the verified strategy'), intent: null };
    }
    const { verdict, approval, day } = decide(proposal, { ...inputs, pending: [] }, () => pendingFrom(journal, inputs.account), since => journal.tradeHistory(since));
    if (!verdict.approved) return { verdict, intent: null };
    const costCents = verdict.costCents;
    const oldestMarkMs = inputs.account.oldestMarkMs;
    const source = inputs.liveBuySource;
    if (source?.kind === 'approved-plan' && (!source.planId || source.planId !== extra.attribution?.planId)) {
      const reason = 'Buy attribution does not match the approved live plan ID';
      release(approval);
      logBlock(now(), 8, reason, proposal.symbol, costCents);
      return { verdict: { approved: false as const, gate: 8, gateName: GATES[7], reason, clamps: verdict.clamps }, intent: null };
    }
    let check: SendCheck = null;
    if (beforeSend) {
      try { check = await beforeSend(verdict.order, costCents); } catch (error) { check = `Check before sending failed: ${error instanceof Error ? error.message : 'unknown'}`; }
      if (typeof check === 'string') {
        const reason = check;
        release(approval);
        logBlock(now(), 8, reason, proposal.symbol, costCents);
        return { verdict: { approved: false as const, gate: 8, gateName: GATES[7], reason, clamps: verdict.clamps }, intent: null };
      }
    }
    const checks = buyGuard({ symbol: proposal.symbol, day, quoteAt: Date.parse(inputs.stock.quote!.at), oldestMarkMs, halved: verdict.clamps.some(clamp => clamp.gate === 7) });
    const inTime = approvedUntil(check);
    const guard = () => {
      checks(); inTime();
      if (inputs.liveBuySource) {
        let verified = false;
        try { verified = inputs.liveBuySource.verify() === true; } catch { /* unreadable evidence refuses the write */ }
        if (!verified) throw new NotSentError(inputs.liveBuySource.kind === 'signed-strategy'
          ? 'The signed strategy or its eligibility changed before the order write' : 'Live plan approval or chart condition changed before the order write');
        checks(); inTime();
      }
      if (preSendCheck) {
        let allowed = false;
        try { allowed = preSendCheck() === true; } catch { /* unreadable evidence refuses the write */ }
        if (!allowed) throw new NotSentError(extra.refusal ?? 'Licensed feed evidence changed before the order write');
        checks(); inTime();
      }
    };
    // The journal names the saved intent's id as the request id; its cost is saved under it, and the
    // buy's reservation passed to it, before anything is written, or the order is not sent.
    const intent = await submitApproved(approval, notSent => journal.submitOpen({
      open: (order: OpenOrder, requestId: string, link?: (orderId?: number) => void) => markNotSent(notSent, async () => {
        try { store.bindIntentCost(requestId, costCents, now(), approval); } catch { throw new NotSentError('The order\'s approved cost could not be saved'); }
        return broker.open(order, requestId, guardThen(guard, link));
      }),
    }, verdict.order, extra.attribution));
    return { verdict, intent };
  }

  // Runs a buy through every gate as placeBuy would, journal included, and throws every write away:
  // no approval is counted, nothing is reserved and nothing is sent. A person is asked to approve
  // only a buy that passes it, and an approved buy still runs placeBuy in full when it is sent.
  function previewBuy(journal: Pick<Journal, 'openExposure' | 'tradeHistory'>, proposal: Proposal, inputs: Omit<CheckInputs, 'pending' | 'history'>): Verdict {
    let verdict: Verdict;
    try {
      verdict = store.preview(() => decideInside(proposal, { ...inputs, pending: [] }, () => pendingFrom(journal, inputs.account), since => journal.tradeHistory(since)).verdict);
    } catch (error) {
      verdict = { approved: false, gate: 0, gateName: 'engine', reason: `Engine error: ${error instanceof Error ? error.message : 'unknown'}`, clamps: [] };
    }
    if (!verdict.approved) logBlock(now(), verdict.gate, verdict.reason, typeof proposal?.symbol === 'string' ? proposal.symbol : '?', proposal?.notionalCents);
    return verdict;
  }

  // A close passes the kill switch, the market gate, the daily order count and the churn brakes
  // only: it never adds exposure. A close made while the 10% drawdown halt is in force is the forced
  // liquidation the halt requires, so neither the daily count nor the brakes stop it, and it does not
  // count toward the day's orders. openedAt is when the app opened the position, null when it did not.
  function checkClose(position: HeldPosition, market: CloseMarket, openedAt: string | null | ((positionId: number) => string | null) = null): { approved: true } | { approved: false; gate: number; reason: string } {
    const decision = decideClose(position, market, 'ordinary', typeof openedAt === 'function' ? openedAt : () => openedAt);
    return decision.approved ? { approved: true } : { approved: false, gate: decision.gate, reason: decision.reason };
  }

  // A flatten close is approved only while flatten is on. Like a forced close it never adds
  // exposure and is not counted, so the day's order count cannot keep a position open under flatten.
  function decideClose(position: HeldPosition, market: CloseMarket, purpose: 'ordinary' | 'flatten', readOpenedAt: (positionId: number) => string | null): ({ approved: true; forced: boolean; flatten: boolean } | { approved: false; gate: number; reason: string }) & { approval: number | null; day: string } {
    const at = now();
    const day = londonDate(at);
    const switchState = killSwitch();
    let blocked = switchState.on ? { gate: 1, reason: `Kill switch on: ${switchState.reasons.join('; ')}` }
      : !positiveId(position?.positionId) || !isInstrumentKey(position.instrument) ? { gate: 0, reason: 'Invalid position' }
      : market?.instrument !== position.instrument ? { gate: 2, reason: 'Market inputs are for another stock' }
      : market.exchangeOpen !== true || !hoursOpen(position.symbol, now()) ? { gate: 2, reason: 'Exchange closed' }
      : market.currentlyTradable !== true ? { gate: 2, reason: 'The venue says the stock is not currently tradable' }
      : purpose === 'flatten' && !flattenActive() ? { gate: 1, reason: 'Flatten is not on' } : null;
    const block = (found: { gate: number; reason: string }) => {
      logBlock(at, found.gate, found.reason, typeof position?.symbol === 'string' ? position.symbol : '?', position?.valueCents, `close position ${position?.positionId}`);
      return { approved: false as const, ...found, approval: null, day };
    };
    if (blocked) return block(blocked);
    try {
      // As for a buy, the count is read and the approval written in one write transaction.
      return store.transaction(() => {
        // Only the saved halt itself exempts a close; other loss state, readable or not, plays no
        // part. A halt that cannot be read gives no exemption, so the close is counted.
        let forced = false;
        try { forced = store.lossHalted(); } catch { forced = false; }
        const flattening = purpose === 'flatten' && !forced;
        if (!forced && !flattening) {
          const ordersToday = store.ordersApprovedOn(day);
          if (ordersToday >= config.maxOrdersPerDay) return block({ gate: 8, reason: `${ordersToday} orders approved today, the most is ${config.maxOrdersPerDay}` });
          let openedAt: string | null;
          try { openedAt = readOpenedAt(position.positionId); } catch { return block({ gate: 9, reason: 'When the position opened cannot be read from the journal' }); }
          const orderTimes = store.approvedOrders(position.symbol, new Date(at.getTime() - HISTORY_LOOKBACK_MS).toISOString()).map(order => order.at);
          const brake = ownCloseBrake({ orderTimes, openedAt, now: at });
          if (brake) return block({ gate: 9, reason: brake });
        }
        const value = wholeCents(position.valueCents) ? position.valueCents : 0;
        const gate = forced ? 7 : flattening ? 1 : 8;
        const approval = store.logEvent(at, { kind: 'approve', gate, gateName: GATES[gate - 1], limit: forced ? 'forced close' : flattening ? 'flatten close' : 'close', symbol: position.symbol,
          beforeCents: value, afterCents: value, detail: `close position ${position.positionId}` });
        // Every close's row is handed back, the uncounted forced and flatten closes too: the churn brakes
        // count all of them, so one shown never sent must be released or it would hold the stock.
        return { approved: true as const, forced, flatten: flattening, approval, day };
      });
    } catch (error) {
      return block({ gate: 8, reason: `Engine error: ${error instanceof Error ? error.message : 'unknown'}` });
    }
  }

  // beforeSend, when given, runs once the close is approved and before it is saved or written; a
  // reason it returns, or a failure, blocks the close and gives its slot back. A Real engine checks
  // its hold and a person's approval there.
  async function placeClose(journal: Pick<Journal, 'submitClose' | 'openedAt'>, broker: Pick<BrokerAdapter, 'close'>, position: HeldPosition, market: CloseMarket, purpose: 'ordinary' | 'flatten' = 'ordinary',
    beforeSend?: () => Promise<SendCheck>) {
    const { approval, day, ...verdict } = decideClose(position, market, purpose, positionId => journal.openedAt(positionId));
    if (!verdict.approved) return { ...verdict, intent: null };
    let check: SendCheck = null;
    if (beforeSend) {
      try { check = await beforeSend(); } catch (error) { check = `Check before sending failed: ${error instanceof Error ? error.message : 'unknown'}`; }
      if (typeof check === 'string') {
        const reason = check;
        release(approval);
        logBlock(now(), 8, reason, position.symbol, position.valueCents, `close position ${position.positionId}`);
        return { approved: false as const, gate: 8, reason, intent: null };
      }
    }
    const checks = closeGuard({ symbol: position.symbol, day, forced: verdict.forced, flatten: verdict.flatten });
    const inTime = approvedUntil(check);
    const guard = () => { checks(); inTime(); };
    const intent = await submitApproved(approval, notSent => journal.submitClose({
      close: (positionId: number, instrument: InstrumentKey, requestId: string, link?: (orderId?: number) => void) => markNotSent(notSent, () => broker.close(positionId, instrument, requestId, guardThen(guard, link))),
    }, position.positionId, position.instrument!, position.symbol));
    return { approved: true as const, intent };
  }

  // Cancels one of the app's own resting orders under flatten. A cancel adds no exposure and is not
  // counted, but it is a write, so the kill switch and halt file block it at the check and again
  // immediately before it is written, and so does flatten being turned off in between.
  async function placeCancel(journal: Pick<Journal, 'submitCancel'>, broker: Pick<BrokerAdapter, 'cancel'>, target: { orderId: number; instrument: InstrumentKey; symbol: string }) {
    const at = now();
    const switchState = killSwitch();
    const reason = switchState.on ? `Kill switch on: ${switchState.reasons.join('; ')}`
      : !positiveId(target?.orderId) || !isInstrumentKey(target.instrument) ? 'Invalid order'
      : !flattenActive() ? 'Flatten is not on' : null;
    if (reason) {
      logBlock(at, reason === 'Invalid order' ? 0 : 1, reason, typeof target?.symbol === 'string' ? target.symbol : '?', 0, `cancel order ${target?.orderId}`);
      return { approved: false as const, gate: reason === 'Invalid order' ? 0 : 1, reason, intent: null };
    }
    try {
      store.logEvent(at, { kind: 'approve', gate: 1, gateName: GATES[0], limit: 'flatten cancel', symbol: target.symbol, beforeCents: 0, afterCents: 0, detail: `cancel order ${target.orderId}` });
    } catch (error) {
      const failed = `Engine error: ${error instanceof Error ? error.message : 'unknown'}`;
      logBlock(at, 1, failed, target.symbol, 0, `cancel order ${target.orderId}`);
      return { approved: false as const, gate: 1, reason: failed, intent: null };
    }
    const guard = () => {
      sendGuard();
      if (!flattenActive()) throw new NotSentError('Flatten has been turned off; the cancel needs a fresh check');
    };
    const intent = await journal.submitCancel({ cancel: (orderId: number, requestId: string) => broker.cancel(orderId, requestId, guard) }, target);
    return { approved: true as const, intent };
  }

  return { check, checkClose, placeBuy, previewBuy, placeClose, placeCancel, buyBrakeHold, markEquity, restart, killSwitch, setKillSwitch, flatten, setFlatten, events: store.events };
}

export type RiskEngine = ReturnType<typeof createRiskEngine>;
