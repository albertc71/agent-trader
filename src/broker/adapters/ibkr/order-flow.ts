import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { NotSentError } from '../../errors.ts';
import { recheckBeforeSend } from './pacing.ts';
import { preserveStandIn } from './gateway-stand-in.ts';
import type { IbGateway } from './gateway.ts';
import { isoExecutionTime } from './own-orders.ts';
import type { LotLedger } from './own-orders.ts';

// IBKR expects an account's orders (placed, changed and cancelled) to run at about 20 or fewer per fill; this
// app pauses buys at 10, well before that.
export const IBKR_EXPECTED_ORDERS_PER_FILL = 20;
export const PAUSE_BUYS_ABOVE_ORDERS_PER_FILL = 10;
const DAY_MS = 86_400_000;

// A hold kept outside the window file, for when that file cannot be written: the time buys wait until, 0 for none.
export interface OrderFlowHold {
  read(): number;
  write(until: number): void;
}

// When an execution happened, in milliseconds; not a number when Gateway's time cannot be read.
const executedAt = (at: string | undefined): number => Date.parse(isoExecutionTime(at ?? '') ?? '');

// The fills the ledger holds for this account and client: all a saved window may claim.
export function recordedFills(ledger: Pick<LotLedger, 'trustedExecutions'>, account: string, clientId: number): ReadonlyMap<string, number> {
  return new Map(ledger.trustedExecutions().filter(item => item.account === account && item.clientId === clientId).map(item => [item.execId, executedAt(item.at)]));
}

export interface OrderFlowOptions {
  now?: () => number;
  windowMs?: number;
  pauseAbove?: number;
}

// Counts the order messages this client sends and the distinct fills it sees over a rolling window. With no
// fill the ratio is the order count itself, so a run of unfilled orders pauses buys without waiting for a fill.
export function createOrderFlowMonitor(options: OrderFlowOptions = {}) {
  const now = options.now ?? Date.now;
  const windowMs = options.windowMs ?? DAY_MS;
  const pauseAbove = options.pauseAbove ?? PAUSE_BUYS_ABOVE_ORDERS_PER_FILL;
  // A looser ceiling than 10 would let buys through that the rule says to hold back.
  if (!Number.isFinite(pauseAbove) || pauseAbove <= 0 || pauseAbove > PAUSE_BUYS_ABOVE_ORDERS_PER_FILL) throw new Error(`The order-to-fill ceiling must be above 0 and at most ${PAUSE_BUYS_ABOVE_ORDERS_PER_FILL}`);
  const orders: number[] = [];
  const fills = new Map<string, number>();
  // The numbers of the orders placed here, with when, one entry per dispatch: a fill is credited only to one of
  // them, and taking back a refused change leaves the entry of the placement it changed.
  const placed: [number, number][] = [];
  // Buys wait until this time, whatever fills arrive, after a saved window could not be read or was left behind.
  let heldUntil = 0;
  let outside: OrderFlowHold | null = null;
  let marked = false;
  let file: string | null = null;
  let unsaved = false;
  const prune = () => {
    const edge = now() - windowMs;
    while (orders.length > 0 && orders[0] <= edge) orders.shift();
    // A fill dated after now is outside the rolling day too.
    for (const [id, at] of fills) if (at <= edge || at > now()) fills.delete(id);
    for (let i = placed.length - 1; i >= 0; i--) if (placed[i][1] <= edge) placed.splice(i, 1);
  };
  // Written whole and renamed into place, so a stop mid-write leaves the previous window.
  // A failed write never stops a close, a cancel or a reconciliation: it is remembered, and holds buys until a
  // later write succeeds.
  const save = () => {
    if (file === null) return;
    prune();
    try {
      writeFileSync(`${file}.tmp`, JSON.stringify({ orders, fills: [...fills], placed, heldUntil }));
      renameSync(`${file}.tmp`, file);
      unsaved = false;
    } catch { unsaved = true; }
    // The file a restart would read lacks what was just counted, so the hold is kept where it can still be written.
    if (!outside || !(unsaved || marked)) return;
    try { outside.write(unsaved ? now() + windowMs : 0); marked = unsaved; } catch { /* A refused hold is kept by this process only, so a restart loses it; a refused clear leaves the saved hold, which only delays buys. */ }
  };
  const isSaved = (): boolean => { if (unsaved) save(); return !unsaved; };
  const ratio = (pending = 0): number => { prune(); return (orders.length - pending) / Math.max(1, fills.size); };
  // Each entry must have the shape it was written in: a damaged one must not earn a fill's credit.
  const isEntry = (entry: unknown, isId: (id: unknown) => boolean): boolean => Array.isArray(entry) && entry.length === 2 && isId(entry[0]) && Number.isFinite(entry[1]);
  return Object.freeze({
    // Keeps the window in this file and takes up what an earlier run left there, so a restart does not lift a pause.
    persistTo(path: string, hold?: OrderFlowHold, recorded?: ReadonlyMap<string, number>): void {
      let saved: { orders: number[]; fills: [string, number][]; placed: [number, number][]; heldUntil: number } | null = null;
      if (existsSync(path)) {
        try {
          saved = JSON.parse(readFileSync(path, 'utf8'));
          if (!saved!.orders.every(Number.isFinite) || !saved!.fills.every(entry => isEntry(entry, id => typeof id === 'string' && id !== '')) || !saved!.placed.every(entry => isEntry(entry, Number.isSafeInteger)) || !Number.isFinite(saved!.heldUntil)) throw new Error('not a window');
          if (recorded && !saved!.fills.every(([id, at]) => recorded.get(id) === at)) throw new Error('not the recorded fills');
        } catch {
          // An unreadable window may have held a pause: buys wait out a whole window, and exits still run.
          saved = { orders: [], fills: [], placed: [], heldUntil: now() + windowMs };
        }
      }
      if (saved) {
        orders.push(...saved.orders);
        orders.sort((a, b) => a - b);
        for (const [id, at] of saved.fills) fills.set(id, at);
        placed.push(...saved.placed);
        heldUntil = saved.heldUntil;
      }
      outside = hold ?? null;
      const left = outside?.read() ?? 0;
      marked = left > 0;
      heldUntil = Math.max(heldUntil, left);
      file = path;
      save();
    },
    // The same cutoff whether or not anything has pruned yet, so reading the status changes no credit.
    wasPlaced: (orderId: number): boolean => { const edge = now() - windowMs; return placed.some(([id, at]) => id === orderId && at > edge); },
    // Counts messages at dispatch. The answer takes back exactly this dispatch, for one proved never to have left.
    recordOrders(count: number, placedIds: readonly number[] = []): () => void {
      const at = now();
      for (let i = 0; i < count; i++) orders.push(at);
      for (const id of placedIds) placed.push([id, at]);
      save();
      return () => {
        for (let i = 0; i < count; i++) { const found = orders.indexOf(at); if (found >= 0) orders.splice(found, 1); }
        for (const id of placedIds) { const found = placed.findIndex(item => item[0] === id && item[1] === at); if (found >= 0) placed.splice(found, 1); }
        save();
      };
    },
    // Whether the window a restart would read holds what was counted; a failed write is tried again here.
    isSaved,
    // A fill counts from the time the execution happened, so one older than the window is pruned at the next read.
    recordFill(execId: string, atMs: number): void { if (!Number.isFinite(atMs) || fills.has(execId)) return; fills.set(execId, atMs); save(); },
    ratio: (): number => ratio(),
    counts: () => { prune(); return { orders: orders.length, fills: fills.size }; },
    // pending is a bracket's own count, left out when it is judged again after being counted.
    buyRefusal: (pending = 0): string | null => {
      if (now() < heldUntil) return 'IBKR order-to-fill window could not be read or saved; buys are paused until it has passed';
      if (!isSaved()) return 'IBKR order-to-fill window cannot be saved; buys are paused';
      const value = ratio(pending);
      return value > pauseAbove ? `IBKR order-to-fill ratio is ${value.toFixed(1)}, above ${pauseAbove}; buys are paused` : null;
    },
  });
}

