import { existsSync, lstatSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { OpenOrder } from '../../src/broker/adapter.ts';
import { createSaxoOAuthStandIn } from '../../src/broker/adapters/saxo/oauth-stand-in.ts';
import { createFileSessionGuard } from '../../src/broker/adapters/saxo/session-guard.ts';
import { createSaxoStandIn, type SaxoStandInOptions } from '../../src/broker/adapters/saxo/stand-in.ts';
import { SAXO_LIVE_DEFAULTS, SAXO_SIM_DEFAULTS } from '../../src/broker/adapters/saxo/venue.ts';
import type { EntryConstructor } from '../../src/keystore.ts';
import { createDashboardServer } from '../../src/loop/dashboard.ts';
import { createRuntime, type Runtime } from '../../src/loop/runtime.ts';
import type { DashboardState } from '../../src/loop/service.ts';
import { stuckReason } from '../../src/orders/journal.ts';
import { storeSaxoAppKey } from '../../src/secrets.ts';
import { watchdogFiles } from '../../src/watchdog/local.ts';
import { beatEvery, type EngineMessage } from '../../src/watchdog/messages.ts';
import { configuredSaxoStore, ensureSaxoDirectory, saxoAccountBinding } from '../../src/broker/adapters/saxo/desktop-account.ts';
import { dispatchSaxo, SAXO_AUTHORIZE, SAXO_MODES, saxoHaltMarker, saxoMode, type SaxoMode } from './saxo-requests.ts';

const { values } = parseArgs({ options: { data: { type: 'string' }, config: { type: 'string' }, recordings: { type: 'string' },
  'saxo-sim-account': { type: 'string' }, 'saxo-live-account': { type: 'string' } } });
const recorded = values.recordings !== undefined;
const data = values.data!;
const controls = recorded ? data : path.join(data, 'saxo-desktop-controls');
ensureSaxoDirectory(controls);
const config = (file: string) => path.join(values.config!, file);
const problem = (error: unknown) => error instanceof Error ? error.message : String(error);

type Reply = { method: string; path: string; status: number; body?: unknown };
interface SaxoRecording {
  at: string;
  broker: Omit<SaxoStandInOptions, 'now' | 'onRequest' | 'accountKey' | 'clientKey'>;
  prechecks?: OpenOrder[];
  replies?: Reply[];
  oauth?: { expiresIn?: number; refreshExpiresIn?: number };
}

function recording(file: string): SaxoRecording {
  const value = JSON.parse(readFileSync(file, 'utf8')) as SaxoRecording | null;
  if (!value || typeof value.at !== 'string' || !Number.isFinite(Date.parse(value.at)) ||
      !value.broker || typeof value.broker !== 'object' || Array.isArray(value.broker) ||
      (value.prechecks !== undefined && (!Array.isArray(value.prechecks) || value.prechecks.length > 20)) ||
      (value.replies !== undefined && (!Array.isArray(value.replies) || !value.replies.every(reply => reply &&
        typeof reply.method === 'string' && typeof reply.path === 'string' && Number.isInteger(reply.status) && reply.status >= 200 && reply.status < 600)))) {
    throw new Error('Invalid Saxo recording.');
  }
  return value;
}

export type SaxoCard = {
  available: boolean;
  recorded: boolean;
  engine: null | {
    session: ReturnType<NonNullable<Runtime['saxoSession']>['details']> & { signingIn: boolean };
    status: Pick<DashboardState['status'], 'lastError'>;
    killSwitch: DashboardState['killSwitch'];
    flatten: DashboardState['flatten'];
    orders: Pick<DashboardState['orders'], 'recentIntents' | 'fills'> & {
      unresolved: (DashboardState['orders']['unresolved'][number] & { holdReason: string | null })[];
    };
    older: Pick<DashboardState['older'], 'orders' | 'fills'>;
    real: null | Pick<NonNullable<DashboardState['real']>, 'ordersArmed' | 'approvalsLeft' | 'approvals' | 'recentApprovals' | 'accountMode'>;
    disclaimers: ReturnType<NonNullable<Runtime['saxoDisclaimers']>['list']>;
    dashboardUrl: string;
    feedPermitted: boolean;
  };
};

let stopping = false;
function engineCard(mode: SaxoMode) {
  const file = recorded ? path.join(values.recordings!, `${mode}.json`) : null;
  const configuredAccount = values[`saxo-${mode}-account`];
  const available = file ? existsSync(file) : Boolean(configuredAccount);
  const replayFolder = path.join(data, mode === 'live' ? SAXO_LIVE_DEFAULTS.dataDir : SAXO_SIM_DEFAULTS.dataDir);
  const marker = path.join(controls, saxoHaltMarker(mode, recorded ? null : saxoAccountBinding(mode, configuredAccount ?? "")));
  const { haltPath, haltOwedPath } = watchdogFiles(controls);
  const halts = [haltPath, haltOwedPath, marker];
  let running: Awaited<ReturnType<typeof boot>> | null = null;
  let booting: Promise<void> | null = null;
  let signingIn: Promise<void> | null = null;
  let cancelSignIn: AbortController | null = null;
  let signInError: string | null = null;
  let flattening: Promise<void> | null = null;
  let reviewing: Promise<void> | null = null;
  const active = () => {
    if (!running || stopping) throw new Error('This Saxo engine is stopped.');
    return running;
  };
  const haltExists = (name: string) => {
    try { statSync(name); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  };

  async function boot(armed: boolean) {
    const replay = file ? recording(file) : null;
    const store = replay ? null : configuredSaxoStore(data, mode, configuredAccount!);
    const folder = store?.folder ?? replayFolder;
    const feedPermitted = () => !store || store.permitted();
    // An account or replay must not write through links to another engine's journals.
    const location = lstatSync(folder, { throwIfNoEntry: false });
    if (location && !location.isDirectory()) throw new Error('The Saxo store folder must not be a link.');
    for (const name of ['engine.lock', 'engine.lock.pid', 'risk.sqlite', 'market.sqlite', 'orders.sqlite', 'jev.sqlite', 'planner.sqlite', 'loop.sqlite', 'real.sqlite']) {
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        const store = lstatSync(path.join(folder, name + suffix), { throwIfNoEntry: false });
        if (store && (!store.isFile() || store.nlink !== 1)) throw new Error('Saxo stores must be regular files without links.');
      }
    }
    const nowAt = Date.parse(replay?.at ?? ''), started = performance.now();
    let paced = 0;
    const clock = { now: () => nowAt + Math.floor(performance.now() - started) + paced, async sleep(ms: number) { paced += ms; } };
    const accountKey = replay ? `recorded-saxo-${mode}-account` : configuredAccount!;
    const clientKey = replay ? `recorded-saxo-${mode}-client` : undefined;
    const appKey = `recorded-saxo-${mode}-app-key`;
    const secrets = new Map<string, string>();
    const Entry = class {
      readonly account: string;
      constructor(_service: string, account: string) { this.account = account; }
      getPassword() { return secrets.get(this.account) ?? null; }
      setPassword(value: string) { secrets.set(this.account, value); }
      deletePassword() { return secrets.delete(this.account); }
    } as EntryConstructor;
    if (replay) storeSaxoAppKey(Entry, mode, appKey);
    const broker = replay && createSaxoStandIn({ ...replay.broker, accountKey, clientKey, now: clock.now,
      onRequest: req => {
        const reply = replay.replies?.find(reply => reply.method === req.method && reply.path === req.path);
        return reply && { status: reply.status, body: reply.body };
      },
    });
    const oauth = replay && createSaxoOAuthStandIn({ ...replay.oauth, appKey, tokenPrefix: mode, now: clock.now });
    let runtime: Runtime | undefined;
    let dashboard: ReturnType<typeof createDashboardServer> | undefined;
    async function close() {
      try { if (dashboard?.server.listening) await dashboard.close(); }
      finally {
        try { await runtime?.close(); }
        finally { await Promise.all([broker?.close(), oauth?.close()]); }
      }
    }
    try {
      const oauthOrigin = await oauth?.start();
      let browser: Promise<unknown> | undefined;
      let presentInBrowser: ((url: string) => void) | undefined;
      runtime = await createRuntime({
        environment: mode === 'live' ? 'real' : 'demo', broker: 'saxo', dataDir: folder, armRealOrders: armed,
        riskConfigPath: config(mode === 'live' ? 'risk-saxo-live.json' : 'risk.json'),
        scheduleConfigPath: config(mode === 'live' ? 'schedule-saxo-live.json' : 'schedule.json'),
        plannerConfigPath: config('planner.json'), llmConfigPath: config('llm.json'), additionalHaltFiles: halts,
        saxo: { recordedReview: Boolean(replay), desktopSession: !replay, entry: replay ? Entry : undefined,
          accountKey, clientKey, marketDataPermitted: store?.permitted, standInOrigin: await broker?.start(), oauthOrigin,
          sessionGuard: replay ? createFileSessionGuard(mode, folder) : undefined, clock: replay ? clock : undefined,
          present(url) {
            if (!replay) { presentInBrowser?.(url); return; }
            // The replay answers the worker's own PKCE request; it never navigates to a real sign-in page.
            browser = fetch(url, { signal: AbortSignal.timeout(8_000) }).then(reply => {
              if (!reply.ok) throw new Error('The recorded Saxo sign-in was refused.');
            });
            void browser.catch(() => undefined);
          },
        },
      });
      const { service, saxoSession, saxoDisclaimers } = runtime;
      if (haltExists(marker)) {
        service.setKillSwitch(true, 'desktop');
        rmSync(marker, { force: true });
      }
      let startError: string | null = null;
      function startEligible() {
        if (!stopping && feedPermitted() && saxoSession!.status() === 'active') {
          void service.start().catch((error: unknown) => { startError = problem(error); });
        }
      }
      saxoSession!.start();
      dashboard = createDashboardServer(service, { broker: 'saxo', environment: runtime.environment,
        standIn: replay ? 'Recorded Saxo' : undefined, saxoDisclaimers: saxoDisclaimers!,
        saxoDesktop: { engine: mode, recorded, mayPoll: () => feedPermitted() && saxoSession!.status() === 'active' } });
      const address = await dashboard.listen(0);
      startEligible();
      return {
        runtime, close, dashboardUrl: `${address.url}/disclaimers`,
        status: () => startError,
        feedPermitted,
        confirmFeed() {
          if (!store) throw new Error('A recorded Saxo engine does not need account feed permission.');
          store.confirmFeed();
          startEligible();
        },
        async signIn(signal: AbortSignal, present?: (url: string) => void) {
          presentInBrowser = present;
          try { await saxoSession!.signIn(signal); }
          finally { presentInBrowser = undefined; }
          await browser;
          signal.throwIfAborted();
          const result = await saxoSession!.confirm();
          if (!result.ok) throw new Error(result.reason);
          for (const order of replay?.prechecks ?? []) {
            try { await runtime!.broker.quoteCosts?.(order); }
            catch (error) {
              if (!(error instanceof Error && error.message.startsWith('Blocked by Saxo PreTradeDisclaimers'))) throw error;
            }
          }
          startEligible();
        },
      };
    } catch (error) {
      await close();
      throw error;
    }
  }

  async function beginSignIn(present?: (url: string) => void) {
    const handle = active();
    if (signingIn) throw new Error('Saxo sign-in is already under way.');
    cancelSignIn = new AbortController();
    signInError = null;
    signingIn = handle.signIn(cancelSignIn.signal, present);
    try { await signingIn; }
    catch (error) { signInError = problem(error); throw error; }
    finally { signingIn = null; cancelSignIn = null; }
  }

  return {
    read(): SaxoCard {
      if (!running) return { available, recorded, engine: null };
      const { service, saxoSession, saxoDisclaimers } = running.runtime;
      const { status, orders, older, killSwitch, flatten, real } = service.getState();
      const owner = mode === 'live' ? (recorded ? 'saxo-live-recorded' : 'saxo-live') : (recorded ? 'saxo-sim-recorded' : 'saxo-sim');
      return { available, recorded, engine: { status: { lastError: signInError ?? running.status() ?? status.lastError }, session: { ...saxoSession!.details(), signingIn: signingIn !== null },
        killSwitch, flatten, orders: { recentIntents: orders.recentIntents, fills: orders.fills,
          unresolved: orders.unresolved.map(row => ({ ...row, holdReason: stuckReason(row, owner) })) },
        older: { orders: older.orders, fills: older.fills },
        real: real && { ordersArmed: real.ordersArmed, approvalsLeft: real.approvalsLeft, approvals: real.approvals,
          recentApprovals: real.recentApprovals, accountMode: real.accountMode },
        disclaimers: saxoDisclaimers!.list(), feedPermitted: running.feedPermitted(), dashboardUrl: running.dashboardUrl,
      } };
    },
    async start(input: Record<string, unknown>) {
      if (stopping || running || booting || !available) throw new Error('This Saxo engine cannot be started.');
      if (input.confirm !== undefined && (mode !== 'live' || !recorded || input.confirm !== 'ARM RECORDED LIVE')) {
        throw new Error('Type ARM RECORDED LIVE to arm this replay.');
      }
      booting = boot(input.confirm === 'ARM RECORDED LIVE').then(handle => { running = handle; });
      try { await booting; } finally { booting = null; }
    },
    'confirm-feed'(input: Record<string, unknown>) {
      if (input.confirm !== 'PERMIT FEED') throw new Error('Type PERMIT FEED to confirm this account’s feed rights.');
      active().confirmFeed();
    },
    async signIn() {
      if (!recorded) throw new Error('This Saxo engine does not replay sign-in.');
      await beginSignIn();
    },
    prepareSignIn() {
      if (recorded) throw new Error('A Saxo replay cannot open an external browser.');
      return new Promise<string>((resolve, reject) => { void beginSignIn(resolve).catch(reject); });
    },
    cancelSignIn() { cancelSignIn?.abort(new Error('Saxo browser sign-in was cancelled.')); },
    halt() {
      active().runtime.service.setKillSwitch(true, 'desktop');
      rmSync(marker, { force: true });
    },
    resume(input: Record<string, unknown>) {
      const { service, haltFile } = active().runtime;
      if (input.confirm !== 'RESUME') throw new Error('Type RESUME to turn off HALT.');
      if ([haltFile, ...halts].some(haltExists)) throw new Error('Resume refused: a HALT file is still in force.');
      service.setKillSwitch(false, 'desktop');
      service.setFlatten(false, 'desktop');
    },
    async flatten() {
      const handle = active();
      const { service, saxoSession } = handle.runtime;
      if (!handle.feedPermitted()) throw new Error('Confirm this Saxo account’s feed permission before Flatten.');
      if (flattening || service.riskEngine.killSwitch().on) throw new Error('Flatten is unavailable while HALT is on or Flatten is running.');
      service.setFlatten(true, 'desktop');
      if (saxoSession?.status() !== 'active') return;
      flattening = (async () => {
        await service.flush();
        if (!stopping) await service.tick();
      })();
      try { await flattening; } finally { flattening = null; }
    },
    approval(input: Record<string, unknown>) {
      const { id, token, approve } = input;
      const { service } = active().runtime;
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || typeof token !== 'string' || typeof approve !== 'boolean') {
        throw new Error('The answer must identify one approval request.');
      }
      if (!active().feedPermitted() || !service.getState().real?.ordersArmed) throw new Error('Saxo Live started with orders held.');
      const result = service.decideApproval(id, token, approve, 'desktop');
      if (!result.ok) throw new Error(result.reason);
    },
    async 'accept-disclaimer'(input: Record<string, unknown>) {
      if (reviewing) throw new Error('The Saxo disclaimer response is already being sent.');
      reviewing = active().runtime.saxoDisclaimers!.accept(input);
      try { await reviewing; } finally { reviewing = null; }
    },
    'dismiss-disclaimer'(input: Record<string, unknown>) { active().runtime.saxoDisclaimers!.dismiss(input.id); },
    async close() {
      cancelSignIn?.abort(new Error("Saxo desktop is closing."));
      await Promise.allSettled([booting, signingIn, flattening, reviewing]);
      const handle = running;
      running = null;
      await handle?.close();
    },
  };
}

