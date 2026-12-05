import { statSync } from 'node:fs';
import { bps } from './config.ts';
import type { Rating, RiskConfig } from './config.ts';
import { londonDate } from './store.ts';
import type { LossState, RiskStore } from './store.ts';
import { limitSize } from '../money.ts';
import type { OpenOrder, EtoroBroker } from '../broker/etoro.ts';
import type { Intent, Journal } from '../orders/journal.ts';

// Conviction requests, risk disposes: a proposed buy passes eight gates in a fixed order, and each
// gate may only block it or shrink its size. Size a gate removes is never spent elsewhere; it stays
// cash. Every clamp and block is written to the clamp journal with its limit, stock, size before
// and size after. Any failure inside the engine blocks the order.

export interface Proposal {
  side: 'buy' | 'sell';
  symbol: string;
  instrumentId: number;
  // The size the strategy asks for, in whole US cents.
  notionalCents: number;
  limitRate: number;
}

export interface NewsItem {
  at: string;
  contradicts: number;
  promotional: number;
}

export interface StockInputs {
  exchangeOpen: boolean;
  // eToro's isCurrentlyTradable for the instrument.
  currentlyTradable: boolean;
  quote: { ask: number; bid: number; at: string } | null;
  // From eToro's eligibility: the smallest position in cents, the most units per order, and
  // whether fractional units are allowed.
  eligibility: { minimumCents: number; maxUnits: number; fractionalUnits: boolean } | null;
  // The code's own chart condition, computed from candles.
  chartCondition: boolean;
  // Jev's entry_match for the stock's latest chart check.
  entryMatch: number | null;
  // Screened news items about this stock.
  news: NewsItem[];
}

export interface HeldPosition {
  positionId: number;
  instrumentId: number;
  symbol: string;
  valueCents: number;
}

export interface AccountInputs {
  equityCents: number;
  cashCents: number;
  positions: HeldPosition[];
}

export interface Plan {
  // London calendar day and market session the plan was written for.
  date: string;
  market: 'uk' | 'us';
  ratings: Record<string, Rating>;
}

// An open order sent earlier whose outcome is not settled. It may have filled, so it counts as a
// position of its stock at its full cost.
export interface PendingOpen {
  instrumentId: number;
  notionalCents: number;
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
  buysToday: number;
}

export const marketOf = (symbol: string): 'uk' | 'us' => symbol.toUpperCase().endsWith('.L') ? 'uk' : 'us';

// A non-negative JSON number as a BigInt scaled by 10^places, cut toward zero, without float maths.
function scaled(value: number, places: number): bigint {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new RangeError('Invalid number');
  const [mantissa, exponent = '0'] = String(value).toLowerCase().split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  const shift = Number(exponent) - fraction.length + places;
  const digits = BigInt(whole + fraction);
  return shift >= 0 ? digits * 10n ** BigInt(shift) : digits / 10n ** BigInt(-shift);
}

const fixed = (value: bigint, places: number) => {
  const text = value.toString().padStart(places + 1, '0');
  return `${text.slice(0, -places)}.${text.slice(-places)}`.replace(/\.?0+$/, '');
};

const pctOf = (cents: number, pct: number) => Math.floor(cents * bps(pct) / 10_000);

// Exposure already held or possibly held: open positions plus unsettled opens.
function exposure(inputs: CheckInputs) {
  const instruments = new Set([...inputs.account.positions.map(item => item.instrumentId), ...inputs.pending.map(item => item.instrumentId)]);
  const grossCents = inputs.account.positions.reduce((sum, item) => sum + item.valueCents, 0) + inputs.pending.reduce((sum, item) => sum + item.notionalCents, 0);
  return { instruments, grossCents };
}

function drawdownBps(loss: LossState, equityCents: number) {
  if (!loss.peakCents || loss.peakCents <= 0) return 0;
  return Math.max(0, Math.floor((loss.peakCents - equityCents) * 10_000 / loss.peakCents));
}

