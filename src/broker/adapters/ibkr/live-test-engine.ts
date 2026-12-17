// The live IBKR engine over a stand-in Gateway, for its checks: a scripted account and market, the answers
// Gateway gives for a filled bracket, and a signed trial that can trigger a buy.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chartQuestion } from '../../../loop/service.ts';
import type { SessionPlan } from '../../../planner/schema.ts';
import { createPoller } from '../../../market/poller.ts';
import { londonDate } from '../../../risk/store.ts';
import { tradingHours } from '../../../market/calendar.ts';
import { climb, entryOf, KEYS, writeRegistry } from '../../../lab/test-registry.ts';
import { createGatewayStandIn } from './gateway-stand-in.ts';
import type { IbContract, IbExecution, IbGateway, IbOrderStatus, IbQuote } from './gateway.ts';
import { ibkrLiveEngine } from './live-loop.ts';
import type { IbkrLiveLoopOptions } from './live-loop.ts';
import { createIbkrLoop } from './loop.ts';
import { ibkrKey } from './venue.ts';
import { acquireMachineLock } from '../../../loop/engine-lock.ts';

export const ACCOUNT = 'U1234567';
export const CLIENT = 4;
// A US share priced so that whole shares fit the US$50 cap an order.
export const FORD: IbContract = { conId: 9599491, symbol: 'F', currency: 'USD', exchange: 'SMART', primaryExch: 'NYSE', longName: 'Ford Motor Co', secType: 'STK', orderTypes: 'LMT,STP,MKT' };
export const VOD: IbContract = { conId: 39745213, symbol: 'VOD', currency: 'GBP', exchange: 'SMART', primaryExch: 'LSE', longName: 'Vodafone Group', priceMagnifier: 100, secType: 'STK', orderTypes: 'LMT,STP,MKT' };
export const GBPUSD: IbContract = { conId: 12087792, symbol: 'GBP', currency: 'USD', exchange: 'IDEALPRO', longName: 'GBP.USD', secType: 'CASH' };
export const FORD_KEY = ibkrKey(FORD.conId);
// Further US shares, for buys of a stock the engine does not already hold.
const share = (conId: number, symbol: string, longName: string): IbContract => ({ ...FORD, conId, symbol, longName });
export const ATT = share(37018770, 'T', 'AT&T');
export const GM = share(80986742, 'GM', 'General Motors');
export const KO = share(8894, 'KO', 'Coca-Cola');
const SHARES = [FORD, ATT, GM, KO];
// Monday 7 December 2026, 11:00 in New York: the US session is open.
export const US_OPEN = Date.parse('2026-12-07T16:00:00.000Z');

export const live = (conId: number, bid: number, ask: number): IbQuote => ({ conId, bid, ask, last: ask, marketDataType: 1, tickType: 2, sourceTimeMs: null });

export function money(currency: string, cash: string, settled = cash) {
  return [{ tag: 'TotalCashValue', value: cash, currency }, { tag: 'SettledCash', value: settled, currency }, { tag: 'NetLiquidation', value: cash, currency }];
}

export interface Setup {
  cash?: string;
  settled?: string;
  isa?: boolean;
  armed?: boolean;
  commission?: number | null;
  commissionCurrency?: string;
  quotes?: Record<number, IbQuote>;
}

// The whole engine as createIbkrLiveLoop builds it, with the raw broker and stores a check reads and drives.
async function wholeEngine(options: IbkrLiveLoopOptions) {
  const parts = ibkrLiveEngine(options);
  const machine = await acquireMachineLock(parts.lockPort, 'A live IBKR engine');
  try {
    const loop = createIbkrLoop(parts.loop, parts.engine);
    const close = async () => {
      try { await loop.close(); } finally { machine.release(); }
    };
    return Object.freeze({ ...loop, limits: parts.limits, ordersArmed: parts.ordersArmed, close });
  } catch (error) {
    machine.release();
    throw error;
  }
}

