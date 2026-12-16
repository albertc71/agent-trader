// IBKR request pacing on top of a shared rolling-window scheduler: at most 10 requests per second
// globally (well below TWS API's 50 req/s message ceiling), and at most 5 historical bar requests
// per 2 seconds (< IBKR's 6+ violation threshold) and 60 per 10 minutes. All applicable windows
// are checked and stamped atomically once every window is clear, and paceGateway attaches one
// shared scheduler per Gateway so the loop, engine, and broker share one budget.

import { AsyncLocalStorage } from 'node:async_hooks';
import { checkBeforeSend, noteRequestStart, systemClock } from '../../budget.ts';
import type { Clock } from '../../budget.ts';
import { NotSentError } from '../../errors.ts';
import type { IbGateway } from './gateway.ts';
import { preserveStandIn } from './gateway-stand-in.ts';

export const IBKR_MAX_REQUESTS_PER_SECOND = 10;
export const IBKR_MAX_HISTORICAL_PER_2S = 5;
export const IBKR_MAX_HISTORICAL_PER_10M = 60;
// Node's timers run on a monotonic millisecond clock while the pacer reads Date.now, so a real 1 ms wait
// can return before Date.now moves (about 3 in 1000 on a Linux computer). Such a wait is waited again;
// a clock that stays put across this many waits in a row is taken as frozen and the request is refused.
// A clock that steps backward during a wait refuses the request at once: retrying it could alternate
// between a step back and a partial recovery below the deadline, never reaching the limit or the send.
export const IBKR_PACING_MAX_STILL_WAITS = 3;

interface PacingWindow {
  limit: number;
  windowMs: number;
  started: number[];
}

export interface IbkrPacing {
  run<T>(call: () => Promise<T>, beforeWrite?: () => void): Promise<T>;
  runHistorical<T>(call: () => Promise<T>, beforeWrite?: () => void): Promise<T>;
}

const preSends = new AsyncLocalStorage<{ first: () => void; again?: () => void }>();

// Runs fn immediately before the paced gateway request writes/executes, after budget waits pass. again is for a layer
// below that blocks on storage before the send, such as a disk write, during which the clock or a halt file may move.
export function withPreSend<T>(fn: () => void, run: () => Promise<T>, again?: () => void): Promise<T> {
  return preSends.run({ first: fn, again }, run);
}

export const recheckBeforeSend = (): void => preSends.getStore()?.again?.();

export function createIbkrPacing(clock: Clock = systemClock): IbkrPacing {
  const general: PacingWindow = { limit: IBKR_MAX_REQUESTS_PER_SECOND, windowMs: 1_000, started: [] };
  const historicalShort: PacingWindow = { limit: IBKR_MAX_HISTORICAL_PER_2S, windowMs: 2_000, started: [] };
  const historicalLong: PacingWindow = { limit: IBKR_MAX_HISTORICAL_PER_10M, windowMs: 600_000, started: [] };
  let queue: Promise<void> = Promise.resolve();

  function acquire(windows: readonly PacingWindow[]): Promise<void> {
    const turn = queue.then(async () => {
      let stillWaits = 0;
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
        await clock.sleep(wait);
        const after = clock.now();
        if (after < now) {
          throw new NotSentError('IBKR request budget wait failed to advance clock: it stepped backward');
        } else if (after > now) {
          stillWaits = 0;
        } else if (++stillWaits >= IBKR_PACING_MAX_STILL_WAITS) {
          throw new NotSentError(`IBKR request budget wait failed to advance clock across ${IBKR_PACING_MAX_STILL_WAITS} waits`);
        }
      }
    });
    queue = turn.catch(() => undefined);
    return turn;
  }

  async function execute<T>(windows: readonly PacingWindow[], call: () => Promise<T>, beforeWrite?: () => void): Promise<T> {
    const localPre = preSends.getStore();
    await acquire(windows);
    checkBeforeSend();
    localPre?.first();
    beforeWrite?.();
    noteRequestStart(clock.now());
    return call();
  }

  return {
    run: (call, beforeWrite) => execute([general], call, beforeWrite),
    runHistorical: (call, beforeWrite) => execute([general, historicalShort, historicalLong], call, beforeWrite),
  };
}

const PACED = Symbol('ibkr-paced-gateway');
export const isPacedGateway = (gateway: unknown): boolean => typeof gateway === 'object' && gateway !== null && (gateway as Record<symbol, unknown>)[PACED] === true;

// Wraps an IbGateway once with a shared IbkrPacing scheduler; idempotent when called on an already-paced gateway.
export function paceGateway(gateway: IbGateway, clock: Clock = systemClock): IbGateway {
  if (isPacedGateway(gateway)) return gateway;
  const pacing = createIbkrPacing(clock);
  const paced: IbGateway = {
    nextOrderId: () => pacing.run(() => gateway.nextOrderId()),
    managedAccounts: () => gateway.managedAccounts(),
    accountSummary: tags => pacing.run(() => gateway.accountSummary(tags)),
    accountValues: () => pacing.run(() => gateway.accountValues()),
    positions: () => pacing.run(() => gateway.positions()),
    openOrderStatuses: () => pacing.run(() => gateway.openOrderStatuses()),
    completedOrders: () => pacing.run(() => gateway.completedOrders()),
    executions: () => pacing.run(() => gateway.executions()),
    priceIncrements: conId => pacing.run(() => gateway.priceIncrements(conId)),
    contract: conId => pacing.run(() => gateway.contract(conId)),
    contractBySymbol: symbol => pacing.run(() => gateway.contractBySymbol(symbol)),
    searchContracts: symbol => pacing.run(() => gateway.searchContracts(symbol)),
    quote: conId => pacing.run(() => gateway.quote(conId)),
    historicalData: req => pacing.runHistorical(() => gateway.historicalData(req)),
    place: (contract, orders, expect) => pacing.run(() => gateway.place(contract, orders, expect)),
    whatIf: (contract, order) => pacing.run(() => gateway.whatIf(contract, order)),
    cancel: (orderId, clientId, expect) => pacing.run(() => gateway.cancel(orderId, clientId, expect)),
    onDisconnect: listener => gateway.onDisconnect(listener),
    onManagedAccounts: listener => gateway.onManagedAccounts(listener),
  };
  return preserveStandIn(gateway, Object.assign(paced, { [PACED]: true }));
}
