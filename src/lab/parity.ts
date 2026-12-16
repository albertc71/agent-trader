// Backtest-versus-live parity: an approved strategy replayed by the lab over the bars the market saw,
// set beside the fills the order journal recorded for that strategy. Each live trade is matched to
// the backtest trade in the same stock on the same entry date; the price differences say how far
// live fills ran from the backtest's next-open and stop or target prices, and a trade only one side
// took says the live path and the lab disagree about the rules.

import { type FillRow, UNITS_ROUNDOFF } from '../orders/journal.ts';
import type { Security } from './data.ts';
import { backtest } from './backtest.ts';
import type { CostLegs, Trade } from './backtest.ts';
import type { TemplateKind } from './templates.ts';
import { attributedStrategy } from './registry.ts';
import type { ApprovedEntry } from './registry.ts';

export interface LiveTrade {
  symbol: string;
  positionId: number;
  entryDate: string;
  entryPrice: number;
  exitDate: string | null;
  exitPrice: number | null;
  exitReason: string | null;
}

export interface ParityRow {
  symbol: string;
  entryDate: string;
  live: LiveTrade | null;
  backtest: Trade | null;
  entryDiffBps: number | null;
  exitDiffBps: number | null;
  sameExitDate: boolean | null;
}

export interface ParityReport {
  strategyId: string;
  status: 'no-live-trades' | 'compared';
  from: string | null;
  to: string | null;
  matched: number;
  liveOnly: number;
  backtestOnly: number;
  meanAbsEntryDiffBps: number | null;
  rows: ParityRow[];
}

// A venue can report the rest of a partial sale later, or not at all. Only a full set of fills
// prices the round trip; the last execution supplies its day and reason, not its price alone.
function completedExit(buy: FillRow, sales: FillRow[] | undefined) {
  if (!sales) return null;
  // Sum in execution order even when the journal is newest first. Break ties as the journal does.
  sales.sort((a, b) => Date.parse(a.executedAt) - Date.parse(b.executedAt)
    || (a.intentId ?? `venue:${a.positionId}`).localeCompare(b.intentId ?? `venue:${b.positionId}`));
  const units = sales.reduce((sum, sale) => sum + sale.units, 0);
  if (Math.abs(buy.units - units) > UNITS_ROUNDOFF) return null;
  const last = sales.at(-1)!;
  const price = sales.length === 1 ? last.price : sales.reduce((sum, sale) => sum + sale.units * sale.price, 0) / units;
  return { date: last.executedAt.slice(0, 10), price, reason: last.exitReason };
}

export function liveTrades(fills: readonly FillRow[], attributedTo: string): LiveTrade[] {
  const closes = new Map<number, FillRow[]>();
  for (const fill of fills) {
    if (fill.kind !== 'close') continue;
    const sales = closes.get(fill.positionId);
    if (sales) sales.push(fill);
    else closes.set(fill.positionId, [fill]);
  }
  return fills.filter(fill => fill.kind === 'open' && fill.strategyId === attributedTo && fill.symbol !== null)
    .map(fill => {
      const exit = completedExit(fill, closes.get(fill.positionId));
      return { symbol: fill.symbol!, positionId: fill.positionId, entryDate: fill.executedAt.slice(0, 10), entryPrice: fill.price,
        exitDate: exit?.date ?? null, exitPrice: exit?.price ?? null, exitReason: exit?.reason ?? null };
    })
    .sort((a, b) => a.entryDate.localeCompare(b.entryDate) || a.symbol.localeCompare(b.symbol));
}

const bps = (actual: number, expected: number) => Math.round(((actual - expected) / expected) * 1_000_000) / 100;

export function parityReplay(entry: ApprovedEntry, securities: readonly Security[], fills: readonly FillRow[], legsFor: (market: string) => CostLegs): ParityReport {
  const live = liveTrades(fills, attributedStrategy(entry));
  const dates = securities.flatMap(security => security.bars.map(bar => bar.date)).sort();
  if (live.length === 0 || dates.length === 0) {
    return { strategyId: entry.strategyId, status: 'no-live-trades', from: null, to: null, matched: 0, liveOnly: 0, backtestOnly: 0, meanAbsEntryDiffBps: null, rows: [] };
  }
  const from = live[0].entryDate;
  const to = dates[dates.length - 1];
  const template = entry.template as { kind: TemplateKind };
  // The replay runs over the whole history so its indicators are warm, and only trades entered from
  // the first live entry on are compared.
  const run = backtest(securities, { kind: template.kind, params: entry.chosen, from: dates[0], to, legsFor });
  const simulated = run.trades.filter(trade => trade.entryDate >= from);
  const key = (symbol: string, date: string) => `${symbol}\t${date}`;
  const bySimulated = new Map(simulated.map(trade => [key(trade.symbol, trade.entryDate), trade]));
  const rows: ParityRow[] = [];
  const used = new Set<string>();
  for (const trade of live) {
    const k = key(trade.symbol, trade.entryDate);
    const twin = used.has(k) ? null : bySimulated.get(k) ?? null;
    if (twin) used.add(k);
    rows.push({
      symbol: trade.symbol, entryDate: trade.entryDate, live: trade, backtest: twin,
      entryDiffBps: twin ? bps(trade.entryPrice, twin.entryPrice) : null,
      exitDiffBps: twin && trade.exitPrice !== null ? bps(trade.exitPrice, twin.exitPrice) : null,
      sameExitDate: twin && trade.exitDate !== null ? trade.exitDate === twin.exitDate : null,
    });
  }
  for (const trade of simulated) {
    if (!used.has(key(trade.symbol, trade.entryDate))) rows.push({ symbol: trade.symbol, entryDate: trade.entryDate, live: null, backtest: trade, entryDiffBps: null, exitDiffBps: null, sameExitDate: null });
  }
  rows.sort((a, b) => a.entryDate.localeCompare(b.entryDate) || a.symbol.localeCompare(b.symbol));
  const diffs = rows.map(row => row.entryDiffBps).filter((value): value is number => value !== null);
  return {
    strategyId: entry.strategyId, status: 'compared', from, to,
    matched: diffs.length, liveOnly: rows.filter(row => row.live && !row.backtest).length, backtestOnly: rows.filter(row => !row.live).length,
    meanAbsEntryDiffBps: diffs.length > 0 ? Math.round((diffs.reduce((sum, value) => sum + Math.abs(value), 0) / diffs.length) * 100) / 100 : null,
    rows,
  };
}