export async function setup(t: { after(fn: () => unknown): void }, options: Setup = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ibkr-live-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const clock = { nowMs: US_OPEN, now() { return this.nowMs; }, async sleep(ms: number) { this.nowMs += ms; } };
  const currency = options.isa ? 'GBP' : 'USD';
  const bars = (count: number, stepMs: number, close: number) => Array.from({ length: count }, (_, index) => {
    const at = US_OPEN - (count - index) * stepMs;
    const price = index === count - 1 ? close : close - 0.5;
    return { time: stepMs === 86_400_000 ? new Date(at + stepMs).toISOString().slice(0, 10).replaceAll('-', '') : String(at / 1000), open: price - 0.02, high: price + 0.02, low: price - 0.05, close: price, volume: 100_000 };
  });
  const registry = join(root, 'approved.json');
  const ladder = join(root, 'ladder.json');
  const entry = entryOf('ford-breakout@1', 'a', { atrPeriod: 3, lookback: 5, trendPeriod: 0, stopAtr: 1, targetAtr: 2, maxHoldBars: 20, cooldownLosses: 0, cooldownBars: 0 });
  const signalled = new Set<string>();
  const positions: Awaited<ReturnType<IbGateway['positions']>> = [];
  const summary = money(currency, options.cash ?? '1000', options.settled);
  // A scripted quote that names no source time was read at the stand-in's present time. A check replaces
  // the entry to script an old or undated one.
  const quotes: Record<number, IbQuote> = {
    ...Object.fromEntries(SHARES.map(item => [item.conId, live(item.conId, 11.99, 12)])),
    [VOD.conId]: live(VOD.conId, 68.1, 68.2), [GBPUSD.conId]: live(GBPUSD.conId, 1.25, 1.26), ...options.quotes,
  };
  for (const quote of Object.values(quotes)) {
    if (quote.sourceTimeMs === null) Object.defineProperty(quote, 'sourceTimeMs', { get: () => clock.nowMs, enumerable: true });
  }
  const standIn = createGatewayStandIn({
    positions,
    historical: request => {
      if (request.barSizeSetting !== '1 day') return bars(24, 300_000, 12);
      const finished = [];
      const today = londonDate(new Date(clock.nowMs));
      for (let day = Date.parse(today) - 86_400_000; finished.length < 30; day -= 86_400_000) {
        const date = new Date(day).toISOString().slice(0, 10);
        if (!tradingHours('US', date)) continue;
        const close: number = finished.length === 0 && signalled.has(request.contract.symbol) ? 12 : 11.5;
        finished.unshift({ time: date.replaceAll('-', ''), open: close - 0.02, high: close + 0.02, low: close - 0.05, close, volume: 100_000 });
      }
      return finished;
    },
    contracts: [...SHARES, VOD, GBPUSD],
    quotes,
    summary,
    accountValues: [{ tag: 'TradingType-S', value: 'STKNOPT', currency: '' }],
    whatIf: { commission: options.commission === undefined ? 0.35 : options.commission, commissionCurrency: options.commissionCurrency ?? 'USD' },
  });
  const dataDir = join(root, 'data-ibkr-real');
  const loopOptions: IbkrLiveLoopOptions = { dataDir, gateway: standIn.gateway, account: ACCOUNT, clientId: CLIENT, isa: options.isa, armRealOrders: options.armed ?? true,
    clock, signedStrategies: { registry, ladder, publicKeyPem: () => KEYS.pub }, stocks: SHARES.map(item => ({ symbol: item.symbol, market: 'US' as const })), schedule: { mode: 'every-check' }, machineLockPort: 0 };
  const open: { close(): Promise<void> }[] = [];
  t.after(async () => { for (const engine of open.splice(0)) await engine.close(); });
  const start = async (extra: Partial<IbkrLiveLoopOptions> = {}) => {
    const engine = await wholeEngine({ ...loopOptions, ...extra });
    standIn.managedAccounts(ACCOUNT);
    let closed = false;
    const handle = { ...engine, close: async () => { if (!closed) { closed = true; await engine.close(); } } };
    open.push(handle);
    return handle;
  };
  return { standIn, positions, quotes, summary, clock, dataDir, start, loopOptions, registry, ladder, entry, signalled };
}

export type Stand = Awaited<ReturnType<typeof setup>>;

// IBKR reports one holding per contract in an account.
function hold(stand: Stand, conId: number, units: number, price: number) {
  const row = stand.positions.find(item => item.account === ACCOUNT && item.conId === conId);
  if (row) row.pos += units;
  else stand.positions.push({ account: ACCOUNT, conId, pos: units, avgCost: price });
}

const statusRow = (conId: number, order: { orderId: number; action: IbOrderStatus['action']; totalQuantity: number }, extra: Partial<IbOrderStatus>): IbOrderStatus =>
  ({ orderId: order.orderId, permId: 7000 + order.orderId, clientId: CLIENT, conId, account: ACCOUNT, action: order.action, status: 'Submitted', filled: 0, remaining: order.totalQuantity, avgFillPrice: 0, ...extra });

function execute(stand: Stand, conId: number, orderId: number, side: IbExecution['side'], shares: number, price: number) {
  stand.standIn.state.executions.push({ execId: `0001.${orderId}.01`, orderId, permId: 7000 + orderId, clientId: CLIENT, conId, account: ACCOUNT,
    side, shares, price, at: new Date(stand.clock.nowMs).toISOString(), commission: 0.35, commissionCurrency: 'USD' });
}

// Gateway's answer that the last bracket's buy filled whole and its stop and target are working.
export function fillLastBracket(stand: Stand, price: number) {
  const { contract, orders: [parent, stop, target] } = stand.standIn.placed.at(-1)!;
  const units = parent.totalQuantity;
  stand.standIn.state.statuses.push(statusRow(contract.conId, parent, { status: 'Filled', filled: units, remaining: 0, avgFillPrice: price, lmtPrice: parent.lmtPrice }),
    statusRow(contract.conId, stop, { auxPrice: stop.auxPrice }), statusRow(contract.conId, target, { lmtPrice: target.lmtPrice }));
  execute(stand, contract.conId, parent.orderId, 'BOT', units, price);
  hold(stand, contract.conId, units, price);
  return { units, parent, stop, target };
}

