export type WatchdogState = {
  startedDay: string | null;
  stopped: boolean;
  halted: boolean;
  lastHeartbeat: number;
  restarts: number[];
};

export type WatchdogDecision = 'wait' | 'restart' | 'halt';

export function watchdogDecision(state: WatchdogState, now: number, day: string, inSession: boolean): WatchdogDecision {
  if (state.stopped || state.halted || state.startedDay !== day || !inSession) return 'wait';
  if (now - state.lastHeartbeat < 120_000) return 'wait';
  return state.restarts.filter(at => at > now - 3_600_000 && at <= now).length >= 3 ? 'halt' : 'restart';
}

export function recordRestart(state: WatchdogState, now: number): WatchdogState {
  const restarts = [...state.restarts.filter(at => at > now - 3_600_000 && at <= now), now];
  return { ...state, lastHeartbeat: now, restarts, halted: restarts.length >= 3 };
}
