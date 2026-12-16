import { createIbkrPaperEngine } from './paper-engine.ts';
import type { IbkrPaperEngineOptions } from './paper-engine.ts';
import type { OrderFlowMonitor } from './order-flow.ts';
import type { UnprotectedLot } from './recorded-stores.ts';
import type { SessionStatus, SessionSupervisor } from './session-supervisor.ts';

export interface IbkrPaperStatus {
  environment: 'ibkr-paper';
  // Orders are refused in this build: IOC with linked protection and ask source time are unverified.
  orders: 'refused';
  account: string;
  connection: 'unconfirmed' | 'confirmed';
  // current: the figures below were read in the last tick. none: that tick did not read them, so they are cleared, never carried over.
  readings: 'current' | 'none';
  lastTickAt: string | null;
  cashCents: number | null;
  heldOrders: number;
  // Intents in the order journal still unresolved after the tick's reconcile round.
  unresolvedIntents: number;
  positions: number;
  trustedExecutionsAdded: number;
  error: string | null;
  // The Gateway session's state and, when the operator has to sign in, the words the desktop shows: 'Sign in to IB Gateway'.
  gateway: SessionStatus | null;
  notice: string | null;
  // Orders sent and fills seen in the monitor's window; buys are paused above ten orders per fill.
  orderFlow: { orders: number; fills: number; buysPaused: boolean } | null;
  // Lots with units left and no working stop or target, such as one whose close cancelled them and then could not
  // send its sale. Read from the lot journal, so they show while the connection is down too.
  unprotected: UnprotectedLot[];
}

// The engine's reconcile loop: each tick confirms the connection still names the paper account, trusts the
// executions Gateway reports of this engine's own orders, runs the order journal's reconcile round and reads the account back. It plans and buys
// nothing; a tick that cannot be served is recorded as an error and the loop goes on.
export function createIbkrPaperRuntime(options: IbkrPaperEngineOptions & { intervalMs?: number; log?: (line: string) => void; supervisor?: SessionSupervisor }) {
  // The engine puts its session under the supervisor; the runtime then binds its own reconfirmation over the
  // engine's, so the status it publishes comes from the same fresh tick that ends the outage.
  const engine = createIbkrPaperEngine(options);
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});
  let status: IbkrPaperStatus = { environment: 'ibkr-paper', orders: 'refused', account: options.account, connection: 'unconfirmed', readings: 'none', lastTickAt: null, cashCents: null, heldOrders: 0, unresolvedIntents: 0, positions: 0, trustedExecutionsAdded: 0, error: null, gateway: null, notice: null, orderFlow: null, unprotected: [] };
  // The connection the current readings came from; once it ends they are no longer current.
  let publishedToken: number | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let running: Promise<void> | null = null;
  // Once the engine's lot journal is closed, the status answers with the list read just before it closed.
  let lastUnprotected: UnprotectedLot[] = [];
  let journalClosed = false;
  const unprotectedNow = (): UnprotectedLot[] => journalClosed ? lastUnprotected : (lastUnprotected = engine.unprotected());
  // Each lot is logged once when it is first seen unprotected, and again when its record names a further missing leg
  // or was cleared and made anew.
  const logged = new Set<string>();
  const logKey = (lot: UnprotectedLot) => `${lot.lotId} ${lot.missing.join(' ')}`;
  function logUnprotected(): void {
    const found = unprotectedNow();
    const keys = new Set(found.map(logKey));
    for (const key of [...logged]) if (!keys.has(key)) logged.delete(key);
    for (const lot of found.filter(item => !logged.has(logKey(item)))) {
      log(`IBKR position ${lot.positionId} has no working ${lot.missing.join(' or ')}: ${lot.reason}`);
      logged.add(logKey(lot));
    }
  }

  async function runTick(): Promise<void> {
    const at = now().toISOString();
    const cleared = { readings: 'none' as const, cashCents: null, heldOrders: 0, unresolvedIntents: 0, positions: 0 };
    if (!engine.session.isConfirmed()) { publishedToken = null; status = { ...status, ...cleared, connection: 'unconfirmed', lastTickAt: at, error: null }; return; }
    try {
      const { token, added, unresolved, account } = await engine.tick();
      publishedToken = token;
      status = { ...status, connection: 'confirmed', readings: 'current', lastTickAt: at, cashCents: account.cashCents, heldOrders: account.heldOrders.length, unresolvedIntents: unresolved, positions: account.positions.length, trustedExecutionsAdded: status.trustedExecutionsAdded + added, error: null };
    } catch (error) {
      publishedToken = null;
      status = { ...status, ...cleared, connection: engine.session.isConfirmed() ? 'confirmed' : 'unconfirmed', lastTickAt: at, error: error instanceof Error ? error.message : 'unreadable' };
      log(`IBKR paper tick failed: ${status.error}`);
    }
  }

  // One tick at a time: a slow tick is not started again by the next interval.
  const tick = (): Promise<void> => running ??= runTick().finally(() => { running = null; logUnprotected(); });

  // Buys resume only after a fresh tick of this runtime read the account clean: a tick that failed, or that ran
  // while the connection was unconfirmed, ends the attempt.
  let stopped = false;
  let reconfirming: Promise<void> | null = null;
  const reconfirm = (): Promise<void> => {
    const run = (async () => {
      if (stopped) throw new Error('The IBKR paper runtime has stopped');
      await running?.catch(() => {});
      await tick();
      if (status.error !== null || status.readings !== 'current') throw new Error(status.error ?? 'IBKR readings are not current');
    })();
    reconfirming = run;
    return run;
  };
  options.supervisor?.bind({ reconfirm });

  return Object.freeze({
    engine,
    tick,
    status: (): IbkrPaperStatus => {
      const gateway = options.supervisor ? options.supervisor.status() : null;
      const flow = { ...engine.orderFlow.counts(), buysPaused: engine.orderFlow.buyRefusal() !== null };
      const live = { gateway, notice: gateway?.notice ?? null, orderFlow: flow, unprotected: unprotectedNow() };
      if (!engine.session.isConfirmed() || (publishedToken !== null && !engine.session.isCurrent(publishedToken))) return { ...status, ...live, connection: 'unconfirmed', readings: 'none', cashCents: null, heldOrders: 0, unresolvedIntents: 0, positions: 0 };
      return { ...status, ...live };
    },
    start() { if (!timer) timer = setInterval(() => { void tick(); }, options.intervalMs ?? 60_000); },
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
      await running?.catch(() => {});
      await reconfirming?.catch(() => {});
      try {
        unprotectedNow();
      } finally {
        journalClosed = true;
        // Closing the engine also stops its supervisor, which would otherwise keep calling a stopped runtime.
        await engine.close();
      }
    },
  });
}
