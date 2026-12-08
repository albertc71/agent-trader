// A research run's own budget inside the shared daily AI spend cap. Each call's worst-case cost is
// reserved against the run's budget first and then against the day's cap, so a run can never take
// more than its budget nor push the day past US$3. A refused or failed reservation leaves nothing
// held; a settled call holds what it was charged.
import type { SpendCap } from '../planner/claude-api.ts';

type Reservation = ReturnType<SpendCap['reservePlanningCall']>;

export function runBudget(day: SpendCap, budgetMicros: number) {
  if (!Number.isSafeInteger(budgetMicros) || budgetMicros <= 0) throw new RangeError('A research run needs a positive budget');
  // Reservation id from the day's ledger -> what the run holds for it.
  const held = new Map<number, number>();
  let chargedMicros = 0;
  const heldMicros = () => chargedMicros + [...held.values()].reduce((sum, v) => sum + v, 0);

  function reservePlanningCall(maxMicros: number, purpose: string): Reservation {
    if (!Number.isSafeInteger(maxMicros) || maxMicros <= 0) return day.reservePlanningCall(maxMicros, purpose);
    if (heldMicros() + maxMicros > budgetMicros) {
      return { allowed: false, reservationId: null, spentMicros: heldMicros(), capMicros: budgetMicros,
        reason: `US$${(heldMicros() / 1e6).toFixed(4)} held by this research run plus US$${(maxMicros / 1e6).toFixed(4)} would pass its US$${(budgetMicros / 1e6).toFixed(2)} budget` };
    }
    const granted = day.reservePlanningCall(maxMicros, purpose);
    if (granted.allowed && granted.reservationId !== null) held.set(granted.reservationId, maxMicros);
    return granted;
  }

  // A charge above its reservation is still recorded in full on both ledgers; the run's later
  // reservations then see less room, or none.
  function settle(reservationId: number, micros: number) {
    if (held.delete(reservationId)) chargedMicros += micros;
    return day.settle(reservationId, micros);
  }

  return {
    ...day,
    reservePlanningCall,
    settle,
    // Charged plus still reserved by this run.
    heldMicros,
    chargedMicros: () => chargedMicros,
    budgetMicros,
  };
}