// Gateway's answer that the last sale filled whole.
export function fillLastSale(stand: Stand, price: number) {
  const { contract, orders: [sale] } = stand.standIn.placed.at(-1)!;
  stand.standIn.state.statuses.push(statusRow(contract.conId, sale, { status: 'Filled', filled: sale.totalQuantity, remaining: 0, avgFillPrice: price, lmtPrice: sale.lmtPrice }));
  execute(stand, contract.conId, sale.orderId, 'SLD', sale.totalQuantity, price);
  hold(stand, contract.conId, -sale.totalQuantity, price);
}

// Opens one lot through the engine's own journal and broker, filled, without the service's buy path.
export async function ownLot(stand: Stand, engine: Awaited<ReturnType<Stand['start']>>, units = 4, contract: IbContract = FORD) {
  const intent = await engine.journal.submitOpen(engine.broker, { symbol: contract.symbol, instrument: ibkrKey(contract.conId), units, limitRate: 12, stopLossRate: 11.76, takeProfitRate: 12.48 });
  assert.equal(intent.state, 'accepted', intent.detail ?? '');
  const filled = fillLastBracket(stand, 12);
  await engine.journal.reconcile(engine.broker);
  return { positionId: intent.orderId!, ...filled };
}

export async function permitBuy(stand: Stand, engine: Awaited<ReturnType<Stand['start']>>, symbol = 'F') {
  writeRegistry(stand.registry, [stand.entry]);
  if (!existsSync(stand.ladder)) climb(stand, [stand.entry], stand.entry.strategyId, 'pilot');
  stand.signalled.add(symbol);
  await readMarket(stand, engine);
}

export async function readMarket(stand: Stand, engine: Awaited<ReturnType<Stand['start']>>) {
  const poller = createPoller({ broker: engine.broker, store: engine.marketStore, stocks: stand.loopOptions.stocks!, finnhub: null, edgar: null, clock: stand.clock });
  await poller.refreshSessions();
  await poller.runDue();
}

export function seedModelBuy(stand: Stand, engine: Awaited<ReturnType<Stand['start']>>, symbol = 'F') {
  const at = new Date(stand.clock.nowMs);
  const day = londonDate(at);
  const planned = { symbol, rating: 'Buy' as const, conviction: 1, thesis: 'Breakout', entryCondition: 'breakout_above_prior_high' as const, invalidation: 'Below 11', positionSharePct: 25 };
  engine.plannerStore.savePlan({ version: 'tradingagents-v0.7.1', date: day, market: 'us', trigger: 'scheduled', generatedAt: at.toISOString(), mode: 'jev-only', marketView: 'stand-in', noTradeReasons: [],
    stocks: { [symbol]: planned },
    ratings: { [symbol]: 'Buy' }, usage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0, calls: 0 } });
  engine.jevStore.recordChartScreen({ symbol, result: { entryMatch: 0.9, invalidated: 0.05, model: 'stand-in', inputTokens: 0, outputTokens: 0, costMicros: 0 }, at, question: chartQuestion(planned) });
}

export function ibkrDraft(symbol: string, at: Date): SessionPlan {
  return { version: 'tradingagents-v0.7.1', date: londonDate(at), market: 'us', trigger: 'scheduled', generatedAt: at.toISOString(),
      mode: 'providers', liveCodexDraft: 'aac262c6-b2c1-400d-a972-afc8429c8cc1', marketView: 'Recorded US breakout', noTradeReasons: [],
      stocks: { [symbol]: { symbol, rating: 'Buy', conviction: 1, thesis: 'Breakout', entryCondition: 'breakout_above_prior_high', invalidation: 'Below 11', positionSharePct: 25 } },
      ratings: { [symbol]: 'Buy' }, usage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0, calls: 0 } };
}

export function seedLiveDraft(stand: Stand, engine: Awaited<ReturnType<Stand['start']>>, symbol = 'F', approve = true) {
  const at = stand.clock.nowMs;
  const day = londonDate(new Date(at));
  stand.clock.nowMs = Date.parse(`${day}T14:15:00.000Z`);
  try {
    engine.plannerStore.savePlan(ibkrDraft(symbol, new Date(stand.clock.nowMs)));
    const review = engine.service.getState().plans.liveReview?.us;
    assert.ok(review);
    if (approve) assert.equal(engine.service.approveSessionPlan('us', review.id), true);
    return review.id;
  } finally { stand.clock.nowMs = at; }
}

// Approves every request still waiting, as a person would on the dashboard.
export function approveAll(engine: Awaited<ReturnType<Stand['start']>>) {
  for (const item of engine.service.getState().real!.approvals.filter(approval => approval.state === 'waiting')) {
    assert.deepEqual(engine.service.decideApproval(item.id, item.token!, true, 'dashboard'), { ok: true });
  }
}
