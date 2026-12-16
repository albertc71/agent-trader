// Holds one IB Gateway session: connects, reconnects with backoff, tells a daily restart from a lapse that
// needs the operator, and keeps every new buy refused until the account has been reconfirmed. It never signs
// in for the operator: when Gateway needs its two-factor sign-in the supervisor only says so and keeps
// knocking on the loopback port until the operator has signed in by hand.

export const SIGN_IN_NOTICE = 'Sign in to IB Gateway';

export type SessionState = 'connecting' | 'restarting' | 'confirming' | 'reconfirming' | 'ready' | 'sign-in-required' | 'stopped';
export type SignInReason = 'not-signed-in' | 'session-lost' | 'weekly-reauthentication' | 'wrong-account';

export interface Scheduler {
  now(): number;
  // Runs fn once after ms and returns what cancels it.
  after(ms: number, fn: () => void): () => void;
}

export const systemScheduler: Scheduler = {
  now: () => Date.now(),
  after: (ms, fn) => { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); },
};

export interface SessionTransport {
  connect(): void;
  disconnect(): void;
  // Asks Gateway to name its accounts again on the connection that stands.
  requestAccounts?(): void;
}

export interface SupervisorOptions {
  transport: SessionTransport;
  expectedAccount: string;
  scheduler?: Scheduler;
  // Runs after Gateway names the account on a (re)connection and before buys may resume: reads executions
  // and settles unknown orders by lookup. It must throw when it cannot finish.
  reconfirm?: () => Promise<void>;
  baseDelayMs?: number;
  maxDelayMs?: number;
  // How long an outage may last before it is taken for a lapse that needs the operator. Gateway's daily
  // restart is back well inside this; the weekly re-authentication is not.
  restartGraceMs?: number;
  // A connection that never names its account in this time is dropped and tried again.
  handshakeTimeoutMs?: number;
  // The weekday (0 Sunday to 6 Saturday, local time) on which IBKR asks for the weekly re-authentication.
  weeklyDay?: number;
  log?: (line: string) => void;
}

export interface SessionStatus {
  state: SessionState;
  // Words the desktop shows as they are; null when the operator has nothing to do.
  notice: string | null;
  reason: SignInReason | null;
  outageSince: string | null;
  attempts: number;
}

// The documented API error codes about the link between Gateway and IBKR's servers.
const LINK_LOST = new Set([1100, 2110]);
const LINK_RESTORED = new Set([1101, 1102]);