const cards = { sim: engineCard('sim'), live: engineCard('live') };
const snapshot = () => ({ sim: cards.sim.read(), live: cards.live.read() });
const send = (message: EngineMessage) => process.parentPort.postMessage(message);
let closing: Promise<void> | null = null;
function stop() {
  stopping = true;
  return closing ??= Promise.allSettled(SAXO_MODES.map(mode => cards[mode].close())).then(results => {
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  });
}
beatEvery(send, Date.now);
send({ type: 'ready', at: Date.now(), dataDir: controls, label: recorded ? 'Saxo recorded engines' : 'Saxo UK engines' });
process.parentPort.on('message', async ({ data: request }: { data: { id: number; name: string; input: unknown } }) => {
  const { id, name, input } = request;
  try {
    let value: unknown;
    switch (name) {
      case 'trader.prewarm': value = true; break;
      case 'trader.stop': await stop(); value = true; break;
      case 'saxo.state': value = snapshot(); break;
      case 'saxo.action': await dispatchSaxo(cards, input); value = snapshot(); break;
      case 'saxo.cancel-sign-in': {
        const mode = (input as { mode?: unknown } | null)?.mode;
        if (!saxoMode(mode)) throw new Error('Saxo sign-in request refused.');
        cards[mode].cancelSignIn();
        value = true;
        break;
      }
      case 'saxo.prepare-sign-in':
      case 'saxo.recorded-sign-in': {
        const { mode, endpoint } = (input ?? {}) as Record<string, unknown>;
        if (!saxoMode(mode) || endpoint !== SAXO_AUTHORIZE[mode]) throw new Error('Saxo sign-in request refused.');
        if (name === 'saxo.prepare-sign-in') value = await cards[mode].prepareSignIn();
        else { await cards[mode].signIn(); value = snapshot(); }
        break;
      }
      default: throw new Error('Unknown Saxo request.');
    }
    process.parentPort.postMessage({ id, ok: true, value });
  } catch (error) {
    process.parentPort.postMessage({ id, ok: false, message: problem(error) });
  }
});
