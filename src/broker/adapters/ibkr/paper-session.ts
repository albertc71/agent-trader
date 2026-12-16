import { NotSentError } from '../../errors.ts';
import { preserveStandIn } from './gateway-stand-in.ts';
import type { IbGateway } from './gateway.ts';
import { isPoisoningFailure } from './stoqey-gateway.ts';
import type { SessionSupervisor } from './session-supervisor.ts';

// IBKR paper account ids start with DU; live ids start with U. Documentation names only this prefix, so
// the check refuses everything else rather than trying to recognize live accounts.
const PAPER_ACCOUNT = /^DU[0-9]{4,10}$/;

export const isPaperAccountId = (value: unknown): value is string => typeof value === 'string' && PAPER_ACCOUNT.test(value);

// A live account id starts with U and has no D: the live engine refuses a paper one and the paper engine a live one.
const LIVE_ACCOUNT = /^U[0-9]{4,10}$/;

export const isLiveAccountId = (value: unknown): value is string => typeof value === 'string' && LIVE_ACCOUNT.test(value);

// One connection's proof of which account it trades. Gateway answers its managed accounts on every
// connect and reconnect; a disconnect revokes the proof, so a trading-capable call after a reconnect
// waits for the new answer instead of reusing the old one.
export function createPaperSession(expectedAccount: string) {
  if (!isPaperAccountId(expectedAccount)) throw new Error('Expected account is not a paper account id');
  return createAccountSession(expectedAccount, 'paper');
}

export function createLiveSession(expectedAccount: string) {
  if (!isLiveAccountId(expectedAccount)) throw new Error('Expected account is not a live account id');
  return createAccountSession(expectedAccount, 'live');
}

function createAccountSession(expectedAccount: string, kind: 'paper' | 'live') {
  const unconfirmed = `IBKR ${kind} account identity is not confirmed on this connection`;
  let confirmed = false;
  // Answers true while the account may not be confirmed, such as while Gateway's link to IBKR is down.
  let holdAccounts: () => boolean = () => false;
  // Every answer that confirms and every disconnect starts a new connection epoch. A request holds the
  // epoch it began in and is refused after any await that crossed an epoch, so work begun on one
  // connection never finishes on another.
  let epoch = 0;
  // Each gate answers a refusal reason or null. Gates only ever hold a buy back; a close never asks them.
  const buyGates: (() => string | null)[] = [];
  const buyRefusal = (): string | null => {
    if (!confirmed) return unconfirmed;
    for (const gate of buyGates) {
      let reason: string | null;
      // A gate that cannot answer holds the buy: a failure never lets one through.
      try { reason = gate(); } catch { reason = 'IBKR buy gate could not be read'; }
      if (reason !== null) return reason;
    }
    return null;
  };
  return Object.freeze({
    account: expectedAccount,
    onManagedAccounts(accountsList: string): void {
      const accounts = String(accountsList).split(',').map(value => value.trim()).filter(Boolean);
      confirmed = !holdAccounts() && accounts.length === 1 && accounts[0] === expectedAccount;
      epoch += 1;
    },
    holdAccounts(hold: () => boolean): void { holdAccounts = hold; },
    onDisconnect(): void { confirmed = false; epoch += 1; },
    isConfirmed: () => confirmed,
    addBuyGate(gate: () => string | null): void { buyGates.push(gate); },
    buyRefusal,
    assertBuyAllowed(): void {
      const reason = buyRefusal();
      if (reason !== null) throw new NotSentError(reason);
    },
    assertConfirmed(): void {
      if (!confirmed) throw new NotSentError(unconfirmed);
    },
    begin(): number {
      if (!confirmed) throw new NotSentError(unconfirmed);
      return epoch;
    },
    isCurrent: (token: number): boolean => confirmed && token === epoch,
    assertCurrent(token: number): void {
      if (!confirmed || token !== epoch) throw new NotSentError('IBKR connection changed during the request');
    },
  });
}

export type PaperSession = ReturnType<typeof createPaperSession>;

// A copy of a broker whose every call starts and ends only while the connection the token names stands, so a
// reply that outlives its connection is never applied; what the round had already settled stays. The journal
// records a lookup that threw as a detail and carries on, so every error a call raises is also pushed to failures for the caller to refuse the round.
export function pinToConnection<T extends object>(session: PaperSession, broker: T, token: number, failures: unknown[] = []): T {
  return Object.fromEntries(Object.entries(broker).map(([name, member]) => [name, typeof member !== 'function' ? member : async (...args: unknown[]) => {
    try {
      if (!session.isCurrent(token)) throw new Error('IBKR connection changed during the journal round');
      const result = await (member as (...inner: unknown[]) => unknown)(...args);
      if (!session.isCurrent(token)) throw new Error('IBKR connection changed during the journal round');
      return result;
    } catch (error) { failures.push(error); throw error; }
  }])) as T;
}

// Settles every unresolved intent by lookup over one connection, and fails when any lookup could not be read:
// a round that read nothing must not pass for a reconfirmed account.
export async function settleByLookup(session: PaperSession, journal: { reconcile(broker: never, guard?: () => void): Promise<unknown[]> }, broker: object, token: number): Promise<number> {
  const failures: unknown[] = [];
  const left = await journal.reconcile(pinToConnection(session, broker, token, failures) as never, () => session.assertCurrent(token));
  session.assertCurrent(token);
  if (failures.length > 0) throw failures[0] instanceof Error ? failures[0] : new Error('IBKR lookup failed');
  return left.length;
}

// Puts the engine's session under a supervisor: its refusal holds every buy, the supervisor revokes the
// confirmation the moment it gives a connection up and keeps a late account list from restoring it, and it ends an
// outage only through this engine's own reconfirmation. detach() stops the supervisor and answers null when none
// of its work is still running, or a promise that resolves once that work has finished.
export function holdSessionTo(session: PaperSession, supervisor: SessionSupervisor, reconfirm: () => Promise<void>): { detach(): Promise<void> | null } {
  session.addBuyGate(() => supervisor.buyRefusal());
  session.holdAccounts(() => !supervisor.acceptsAccounts());
  supervisor.onRevoked(() => session.onDisconnect());
  const running = new Set<Promise<void>>();
  supervisor.bind({ reconfirm: () => {
    const run = reconfirm();
    running.add(run);
    void run.then(() => running.delete(run), () => running.delete(run));
    return run;
  } });
  return {
    detach() {
      supervisor.stop();
      return running.size === 0 ? null : Promise.allSettled([...running]).then(() => {});
    },
  };
}

// Reads that fail in a way that poisons their kind end the connection the supervisor holds, so the next try is made
// on a new one.
export function superviseReads(gateway: IbGateway, supervisor: SessionSupervisor): IbGateway {
  return preserveStandIn(gateway, Object.fromEntries(Object.entries(gateway).map(([name, member]) => [name, typeof member !== 'function' ? member : async (...args: unknown[]) => {
    try { return await (gateway as unknown as Record<string, (...inner: unknown[]) => unknown>)[name](...args); } catch (error) { if (isPoisoningFailure(error)) supervisor.reportReadFailure(); throw error; }
  }])) as unknown as IbGateway);
}
