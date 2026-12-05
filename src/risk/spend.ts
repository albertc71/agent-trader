import { londonDate } from './store.ts';
import type { RiskStore } from './store.ts';
import type { RiskConfig } from './config.ts';

// The daily AI spend cap. Spend is kept in whole micro-dollars per London day. A paid planning call
// first reserves the most it may cost; the reservation is granted only while the day's charged
// spend plus every open reservation plus this one stays within the cap, so calls running at the
// same time cannot together take the day past it. The reservation counts in full until the call's
// charge replaces it, and stays in full when the charge is never known.
export function createSpendCap({ config, store, now = () => new Date() }: { config: RiskConfig; store: RiskStore; now?: () => Date }) {
  const capMicros = Math.round(config.aiDailySpendCapUsd * 1_000_000);

  function reservePlanningCall(maxMicros: number, purpose: string) {
    const refuse = (reason: string, spentMicros: number | null = null) => ({ allowed: false as const, reservationId: null, spentMicros, capMicros, reason });
    if (!Number.isSafeInteger(maxMicros) || maxMicros <= 0) return refuse('A planning call needs a positive most it may cost');
    let spentMicros: number;
    let reservationId: number | null;
    try {
      const at = now();
      spentMicros = store.spentOn(londonDate(at));
      reservationId = store.reserveSpend(at, maxMicros, capMicros, purpose);
      if (reservationId === null) spentMicros = store.spentOn(londonDate(at));
    } catch { return refuse('Spend ledger cannot be read'); }
    if (reservationId === null) return refuse(`US$${(spentMicros / 1e6).toFixed(4)} spent or reserved today plus US$${(maxMicros / 1e6).toFixed(4)} would pass the US$${config.aiDailySpendCapUsd} cap`, spentMicros);
    return { allowed: true as const, reservationId, spentMicros, capMicros, reason: null };
  }

  return {
    reservePlanningCall,
    settle: (reservationId: number, micros: number) => store.settleSpend(reservationId, micros),
    record: (micros: number, purpose: string) => store.recordSpend(now(), micros, purpose),
    spentToday: () => store.spentOn(londonDate(now())),
    capMicros,
  };
}
