// IBKR request pacing on top of the shared rolling-window budget: at most 10 requests per second
// globally (well below TWS API's 50 req/s message ceiling), and at most 6 historical bar requests
// per 2 seconds and 60 per 10 minutes. All applicable windows are checked and stamped atomically once
// every window is clear, so an earlier window wait never skews a later window's timestamp.

import { checkBeforeSend, noteRequestStart, systemClock } from '../../budget.ts';
import type { Clock } from '../../budget.ts';
import { NotSentError } from '../../errors.ts';

export const IBKR_MAX_REQUESTS_PER_SECOND = 10;
export const IBKR_MAX_HISTORICAL_PER_2S = 6;
export const IBKR_MAX_HISTORICAL_PER_10M = 60;

interface PacingWindow {
  limit: number;
  windowMs: number;
  started: number[];
}

export interface IbkrPacing {
  run<T>(call: () => Promise<T>, beforeWrite?: () => void): Promise<T>;
  runHistorical<T>(call: () => Promise<T>, beforeWrite?: () => void): Promise<T>;
}

export function createIbkrPacing(clock: Clock = systemClock): IbkrPacing {
  const general: PacingWindow = { limit: IBKR_MAX_REQUESTS_PER_SECOND, windowMs: 1_000, started: [] };
  const historicalShort: PacingWindow = { limit: IBKR_MAX_HISTORICAL_PER_2S, windowMs: 2_000, started: [] };
  const historicalLong: PacingWindow = { limit: IBKR_MAX_HISTORICAL_PER_10M, windowMs: 600_000, started: [] };
  let queue: Promise<void> = Promise.resolve();

  function acquire(windows: readonly PacingWindow[]): Promise<void> {
    const turn = queue.then(async () => {
      for (;;) {
        const now = clock.now();
        let wait = 0;
        for (const win of windows) {
          while (win.started.length > 0 && win.started[0] <= now - win.windowMs) win.started.shift();
          if (win.started.length >= win.limit) {
            wait = Math.max(wait, win.started[0] + win.windowMs - now);
          }
        }
        if (wait <= 0) {
          for (const win of windows) win.started.push(now);
          return;
        }
        const before = now;
        await clock.sleep(wait);
        if (clock.now() <= before) {
          throw new NotSentError('IBKR request budget wait failed to advance clock');
        }
      }
    });
    queue = turn.catch(() => undefined);
    return turn;
  }

  async function execute<T>(windows: readonly PacingWindow[], call: () => Promise<T>, beforeWrite?: () => void): Promise<T> {
    await acquire(windows);
    checkBeforeSend();
    beforeWrite?.();
    noteRequestStart(clock.now());
    return call();
  }

  return {
    run: (call, beforeWrite) => execute([general], call, beforeWrite),
    runHistorical: (call, beforeWrite) => execute([general, historicalShort, historicalLong], call, beforeWrite),
  };
}