export type OrderFlowMonitor = ReturnType<typeof createOrderFlowMonitor>;

// Counts a placement's orders and a cancel as they are dispatched. A write that was refused before it left is not
// an order message and is not counted.
export function watchOrderFlow(gateway: IbGateway, monitor: OrderFlowMonitor): IbGateway {
  // Messages are counted before the reply, so a fifth bracket cannot slip through while earlier ones still wait for
  // their acknowledgement. Only a refusal that proves nothing left gives them back.
  const counted = async (release: () => void, send: () => Promise<void>) => {
    try { await send(); } catch (error) { if (error instanceof NotSentError) release(); throw error; }
  };
  return preserveStandIn(gateway, {
    ...gateway,
    async place(contract, orders, expect) {
      const release = monitor.recordOrders(orders.length, orders.map(item => item.orderId));
      // A buy a restart would forget is not sent. Sales and stop changes still go.
      const buy = orders[0]?.action === 'BUY';
      if (buy && !monitor.isSaved()) { release(); throw new NotSentError('IBKR order-to-fill window cannot be saved; the buy was not sent'); }
      await counted(release, () => {
        recheckBeforeSend();
        // Fills can age out while the count is saved, so the pause is judged again, on what stood before this bracket.
        const held = buy ? monitor.buyRefusal(orders.length) : null;
        if (held !== null) throw new NotSentError(held);
        return gateway.place(contract, orders, expect);
      });
    },
    async cancel(orderId, clientId, expect) { await counted(monitor.recordOrders(1), () => { recheckBeforeSend(); return gateway.cancel(orderId, clientId, expect); }); },
  });
}

// Credits a fill only once the ledger has accepted it as this client's own execution, after its checks of identity
// and size: a report the ledger refuses says nothing about this client's order flow.
export function creditFills(ledger: LotLedger, monitor: OrderFlowMonitor, clientId: number): LotLedger {
  return {
    ...ledger,
    appendTrusted(account, seen, own) {
      const added = ledger.appendTrusted(account, seen, own);
      const reported = new Set(seen.map(item => item.execId));
      for (const item of ledger.trustedExecutions()) {
        const at = executedAt(item.at);
        if (reported.has(item.execId) && item.clientId === clientId && monitor.wasPlaced(item.orderId) && Number.isFinite(at) && item.shares > 0 && item.price !== undefined && item.price > 0) monitor.recordFill(item.execId, at);
      }
      return added;
    },
  };
}