export function createSessionSupervisor(options: SupervisorOptions) {
  const scheduler = options.scheduler ?? systemScheduler;
  const baseDelay = options.baseDelayMs ?? 1_000;
  const maxDelay = options.maxDelayMs ?? 60_000;
  const grace = options.restartGraceMs ?? 15 * 60_000;
  const handshakeTimeout = options.handshakeTimeoutMs ?? 15_000;
  const weeklyDay = options.weeklyDay ?? 1;
  const log = options.log ?? (() => {});
  // Until an engine binds its own reconfirmation there is nothing that could settle unknown orders, so the
  // default fails and the session never reaches ready by itself.
  let reconfirm = options.reconfirm ?? (async () => { throw new Error('No reconfirmation is bound to this session'); });
  let state: SessionState = 'stopped';
  let reason: SignInReason | null = null;
  let attempts = 0;
  let outageSince: number | null = null;
  let everReady = false;
  // The operator has been asked to sign in and buys have not yet resumed; the notice stays until they do.
  let signInPending = false;
  const revokedListeners: (() => void)[] = [];
  // True from the moment connect is called until the connection is lost or the supervisor stops.
  let live = false;
  let linkLost = false;
  // Each connection and each end of one starts a new epoch, so a late reconfirmation cannot ready a session it was not asked about.
  let epoch = 0;
  let cancelRetry: (() => void) | null = null;
  let cancelHandshake: (() => void) | null = null;
  let cancelDeadline: (() => void) | null = null;
  const listeners: (() => void)[] = [];
  const changed = () => { for (const item of listeners) item(); };
  const setState = (next: SessionState) => { if (next !== state) { state = next; log(`IB Gateway session: ${next}`); changed(); } };
  const clear = (cancel: (() => void) | null) => { cancel?.(); return null; };

  const delayFor = (attempt: number) => Math.min(maxDelay, baseDelay * 2 ** Math.min(attempt, 30));

  function enterSignIn(why: SignInReason) {
    reason = why;
    signInPending = true;
    setState('sign-in-required');
    changed();
  }

  function startOutage() {
    if (outageSince !== null) return;
    outageSince = scheduler.now();
    cancelDeadline = clear(cancelDeadline);
    // The state flips at the deadline even when no attempt happens to fail at that moment.
    cancelDeadline = scheduler.after(grace, () => {
      cancelDeadline = null;
      if (outageSince !== null && state !== 'ready' && state !== 'stopped' && state !== 'sign-in-required') enterSignIn(lapseReason());
    });
  }

  const lapseReason = (): SignInReason => !everReady ? 'not-signed-in' : outageSince !== null && new Date(outageSince).getDay() === weeklyDay ? 'weekly-reauthentication' : 'session-lost';

  function scheduleReconnect() {
    cancelRetry = clear(cancelRetry);
    const delay = delayFor(attempts++);
    cancelRetry = scheduler.after(delay, () => { cancelRetry = null; attempt(); });
  }

  // A connection that does not name its account in time is dropped; the same timer guards the second request for
  // the account after a restored link, which Gateway may never answer.
  function armHandshake() {
    cancelHandshake = clear(cancelHandshake);
    cancelHandshake = scheduler.after(handshakeTimeout, () => { cancelHandshake = null; if (live && (state === 'connecting' || state === 'restarting' || state === 'sign-in-required' || state === 'confirming')) lose('timeout'); });
  }

  function revoke() { for (const item of revokedListeners) item(); }

  function attempt() {
    if (state === 'stopped') return;
    live = true;
    linkLost = false;
    epoch += 1;
    if (state !== 'sign-in-required') setState(everReady ? 'restarting' : 'connecting');
    armHandshake();
    try { options.transport.connect(); } catch { lose('refused'); }
  }

  // The connection is gone, or never came: every route here leaves buys refused and a retry scheduled.
  function lose(kind: 'refused' | 'dropped' | 'timeout' | 'wrong-account' | 'reconfirm') {
    if (!live) return;
    live = false;
    epoch += 1;
    revoke();
    cancelHandshake = clear(cancelHandshake);
    try { options.transport.disconnect(); } catch { /* a socket that is already gone has nothing to close */ }
    startOutage();
    if (kind === 'wrong-account') enterSignIn('wrong-account');
    else if (!everReady && kind === 'refused') enterSignIn('not-signed-in');
    else if (scheduler.now() - outageSince! >= grace) enterSignIn(lapseReason());
    else if (state !== 'sign-in-required') setState(everReady ? 'restarting' : 'connecting');
    scheduleReconnect();
  }

  async function confirmAndReady() {
    const mine = epoch;
    setState('reconfirming');
    try {
      await reconfirm();
    } catch (error) {
      if (mine !== epoch || !live) return;
      log(`IB Gateway reconfirmation failed: ${error instanceof Error ? error.message : 'unreadable'}`);
      // A read that failed may have left the connection's reply stream out of step, so the next try starts on a new connection.
      lose('reconfirm');
      return;
    }
    if (mine !== epoch || !live || linkLost) return;
    everReady = true;
    outageSince = null;
    reason = null;
    signInPending = false;
    attempts = 0;
    cancelDeadline = clear(cancelDeadline);
    setState('ready');
  }

  return Object.freeze({
    bind(next: { reconfirm: () => Promise<void> }) { reconfirm = next.reconfirm; },
    start() { if (state === 'stopped') { state = 'connecting'; signInPending = false; outageSince = null; startOutage(); attempt(); changed(); } },
    stop() {
      if (state === 'stopped') return;
      live = false; epoch += 1; state = 'stopped';
      revoke();
      cancelRetry = clear(cancelRetry); cancelHandshake = clear(cancelHandshake); cancelDeadline = clear(cancelDeadline);
      try { options.transport.disconnect(); } catch { /* already closed */ }
      changed();
    },
    // Events from the SDK object, wired by connection.ts.
    onConnectFailed() { lose('refused'); },
    onDisconnected() { lose('dropped'); },
    onManagedAccounts(list: string) {
      if (!live || linkLost) return;
      const accounts = String(list).split(',').map(item => item.trim()).filter(Boolean);
      if (accounts.length !== 1 || accounts[0] !== options.expectedAccount) { lose('wrong-account'); return; }
      cancelHandshake = clear(cancelHandshake);
      epoch += 1;
      if (state === 'sign-in-required') changed();
      void confirmAndReady();
    },
    onApiError(code: number) {
      if (!live) return;
      if (LINK_LOST.has(code)) {
        linkLost = true; epoch += 1;
        revoke();
        startOutage();
        if (state !== 'sign-in-required') setState('restarting');
      } else if (LINK_RESTORED.has(code) && linkLost) {
        // The link is back but the account is not yet known to be the same one: Gateway names it again, and only
        // that answer starts the reconfirmation.
        linkLost = false; epoch += 1;
        if (state !== 'sign-in-required') setState('confirming');
        armHandshake();
        try { options.transport.requestAccounts?.(); } catch { lose('dropped'); }
      } else if (code === 1300) lose('dropped');
    },
    // Why a new buy may not go out now, or null when the session is confirmed and reconfirmed.
    buyRefusal(): string | null {
      if (state === 'ready') return null;
      if (signInPending) return SIGN_IN_NOTICE;
      return `IB Gateway session is not confirmed (${state})`;
    },
    status(): SessionStatus {
      return { state, notice: signInPending ? SIGN_IN_NOTICE : null, reason: signInPending ? reason : null, outageSince: outageSince === null ? null : new Date(outageSince).toISOString(), attempts };
    },
    onChange(listener: () => void) { listeners.push(listener); },
    // Called as soon as the account named earlier no longer stands: the link to IBKR's servers dropped, or the
    // connection is being given up or stopped, whether or not the socket has said so yet.
    onRevoked(listener: () => void) { revokedListeners.push(listener); },
    // An account list means something only during a live attempt whose link to IBKR's servers stands.
    acceptsAccounts: () => live && !linkLost,
    // A read that timed out leaves its kind refused until the connection ends, so the connection is dropped and
    // made again with backoff wherever the failure was met, not only during reconfirmation.
    reportReadFailure() { lose('dropped'); },
  });
}

export type SessionSupervisor = ReturnType<typeof createSessionSupervisor>;
