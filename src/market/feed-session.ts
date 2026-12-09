import { inRegularHours } from './sessions.ts';
import type { SessionState } from './buckets.ts';
import type { TiingoPrice } from './tiingo.ts';

export const FEED_PRICE_MAX_AGE_MS = 60_000;

export function feedSession(symbol: string, now: Date, price: TiingoPrice | null): SessionState {
  const current = now.getTime();
  if (!Number.isFinite(current)) return 'unknown';
  if (!inRegularHours('US', now.toISOString())) return 'closed';
  if (!price || price.source !== 'tiingo' || price.symbol !== symbol || !Number.isFinite(price.price) || price.price <= 0) return 'unknown';
  const at = Date.parse(price.at);
  if (!Number.isFinite(at) || at > current || current - at >= FEED_PRICE_MAX_AGE_MS) return 'unknown';
  return 'open';
}
