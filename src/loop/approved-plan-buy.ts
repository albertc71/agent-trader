import type { Snapshot } from '../market/snapshot.ts';
import type { SessionPlan } from '../planner/schema.ts';
import type { RiskConfig } from '../risk/config.ts';
import type { AccountInputs, ApprovedPlanBuy, Proposal, StockInputs } from '../risk/engine.ts';
import type { WatchedStock } from '../watchlist.ts';
import { evaluateChartCondition, sizeProposalCents } from './strategy.ts';
import type { livePlanGate } from '../real/session-plan.ts';

type Chart = Pick<Snapshot, 'buckets' | 'indicators'>;

export function approvedPlanBuy({ gate, stock, planSeq, snapshot, latestChart, account, marketInput, risk, maxOrderCents }: {
  gate: Pick<ReturnType<typeof livePlanGate>, 'review' | 'permits'>;
  stock: Pick<WatchedStock, 'symbol' | 'market'>;
  planSeq: number;
  snapshot: Chart | null;
  latestChart: () => Chart | null;
  account: Pick<AccountInputs, 'equityCents'>;
  marketInput: Pick<StockInputs, 'instrument' | 'quote'>;
  risk: Pick<RiskConfig, 'buyRatings' | 'perStockPct'>;
  maxOrderCents?: number | null;
}): { source: ApprovedPlanBuy; planSeq: number; plan: SessionPlan; proposal: Proposal } | null {
  const market = stock.market === 'UK' ? 'uk' : 'us';
  const current = gate.review(market);
  if (!current || current.seq !== planSeq || current.review.status !== 'approved') return null;
  const { id } = current.review;
  const { plan } = current;
  const planned = Object.hasOwn(plan.stocks, stock.symbol) ? plan.stocks[stock.symbol] : null;
  if (!planned || !risk.buyRatings.includes(planned.rating) || !gate.permits(market, id, stock.symbol)) return null;
  if (!evaluateChartCondition(planned.entryCondition, snapshot)) return null;
  const ask = marketInput.quote?.ask;
  if (typeof ask !== 'number' || !Number.isFinite(ask) || ask <= 0) return null;
  const notionalCents = sizeProposalCents({ equityCents: account.equityCents, perStockPct: risk.perStockPct,
    conviction: planned.conviction, positionSharePct: planned.positionSharePct, maxOrderCents });
  if (notionalCents <= 0) return null;
  const entry = planned.entryCondition;
  return {
    planSeq: current.seq, plan,
    proposal: { side: 'buy', symbol: stock.symbol, instrument: marketInput.instrument, notionalCents, limitRate: ask },
    source: { kind: 'approved-plan', planId: id, symbol: stock.symbol, verify: () => gate.permits(market, id, stock.symbol) && evaluateChartCondition(entry, latestChart()) },
  };
}
