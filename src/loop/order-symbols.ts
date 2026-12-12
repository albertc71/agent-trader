import type { InstrumentKey } from '../broker/adapter.ts';
import { intentInstrument, type FillRow, type Intent, type Journal } from '../orders/journal.ts';

type Position = { positionId: number; instrument: InstrumentKey | null; symbol: string };

function stock(symbol: unknown) {
  return typeof symbol === 'string' && symbol && symbol !== 'UNKNOWN' && !symbol.startsWith('ID:') ? symbol : null;
}

function subject(intent: Intent) {
  const payload = intent.payload as { symbol?: string; orderId?: number; positionId?: number } | null;
  return {
    symbol: stock(payload?.symbol),
    instrument: intentInstrument(payload),
    positionId: payload?.positionId ?? intent.positionId,
    orderId: payload?.orderId ?? intent.orderId,
  };
}

export function nameOrders(
  recent: Intent[], unresolved: Intent[], fills: FillRow[], positions: Position[], instruments: Map<InstrumentKey, string>,
  journal: Pick<Journal, 'savedSymbol'>,
) {
  const byPosition = new Map<number, string>();
  const byOrder = new Map<number, string>();
  const subjects = [...recent, ...unresolved].map(subject);
  const sources = [...positions, ...fills, ...subjects];
  for (const row of sources) {
    const symbol = stock(row.symbol);
    if (symbol && row.instrument) instruments.set(row.instrument, symbol);
  }
  for (const row of sources) {
    const symbol = stock(row.symbol) ?? (row.instrument && instruments.get(row.instrument));
    if (!symbol) continue;
    if (row.positionId !== null) byPosition.set(row.positionId, symbol);
    if ('orderId' in row && row.orderId !== null) byOrder.set(row.orderId, symbol);
  }

  function resolve(row: ReturnType<typeof subject>) {
    return stock(row.symbol) ?? (row.instrument && instruments.get(row.instrument))
      ?? (row.positionId !== null ? byPosition.get(row.positionId) : null)
      ?? (row.orderId !== null ? byOrder.get(row.orderId) : null)
      ?? stock(journal.savedSymbol(row.positionId, row.instrument));
  }
  function named(intent: Intent) {
    const target = subject(intent);
    return { ...intent, symbol: resolve(target), orderId: intent.kind === 'cancel' ? target.orderId : intent.orderId };
  }
  return {
    recentIntents: recent.map(named),
    unresolved: unresolved.map(named),
    fills: fills.map(fill => ({ ...fill, symbol: resolve(fill) })),
  };
}
