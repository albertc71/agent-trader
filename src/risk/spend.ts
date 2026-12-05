import { londonDate } from './store.ts';
import type { RiskStore } from './store.ts';
import type { RiskConfig } from './config.ts';

// The daily AI spend cap. Spend is kept in whole micro-dollars per London day. A planning call may
// start only when the day's spend plus the call's own estimate stays within the cap, so no call is
// started that could take the day past it.
export function createSpendCap({ config, store, now = () => new Date() }: { config: RiskConfig; store: RiskStore; now?: () => Date }) {
  const capMicros = Math.round(config.aiDailySpendCapUsd * 1_000_000);

  function allowPlanningCall(estimateMicros: number) {
    const day = londonDate(now());
    let spentMicros: number;
    try { spentMicros = store.spentOn(day); } catch { return { allowed: false, spentMicros: null, capMicros, reason: 'Spend ledger cannot be read' }; }
    if (!Number.isSafeInteger(estimateMicros) || estimateMicros < 0) return { allowed: false, spentMicros, capMicros, reason: 'Invalid estimate' };
    const allowed = spentMicros + estimateMicros <= capMicros;
    return { allowed, spentMicros, capMicros, reason: allowed ? null : `US$${(spentMicros / 1e6).toFixed(4)} spent today plus US$${(estimateMicros / 1e6).toFixed(4)} would pass the US$${config.aiDailySpendCapUsd} cap` };
  }

  function record(micros: number, purpose: string) {
    store.recordSpend(now(), micros, purpose);
  }

  return { allowPlanningCall, record, spentToday: () => store.spentOn(londonDate(now())), capMicros };
}