const GATE_CHECKS: ((ctx: Context, sizeCents: number) => GateResult)[] = [
  // 1 kill switch
  ({ killSwitch }) => killSwitch.on ? { block: `Kill switch on: ${killSwitch.reasons.join('; ')}` } : null,
  // 2 market open and eToro tradable
  ({ inputs }) => {
    if (inputs.stock.exchangeOpen !== true) return { block: 'Exchange closed' };
    if (inputs.stock.currentlyTradable !== true) return { block: 'eToro says the stock is not currently tradable' };
    return null;
  },
  // 3 fresh quote and a plan from the current session
  ({ inputs, now, config, proposal }) => {
    const quoteAt = inputs.stock.quote ? Date.parse(inputs.stock.quote.at) : NaN;
    if (!Number.isFinite(quoteAt)) return { block: 'No quote' };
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
    const rating = inputs.plan?.ratings[proposal.symbol];
    if (!rating || !config.buyRatings.includes(rating)) return { block: `Plan rates ${proposal.symbol} ${rating ?? 'nothing'}` };
    return null;
  },
  // 5 the code's chart condition and Jev's entry_match agree, and no recent news item contradicts
  // the stock or promotes it. News alone never buys: both chart signals are required.
  ({ inputs, config, now }) => {
    if (inputs.stock.chartCondition !== true) return { block: 'Chart condition is false' };
    const match = inputs.stock.entryMatch;
    if (typeof match !== 'number' || !(match >= config.entryMatchMin)) return { block: `Jev entry_match ${match ?? 'missing'} is under ${config.entryMatchMin}` };
    const since = now.getTime() - config.newsBlockMinutes * 60_000;
    for (const item of inputs.stock.news) {
      const at = Date.parse(item.at);
      // An item whose time cannot be read is treated as recent.
      if (Number.isFinite(at) && at < since) continue;
      if (!(item.contradicts < config.newsBlockScore)) return { block: `A news item from ${item.at} contradicts the stock (${item.contradicts})` };
      if (!(item.promotional < config.newsBlockScore)) return { block: `A news item from ${item.at} is promotional (${item.promotional})` };
    }
    return null;
  },
  // 6 size caps: per stock, gross, position count, one position per stock
  ({ inputs, config, proposal }, sizeCents) => {
    const { equityCents } = inputs.account;
    if (!Number.isSafeInteger(equityCents) || equityCents <= 0) return { block: 'No positive equity' };
    const held = [...inputs.account.positions.map(item => item.valueCents), ...inputs.pending.map(item => item.notionalCents)];
    if (held.some(cents => !Number.isSafeInteger(cents) || cents < 0)) return { block: 'A position or unsettled order has no readable value' };
    const { instruments, grossCents } = exposure(inputs);
    if (instruments.has(proposal.instrumentId)) return { block: `${proposal.symbol} already has a position or an unsettled order` };
    if (instruments.size >= config.maxPositions) return { block: `${instruments.size} positions open, the most is ${config.maxPositions}` };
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
  // 8 order shape: leverage 1 so cash bounds the size, the limit inside eToro's band, and the
  // daily order count
  ({ inputs, config, proposal, buysToday }, sizeCents) => {
    if (buysToday >= config.maxOrdersPerDay) return { block: `${buysToday} buys approved today, the most is ${config.maxOrdersPerDay}` };
    const ask = scaled(inputs.stock.quote!.ask, 8);
    const limit = scaled(proposal.limitRate, 8);
    const band = BigInt(bps(config.limitBandPct));
    if (ask <= 0n || limit * 10_000n > ask * (10_000n + band) || limit * 10_000n < ask * (10_000n - band)) return { block: `Limit ${proposal.limitRate} is outside ${config.limitBandPct}% of the ask ${inputs.stock.quote!.ask}` };
    const cash = inputs.account.cashCents;
    if (!Number.isSafeInteger(cash) || cash <= 0) return { block: 'No cash' };
    if (sizeCents > cash) return { clamps: [{ sizeCents: cash, limit: `leverage ${config.leverage}: available cash` }] };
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
  // A halt file or a switch state that cannot be read counts as on.
  function killSwitch(): { on: boolean; reasons: string[] } {
    const reasons: string[] = [];
    try { statSync(haltFile); reasons.push(`halt file ${haltFile} exists`); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') reasons.push(`halt file ${haltFile} cannot be read`);
    }
    try {
      const button = store.get('killSwitch') as { on: boolean; by: string; at: string } | null;
      if (button?.on) reasons.push(`switched on by ${button.by} at ${button.at}`);
    } catch { reasons.push('switch state cannot be read'); }
    return { on: reasons.length > 0, reasons };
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

  // The captain's restart after a halt: buys may resume, and the drawdown is measured from the
  // equity at restart so the old peak does not halt again at once.
  function restart(equityCents: number) {
    if (!Number.isSafeInteger(equityCents) || equityCents <= 0) throw new RangeError('Equity must be a positive whole number of cents');
    store.transaction(() => { store.set('loss.halted', false); store.set('loss.peak', equityCents); });
  }

  function logBlock(at: Date, gate: number, reason: string, symbol: string, sizeCents: number, detail: string | null = null) {
    try { store.logEvent(at, { kind: 'block', gate, gateName: GATES[gate - 1] ?? 'engine', limit: reason, symbol, beforeCents: sizeCents, afterCents: 0, detail }); } catch { /* the block stands whether or not it was logged */ }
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
    const before = Number.isSafeInteger(proposal?.notionalCents) ? proposal.notionalCents : 0;
    const block = (gate: number, reason: string, sizeCents: number): Verdict => {
      logBlock(at, gate, reason, symbol, sizeCents);
      return { approved: false, gate, gateName: GATES[gate - 1] ?? 'engine', reason, clamps };
    };
    let size = before;
    let gate = 0;
    try {
      // The kill switch is read before anything else can fail, so an engaged switch is always the
      // reason reported.
      const switchState = killSwitch();
      if (switchState.on) return block(1, `Kill switch on: ${switchState.reasons.join('; ')}`, size);
      if (!Number.isSafeInteger(proposal.notionalCents) || proposal.notionalCents <= 0 || !Number.isSafeInteger(proposal.instrumentId) || proposal.instrumentId <= 0) return block(0, 'Invalid proposal', size);
      const ctx: Context = { config, now: at, proposal, inputs, killSwitch: switchState, loss: null!, buysToday: 0 };
      ctx.loss = markEquity(inputs.account, at);
      ctx.buysToday = store.buysApprovedOn(londonDate(at));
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
      if (order.costCents < size) {
        const limit = order.limit;
        clamps.push({ gate: 8, gateName: GATES[7], limit, beforeCents: size, afterCents: order.costCents });
        store.logEvent(at, { kind: 'clamp', gate: 8, gateName: GATES[7], limit, symbol, beforeCents: size, afterCents: order.costCents, detail: null });
      }
      if (order.costCents > before) return block(8, 'Order would cost more than proposed', size);
      store.logEvent(at, { kind: 'approve', gate: 8, gateName: GATES[7], limit: 'buy', symbol, beforeCents: before, afterCents: order.costCents,
        detail: JSON.stringify(order.order) });
      return { approved: true, order: order.order, costCents: order.costCents, clamps };
    } catch (error) {
      return block(gate, `Engine error: ${error instanceof Error ? error.message : 'unknown'}`, size);
    }
  }

  // Turns the approved size into units that cost no more than it, inside eToro's unit maximum and
  // minimum position, with the stop and target set from the limit.
  function shapeOrder(proposal: Proposal, sizeCents: number, stock: StockInputs): { block: string } | { order: OpenOrder; costCents: number; limit: string } {
    const eligibility = stock.eligibility;
    if (!eligibility) return { block: 'No eToro eligibility for the stock' };
    const limitTicks = scaled(proposal.limitRate, 4);
    if (limitTicks <= 0n || scaled(proposal.limitRate, 12) !== limitTicks * 10n ** 8n) return { block: 'Limit must be a price with at most 4 decimal places' };
    let units = BigInt(sizeCents) * 10n ** 8n / limitTicks;
    let limit = 'units rounded down to 6 decimal places';
    if (!eligibility.fractionalUnits) { units -= units % 1_000_000n; limit = 'whole units only'; }
    const maxUnits = scaled(eligibility.maxUnits, 6);
    if (units > maxUnits) { units = eligibility.fractionalUnits ? maxUnits : maxUnits - maxUnits % 1_000_000n; limit = `eToro's ${eligibility.maxUnits} units per order`; }
    if (units <= 0n) return { block: 'Size buys no units' };
    const priceText = fixed(limitTicks, 4);
    const size = limitSize(fixed(units, 6), priceText, eligibility.maxUnits);
    if (size.notionalCeilingCents < eligibility.minimumCents) return { block: `Size US$${(size.notionalCeilingCents / 100).toFixed(2)} is under eToro's minimum US$${(eligibility.minimumCents / 100).toFixed(2)}` };
    const stop = limitTicks * BigInt(10_000 - bps(config.stopLossPct)) / 10_000n;
    const targetProduct = limitTicks * BigInt(10_000 + bps(config.takeProfitPct));
    const target = (targetProduct + 9_999n) / 10_000n;
    if (stop <= 0n || stop >= limitTicks || target <= limitTicks) return { block: 'Stop or target cannot be set' };
    return { costCents: size.notionalCeilingCents, limit, order: { symbol: proposal.symbol, instrumentId: proposal.instrumentId, units: size.units, limitRate: size.limitRate,
      stopLossRate: Number(fixed(stop, 4)), takeProfitRate: Number(fixed(target, 4)) } };
  }

  // The unsettled opens the journal holds, each at the most it can cost.
  function pendingFrom(journal: Pick<Journal, 'unresolved'>): PendingOpen[] {
    return journal.unresolved().filter((intent: Intent) => intent.kind === 'open').map(intent => {
      const payload = intent.payload as OpenOrder;
      const units = scaled(payload.units, 6);
      const price = scaled(payload.limitRate, 4);
      return { instrumentId: payload.instrumentId, notionalCents: Number((units * price + 99_999_999n) / 100_000_000n) };
    });
  }

  // Checks a buy against the gates with the journal's unsettled orders and, when it passes, sends
  // it once through the journal. The journal, not the caller, says what is unsettled.
  async function placeBuy(journal: Pick<Journal, 'unresolved' | 'submitOpen'>, broker: Pick<EtoroBroker, 'open'>, proposal: Proposal, inputs: Omit<CheckInputs, 'pending'>) {
    let pending: PendingOpen[] | null = null;
    try { pending = pendingFrom(journal); } catch { /* an unreadable journal blocks below */ }
    const verdict = pending ? check(proposal, { ...inputs, pending }) : refuse(proposal, 6, 'Unsettled orders cannot be read from the journal');
    if (!verdict.approved) return { verdict, intent: null };
    return { verdict, intent: await journal.submitOpen(broker, verdict.order) };
  }

  // A close passes the kill switch and the market gate only: it never adds exposure.
  async function placeClose(journal: Pick<Journal, 'submitClose'>, broker: Pick<EtoroBroker, 'close'>, position: HeldPosition, stock: Pick<StockInputs, 'exchangeOpen' | 'currentlyTradable'>) {
    const at = now();
    const switchState = killSwitch();
    const blocked = switchState.on ? { gate: 1, reason: `Kill switch on: ${switchState.reasons.join('; ')}` }
      : stock.exchangeOpen !== true ? { gate: 2, reason: 'Exchange closed' }
      : stock.currentlyTradable !== true ? { gate: 2, reason: 'eToro says the stock is not currently tradable' } : null;
    if (blocked) {
      logBlock(at, blocked.gate, blocked.reason, position.symbol, position.valueCents, `close position ${position.positionId}`);
      return { approved: false as const, ...blocked, intent: null };
    }
    store.logEvent(at, { kind: 'approve', gate: 2, gateName: GATES[1], limit: 'close', symbol: position.symbol, beforeCents: position.valueCents, afterCents: position.valueCents, detail: `close position ${position.positionId}` });
    return { approved: true as const, intent: await journal.submitClose(broker, position.positionId, position.instrumentId) };
  }

  return { check, placeBuy, placeClose, markEquity, restart, killSwitch, setKillSwitch, events: store.events };
}

export type RiskEngine = ReturnType<typeof createRiskEngine>;
