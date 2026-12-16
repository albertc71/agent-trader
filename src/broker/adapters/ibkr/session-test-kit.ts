// Shared by the session checks: a scheduler whose clock only moves when a check says so.
import type { Scheduler } from './session-supervisor.ts';

export function createFakeScheduler(start = Date.parse("2026-12-09T10:00:00")) {
  let nowMs = start;
  let sequence = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const scheduler: Scheduler = {
    now: () => nowMs,
    after(ms, fn) { const id = ++sequence; timers.set(id, { at: nowMs + ms, fn }); return () => { timers.delete(id); }; },
  };
  return {
    scheduler,
    now: () => nowMs,
    pending: () => timers.size,
    // Moves the clock forward and runs every timer that falls due, earliest first, including ones they set.
    advance(ms: number): void {
      const end = nowMs + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, item]) => item.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        nowMs = Math.max(nowMs, due[1].at);
        due[1].fn();
      }
      nowMs = end;
    },
  };
}
