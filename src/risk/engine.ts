import { statSync } from 'node:fs';
import { bps } from './config.ts';
import type { Rating, RiskConfig } from './config.ts';
import { londonDate } from './store.ts';
import type { LossState, RiskStore } from './store.ts';
import { NotSentError } from '../broker/transport.ts';
import type { OpenOrder, EtoroBroker } from '../broker/etoro.ts';
import type { Intent, Journal } from '../orders/journal.ts';
import { PRICE_PLACES, RATE_PLACES, UNIT_PLACES, exactDecimal, quoteCostCents, scaledDecimal, unitsForCents, unscaled } from '../money.ts';

// Conviction requests, risk disposes: a proposed buy passes eight gates in a fixed order, and each
// gate may only block it or shrink its size. Size a gate removes is never spent elsewhere; it stays
// cash. Every clamp and block is written to the clamp journal with its limit, stock, size before
// and size after. Any failure inside the engine, and any input it cannot read, blocks the order.
//
// Sizes, cash, equity and eToro's minimums are US cents. Prices stay in the quote's own unit, such
// as pence for a London stock, and usdPerQuoteUnit turns a price into dollars.

export interface Proposal {
  side: 'buy' | 'sell';
  symbol: string;
  instrumentId: number;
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

// Every market input names the eToro instrument it was read for, so inputs joined to the wrong
// stock block instead of passing for the stock ordered.
export interface StockInputs {
  symbol: string;
  instrumentId: number;
  exchangeOpen: boolean;
  // eToro's isCurrentlyTradable for the instrument.
  currentlyTradable: boolean;
  quote: { instrumentId: number; ask: number; bid: number; at: string } | null;
  // US dollars one unit of the quote's price is worth: exactly 1 for a stock quoted in dollars, the
  // pound's dollar rate divided by 100 for a London stock quoted in pence. At most 10 decimals.
  usdPerQuoteUnit: number | null;
  // From eToro's eligibility: the smallest position in US cents, the most units per order, and
  // whether fractional units are allowed.
  eligibility: { instrumentId: number; minimumCents: number | null; maxUnits: number | null; fractionalUnits: boolean } | null;
  // The code's own chart condition, computed from candles.
  chartCondition: boolean;
  // Jev's entry_match for the stock's latest chart check.
  entryMatch: number | null;
  // Screened news items about this stock.
  news: NewsItem[];
}

export interface HeldPosition {
  positionId: number;
  instrumentId: number | null;
  symbol: string;
  valueCents: number;
}

export interface AccountInputs {
  // When the portfolio these figures come from was read.
  at: string;
  equityCents: number;
  // eToro's credit less the holds for its open orders, as the broker's portfolio returns it.
  cashCents: number;
  // The order numbers whose holds are already out of cashCents.
  heldOrderIds: number[];
  positions: HeldPosition[];
}

export interface Plan {
  // London calendar day and market session the plan was written for.
  date: string;
  market: 'uk' | 'us';
  ratings: Record<string, Rating>;
}

// An open order sent earlier that the account snapshot may not show yet: unsettled, or filled after
// the snapshot was read. It counts as a position of its stock at the cost it was approved for.
export interface PendingOpen {
  instrumentId: number;
  notionalCents: number;
  orderId: number | null;
}

export interface CheckInputs {
  account: AccountInputs;
  stock: StockInputs;
  plan: Plan | null;
  pending: PendingOpen[];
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
  instrumentId: number;
  exchangeOpen: boolean;
  currentlyTradable: boolean;
}

export const GATES = ['kill switch', 'market open', 'fresh inputs', 'plan permits', 'two signals', 'size caps', 'loss rules', 'order shape'] as const;

// A gate blocks, or lists the clamps it applies in order, each to the size the one before left.
type GateResult = { block: string } | { clamps: { sizeCents: number; limit: string }[] } | null;

interface Context {
  config: RiskConfig;
  now: Date;
  proposal: Proposal;
  inputs: CheckInputs;
  killSwitch: { on: boolean; reasons: string[] };
  loss: LossState;
  ordersToday: number;
}

export const marketOf = (symbol: string): 'uk' | 'us' => symbol.toUpperCase().endsWith('.L') ? 'uk' : 'us';

const ONE_RATE = 10n ** BigInt(RATE_PLACES);
const pctOf = (cents: number, pct: number) => Math.floor(cents * bps(pct) / 10_000);
const wholeCents = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const positiveId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

function drawdownBps(loss: LossState, equityCents: number) {
  if (!loss.peakCents || loss.peakCents <= 0) return 0;
  return Math.max(0, Math.floor((loss.peakCents - equityCents) * 10_000 / loss.peakCents));
}

const GATE_CHECKS: ((ctx: Context, sizeCents: number) => GateResult)[] = [
  // 1 kill switch
  ({ killSwitch }) => killSwitch.on ? { block: `Kill switch on: ${killSwitch.reasons.join('; ')}` } : null,
  // 2 market open and eToro tradable, for the stock ordered
  ({ inputs, proposal }) => {
    if (inputs.stock.symbol !== proposal.symbol || inputs.stock.instrumentId !== proposal.instrumentId) return { block: 'Market inputs are for another stock' };
    if (inputs.stock.exchangeOpen !== true) return { block: 'Exchange closed' };
    if (inputs.stock.currentlyTradable !== true) return { block: 'eToro says the stock is not currently tradable' };
    return null;
  },
  // 3 fresh quote for the stock ordered and a plan from the current session
  ({ inputs, now, config, proposal }) => {
    const quote = inputs.stock.quote;
    const quoteAt = quote && typeof quote.at === 'string' ? Date.parse(quote.at) : NaN;
    if (!Number.isFinite(quoteAt)) return { block: 'No quote' };
    if (quote!.instrumentId !== proposal.instrumentId) return { block: 'Quote is for another stock' };
    const age = now.getTime() - quoteAt;
    if (age >= config.quoteMaxAgeSeconds * 1000) return { block: `Quote is ${Math.floor(age / 1000)} s old` };
    if (age < -config.quoteMaxAgeSeconds * 1000) return { block: 'Quote is dated in the future' };
    const plan = inputs.plan;
    if (!plan) return { block: 'No plan' };
    if (plan.date !== londonDate(now) || plan.market !== marketOf(proposal.symbol)) return { block: `Plan is for ${plan.date} ${plan.market}, not the current ${londonDate(now)} ${marketOf(proposal.symbol)} session` };
    return null;
  },
  // 4 plan rates the stock Buy or Overweight; buys only, so nothing opens a short
  ({ inputs, config, proposal }) => {
    if (proposal.side !== 'buy') return { block: 'Only buys are allowed; a sell would open a short' };
    const ratings = inputs.plan?.ratings;
    const rating = ratings && typeof ratings === 'object' && Object.hasOwn(ratings, proposal.symbol) ? ratings[proposal.symbol] : undefined;
    if (!rating || !config.buyRatings.includes(rating)) return { block: `Plan rates ${proposal.symbol} ${rating ?? 'nothing'}` };
    return null;
  },
  // 5 the code's chart condition and Jev's entry_match agree, and no recent news item contradicts
  // the stock or promotes it. News alone never buys: both chart signals are required.
  ({ inputs, config, now }) => {
    if (inputs.stock.chartCondition !== true) return { block: 'Chart condition is false' };
    const match = inputs.stock.entryMatch;
    if (typeof match !== 'number' || !(match >= config.entryMatchMin)) return { block: `Jev entry_match ${match ?? 'missing'} is under ${config.entryMatchMin}` };
    if (!Array.isArray(inputs.stock.news)) return { block: 'News for the stock cannot be read' };
    const since = now.getTime() - config.newsBlockMinutes * 60_000;
    for (const item of inputs.stock.news) {
      const at = item && typeof item.at === 'string' ? Date.parse(item.at) : NaN;
      // An item whose time cannot be read is treated as recent.
      if (Number.isFinite(at) && at < since) continue;
      if (typeof item?.contradicts !== 'number' || typeof item.promotional !== 'number') return { block: 'A news item on the stock has no readable scores' };
      if (!(item.contradicts < config.newsBlockScore)) return { block: `A news item from ${item.at} contradicts the stock (${item.contradicts})` };
      if (!(item.promotional < config.newsBlockScore)) return { block: `A news item from ${item.at} is promotional (${item.promotional})` };
    }
    return null;
  },
  // 6 size caps: one position per stock, the position count, per stock, gross
  ({ inputs, config, proposal }, sizeCents) => {
    const { equityCents, positions } = inputs.account;
    if (!Array.isArray(positions) || !Array.isArray(inputs.pending)) return { block: 'Positions or unsettled orders cannot be read' };
    if (positions.some(item => !positiveId(item?.instrumentId) || !wholeCents(item.valueCents)) ||
        inputs.pending.some(item => !positiveId(item?.instrumentId) || !wholeCents(item.notionalCents) || (item.orderId !== null && !positiveId(item.orderId)))) {
      return { block: 'A position or unsettled order has no readable stock or value' };
    }
    const heldIds = new Set(positions.map(item => item.instrumentId));
    if (heldIds.has(proposal.instrumentId) || inputs.pending.some(item => item.instrumentId === proposal.instrumentId)) return { block: `${proposal.symbol} already has a position or an unsettled order` };
    // Each position counts, two in one stock included; an unsettled order counts unless its stock
    // is already held, where it may be the same position.
    const count = positions.length + inputs.pending.filter(item => !heldIds.has(item.instrumentId)).length;
    if (count >= config.maxPositions) return { block: `${count} positions open, the most is ${config.maxPositions}` };
    const grossCents = positions.reduce((sum, item) => sum + item.valueCents, 0) + inputs.pending.reduce((sum, item) => sum + item.notionalCents, 0);
    const room = pctOf(equityCents, config.grossPct) - grossCents;
    if (room <= 0) return { block: `Gross exposure is at ${config.grossPct}% of equity` };
    const clamps: { sizeCents: number; limit: string }[] = [];
    const perStock = pctOf(equityCents, config.perStockPct);
    if (sizeCents > perStock) clamps.push({ sizeCents: (sizeCents = perStock), limit: `${config.perStockPct}% of equity per stock` });
    if (sizeCents > room) clamps.push({ sizeCents: room, limit: `${config.grossPct}% of equity gross` });
    return clamps.length > 0 ? { clamps } : null;
  },
  // 7 loss rules: a day loss pauses buys for the rest of the day, a deep drawdown halts, a
  // smaller one halves the size
  ({ inputs, config, now, loss }, sizeCents) => {
    if (loss.halted) return { block: `Halted after a ${config.drawdownHaltPct}% drawdown until restarted` };
    if (loss.pausedDay === londonDate(now)) return { block: `Buys paused after a ${config.dayLossPausePct}% day loss until the next day` };
    if (drawdownBps(loss, inputs.account.equityCents) >= bps(config.drawdownHalvePct)) return { clamps: [{ sizeCents: Math.floor(sizeCents / 2), limit: `${config.drawdownHalvePct}% drawdown halves sizes` }] };
    return null;
  },
  // 8 order shape: the daily order count of buys and closes, the limit inside eToro's band, and leverage 1, so the
  // size fits in the cash not already promised to unsettled orders
  ({ inputs, config, proposal, ordersToday }, sizeCents) => {
    if (ordersToday >= config.maxOrdersPerDay) return { block: `${ordersToday} orders approved today, the most is ${config.maxOrdersPerDay}` };
    const ask = exactDecimal(inputs.stock.quote!.ask, 8);
    const limit = exactDecimal(proposal.limitRate, 8);
    if (ask === null || limit === null) return { block: 'Ask or limit cannot be read' };
    const band = BigInt(bps(config.limitBandPct));
    if (limit * 10_000n > ask * (10_000n + band) || limit * 10_000n < ask * (10_000n - band)) return { block: `Limit ${proposal.limitRate} is outside ${config.limitBandPct}% of the ask ${inputs.stock.quote!.ask}` };
    const { cashCents, heldOrderIds, positions } = inputs.account;
    if (!wholeCents(cashCents) || !Array.isArray(heldOrderIds) || heldOrderIds.some(id => !positiveId(id))) return { block: 'Cash or the orders it already holds for cannot be read' };
    // eToro's cash already leaves out the holds it shows and the cost of positions it shows, so an
    // unsettled order is taken from cash only when the account shows neither its hold nor its stock.
    const heldStocks = new Set(positions.map(item => item.instrumentId));
    const promised = inputs.pending.filter(item => !heldStocks.has(item.instrumentId) && !(item.orderId !== null && heldOrderIds.includes(item.orderId)))
      .reduce((sum, item) => sum + item.notionalCents, 0);
    const free = cashCents - promised;
    if (free <= 0) return { block: 'No cash left after unsettled orders' };
    if (sizeCents > free) return { clamps: [{ sizeCents: free, limit: `leverage ${config.leverage}: cash left after unsettled orders` }] };
    return null;
  },
];

export interface EngineOptions {
  config: RiskConfig;
  store: RiskStore;
  haltFile: string;
  now?: () => Date;
}

export function createRiskEngine({ config, store, haltFile, now = () => new Date() }: EngineOptions) {
  // A halt file, or a switch state that cannot be read or is anything but a plain on or off, counts
  // as on.
  function killSwitch(): { on: boolean; reasons: string[] } {
    const reasons: string[] = [];
    try { statSync(haltFile); reasons.push(`halt file ${haltFile} exists`); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') reasons.push(`halt file ${haltFile} cannot be read`);
    }
    try {
      const button = store.get('killSwitch');
      if (button === undefined) { /* never switched */ } else if (button === null || typeof button !== 'object' || typeof (button as { on?: unknown }).on !== 'boolean') {
        reasons.push('switch state cannot be read');
      } else if ((button as { on: boolean }).on) reasons.push(`switched on by ${(button as { by?: unknown }).by} at ${(button as { at?: unknown }).at}`);
    } catch { reasons.push('switch state cannot be read'); }
    return { on: reasons.length > 0, reasons };
  }

  // Given to the broker so the switch is read again immediately before an order is written to
  // eToro: an order waiting for credentials or the request budget when the switch engages is not
  // sent, and the journal records it as not sent.
  function sendGuard() {
    const switchState = killSwitch();
    if (switchState.on) throw new NotSentError(`Kill switch on: ${switchState.reasons.join('; ')}`);
  }

  function setKillSwitch(on: boolean, by: string) {
    store.set('killSwitch', { on, by, at: now().toISOString() });
  }

  // Records the account's equity for the loss rules and returns their state. It is called before
  // every check and by the trading loop on each portfolio read. While halted it lists every open
  // position to close.
  function markEquity(account: AccountInputs, at = now()) {
    const equity = account.equityCents;
    if (!Number.isSafeInteger(equity) || equity <= 0) throw new RangeError('Equity must be a positive whole number of cents');
    const loss = store.transaction(() => {
      const day = londonDate(at);
      const state = store.lossState();
      if (state.day !== day) { store.set('loss.day', day); store.set('loss.dayStart', equity); state.day = day; state.dayStartCents = equity; }
      const peak = Math.max(state.peakCents ?? equity, equity);
      if (peak !== state.peakCents) store.set('loss.peak', peak);
      if (equity * 10_000 <= state.dayStartCents! * (10_000 - bps(config.dayLossPausePct)) && state.pausedDay !== day) store.set('loss.pausedDay', day);
      if (!state.halted && (peak - equity) * 10_000 >= peak * bps(config.drawdownHaltPct)) store.set('loss.halted', true);
      return store.lossState();
    });
    return { ...loss, drawdownBps: drawdownBps(loss, equity), closeAll: loss.halted ? account.positions : [] };
  }

  // A person's restart after a halt: the halt clears, and the drawdown is measured from the equity
  // at restart so the old peak does not halt again at once. A day-loss pause on the same London
  // day still holds until the next day.
  function restart(equityCents: number) {
    if (!Number.isSafeInteger(equityCents) || equityCents <= 0) throw new RangeError('Equity must be a positive whole number of cents');
    store.transaction(() => { store.set('loss.halted', false); store.set('loss.peak', equityCents); });
  }

  function logBlock(at: Date, gate: number, reason: string, symbol: string, sizeCents: number, detail: string | null = null) {
    try { store.logEvent(at, { kind: 'block', gate, gateName: GATES[gate - 1] ?? 'engine', limit: reason, symbol, beforeCents: wholeCents(sizeCents) ? sizeCents : 0, afterCents: 0, detail }); } catch { /* the block stands whether or not it was logged */ }
  }

  function refuse(proposal: Proposal, gate: number, reason: string): Verdict {
    const size = Number.isSafeInteger(proposal?.notionalCents) ? proposal.notionalCents : 0;
    logBlock(now(), gate, reason, typeof proposal?.symbol === 'string' ? proposal.symbol : '?', size);
    return { approved: false, gate, gateName: GATES[gate - 1] ?? 'engine', reason, clamps: [] };
  }

  function check(proposal: Proposal, inputs: CheckInputs): Verdict {
    const at = now();
    const clamps: Clamp[] = [];
    const symbol = typeof proposal?.symbol === 'string' ? proposal.symbol : '?';
    const block = (gate: number, reason: string, sizeCents: number): Verdict => {
      logBlock(at, gate, reason, symbol, sizeCents);
      return { approved: false, gate, gateName: GATES[gate - 1] ?? 'engine', reason, clamps };
    };
    let size = Number.isSafeInteger(proposal?.notionalCents) ? proposal.notionalCents : 0;
    let gate = 0;
    try {
      // The kill switch is read before anything else can fail, so an engaged switch is always the
      // reason reported.
      const switchState = killSwitch();
      if (switchState.on) return block(1, `Kill switch on: ${switchState.reasons.join('; ')}`, size);
      if (typeof proposal.symbol !== 'string' || !Number.isSafeInteger(proposal.notionalCents) || proposal.notionalCents <= 0 || !positiveId(proposal.instrumentId)) return block(0, 'Invalid proposal', size);
      const ctx: Context = { config, now: at, proposal, inputs, killSwitch: switchState, loss: null!, ordersToday: 0 };
      ctx.loss = markEquity(inputs.account, at);
      ctx.ordersToday = store.ordersApprovedOn(londonDate(at));
      for (gate = 1; gate <= GATE_CHECKS.length; gate++) {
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
      const order = shapeOrder(proposal, size, inputs.stock);
      if ('block' in order) return block(8, order.block, size);
      if (order.costCents > size) return block(8, 'Order would cost more than the size left', size);
      if (order.costCents < size) {
        clamps.push({ gate: 8, gateName: GATES[7], limit: order.limit, beforeCents: size, afterCents: order.costCents });
        store.logEvent(at, { kind: 'clamp', gate: 8, gateName: GATES[7], limit: order.limit, symbol, beforeCents: size, afterCents: order.costCents, detail: null });
      }
      store.logEvent(at, { kind: 'approve', gate: 8, gateName: GATES[7], limit: 'buy', symbol, beforeCents: proposal.notionalCents, afterCents: order.costCents,
        detail: JSON.stringify(order.order) });
      return { approved: true, order: order.order, costCents: order.costCents, clamps };
    } catch (error) {
      return block(gate, `Engine error: ${error instanceof Error ? error.message : 'unknown'}`, size);
    }
  }

  // Turns the approved size into units that cost no more than it in US dollars, inside eToro's unit
  // maximum and minimum position, with the stop and target set from the limit in the quote's unit.
  function shapeOrder(proposal: Proposal, sizeCents: number, stock: StockInputs): { block: string } | { order: OpenOrder; costCents: number; limit: string } {
    const eligibility = stock.eligibility;
    if (!eligibility || !wholeCents(eligibility.minimumCents) || typeof eligibility.fractionalUnits !== 'boolean') return { block: 'No readable eToro eligibility for the stock' };
    if (eligibility.instrumentId !== proposal.instrumentId) return { block: 'eToro eligibility is for another stock' };
    const maxUnits = typeof eligibility.maxUnits === 'number' && eligibility.maxUnits > 0 ? scaledDecimal(eligibility.maxUnits, UNIT_PLACES).value : 0n;
    if (maxUnits <= 0n) return { block: 'No readable eToro unit maximum for the stock' };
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
    if (units > maxUnits) { units = eligibility.fractionalUnits ? maxUnits : maxUnits - maxUnits % whole; limit = `eToro's ${eligibility.maxUnits} units per order`; }
    if (units <= 0n) return { block: 'Size buys no units' };
    const cost = quoteCostCents(units, limitTicks, rate);
    if (cost.ceil > BigInt(Number.MAX_SAFE_INTEGER)) return { block: 'Size is too large to compute' };
    if (cost.floor < BigInt(eligibility.minimumCents)) return { block: `Size US$${(Number(cost.floor) / 100).toFixed(2)} is under eToro's minimum US$${(eligibility.minimumCents / 100).toFixed(2)}` };
    const stop = limitTicks * BigInt(10_000 - bps(config.stopLossPct)) / 10_000n;
    const target = (limitTicks * BigInt(10_000 + bps(config.takeProfitPct)) + 9_999n) / 10_000n;
    if (stop <= 0n || stop >= limitTicks || target <= limitTicks) return { block: 'Stop or target cannot be set' };
    return { costCents: Number(cost.ceil), limit, order: { symbol: proposal.symbol, instrumentId: proposal.instrumentId, units: unscaled(units, UNIT_PLACES),
      limitRate: unscaled(limitTicks, PRICE_PLACES), stopLossRate: unscaled(stop, PRICE_PLACES), takeProfitRate: unscaled(target, PRICE_PLACES) } };
  }

  // The opens the account snapshot may not show yet: those the journal holds unsettled, and those
  // it saw fill after the snapshot was read whose position the snapshot does not list. Each counts
  // at the dollar cost saved for its own intent; one without a saved cost blocks every buy.
  function pendingFrom(journal: Pick<Journal, 'unresolved' | 'openFilledSince'>, account: AccountInputs): PendingOpen[] {
    const snapshotAt = typeof account?.at === 'string' ? Date.parse(account.at) : NaN;
    if (!Number.isFinite(snapshotAt) || !Array.isArray(account.positions)) throw new Error('The account snapshot has no readable time');
    const shown = new Set(account.positions.map(item => item?.positionId));
    const opens = [...journal.unresolved().filter((intent: Intent) => intent.kind === 'open'),
      ...journal.openFilledSince(new Date(snapshotAt).toISOString()).filter(intent => intent.positionId === null || !shown.has(intent.positionId))];
    return opens.map(intent => {
      const payload = intent.payload as OpenOrder;
      const cost = store.intentCost(intent.id);
      if (cost === null || !positiveId(payload.instrumentId)) throw new Error(`Order ${intent.id} has no saved cost`);
      return { instrumentId: payload.instrumentId, notionalCents: cost, orderId: intent.orderId };
    });
  }

  // Checks a buy against the gates with the journal's unsettled orders and, when it passes, sends
  // it once through the journal. The journal, not the caller, says what is unsettled. The switch is
  // read once for the decision, and again by the broker immediately before the order is written.
  async function placeBuy(journal: Pick<Journal, 'unresolved' | 'openFilledSince' | 'submitOpen'>, broker: Pick<EtoroBroker, 'open'>, proposal: Proposal, inputs: Omit<CheckInputs, 'pending'>) {
    const switchState = killSwitch();
    let verdict: Verdict;
    if (switchState.on) verdict = refuse(proposal, 1, `Kill switch on: ${switchState.reasons.join('; ')}`);
    else {
      let pending: PendingOpen[] | null = null;
      try { pending = pendingFrom(journal, inputs.account); } catch { /* an unreadable journal blocks below */ }
      verdict = pending ? check(proposal, { ...inputs, pending }) : refuse(proposal, 6, 'Unsettled orders cannot be read from the journal');
    }
    if (!verdict.approved) return { verdict, intent: null };
    const costCents = verdict.costCents;
    // The journal names the saved intent's id as the request id; its cost is saved under it before
    // anything is written, or the order is not sent.
    const guarded = {
      open: (order: OpenOrder, requestId: string) => {
        try { store.bindIntentCost(requestId, costCents, now()); } catch { throw new NotSentError('The order\'s approved cost could not be saved'); }
        return broker.open(order, requestId, sendGuard);
      },
    };
    return { verdict, intent: await journal.submitOpen(guarded, verdict.order) };
  }

  // A close passes the kill switch, the market gate and the daily order count only: it never adds
  // exposure. A close made while the 10% drawdown halt is in force is the forced liquidation the
  // halt requires, so the daily count never stops it and it does not count toward it.
  function checkClose(position: HeldPosition, market: CloseMarket): { approved: true } | { approved: false; gate: number; reason: string } {
    const at = now();
    const switchState = killSwitch();
    let blocked = switchState.on ? { gate: 1, reason: `Kill switch on: ${switchState.reasons.join('; ')}` }
      : !positiveId(position?.positionId) || !positiveId(position.instrumentId) ? { gate: 0, reason: 'Invalid position' }
      : market?.instrumentId !== position.instrumentId ? { gate: 2, reason: 'Market inputs are for another stock' }
      : market.exchangeOpen !== true ? { gate: 2, reason: 'Exchange closed' }
      : market.currentlyTradable !== true ? { gate: 2, reason: 'eToro says the stock is not currently tradable' } : null;
    let forced = false;
    if (!blocked) {
      // Saved loss state that cannot be read gives no halt to exempt the close, so it is counted.
      try { forced = store.lossState().halted; } catch { forced = false; }
      if (!forced) {
        try {
          const ordersToday = store.ordersApprovedOn(londonDate(at));
          if (ordersToday >= config.maxOrdersPerDay) blocked = { gate: 8, reason: `${ordersToday} orders approved today, the most is ${config.maxOrdersPerDay}` };
        } catch (error) { blocked = { gate: 8, reason: `Engine error: ${error instanceof Error ? error.message : 'unknown'}` }; }
      }
    }
    if (blocked) {
      logBlock(at, blocked.gate, blocked.reason, typeof position?.symbol === 'string' ? position.symbol : '?', position?.valueCents, `close position ${position?.positionId}`);
      return { approved: false, ...blocked };
    }
    store.logEvent(at, { kind: 'approve', gate: forced ? 7 : 8, gateName: forced ? GATES[6] : GATES[7], limit: forced ? 'forced close' : 'close', symbol: position.symbol,
      beforeCents: wholeCents(position.valueCents) ? position.valueCents : 0, afterCents: wholeCents(position.valueCents) ? position.valueCents : 0, detail: `close position ${position.positionId}` });
    return { approved: true };
  }

  async function placeClose(journal: Pick<Journal, 'submitClose'>, broker: Pick<EtoroBroker, 'close'>, position: HeldPosition, market: CloseMarket) {
    const verdict = checkClose(position, market);
    if (!verdict.approved) return { ...verdict, intent: null };
    const guarded = { close: (positionId: number, instrumentId: number, requestId: string) => broker.close(positionId, instrumentId, requestId, sendGuard) };
    return { approved: true as const, intent: await journal.submitClose(guarded, position.positionId, position.instrumentId!) };
  }

  return { check, checkClose, placeBuy, placeClose, markEquity, restart, killSwitch, setKillSwitch, events: store.events };
}

export type RiskEngine = ReturnType<typeof createRiskEngine>;
