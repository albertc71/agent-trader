import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { NotSentError } from '../../errors.ts';
import { preserveStandIn } from './gateway-stand-in.ts';
import type { IbExecution, IbGateway } from './gateway.ts';
import { validatedExecutions } from './own-orders.ts';

// IBKR expects an account's orders (placed, changed and cancelled) to run at about 20 or fewer per fill; this
// app pauses buys at 10, well before that.
export const IBKR_EXPECTED_ORDERS_PER_FILL = 20;
export const PAUSE_BUYS_ABOVE_ORDERS_PER_FILL = 10;
const DAY_MS = 86_400_000;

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
  // The numbers of the orders placed here, with when: a fill is credited only to one of them.
  const placed = new Map<number, number>();
  let file: string | null = null;
  const prune = () => {
    const edge = now() - windowMs;
    while (orders.length > 0 && orders[0] <= edge) orders.shift();
    for (const [id, at] of fills) if (at <= edge) fills.delete(id);
    for (const [id, at] of placed) if (at <= edge) placed.delete(id);
  };
  // Written whole and renamed into place, so a stop mid-write leaves the previous window.
  const save = () => {
    if (file === null) return;
    prune();
    writeFileSync(`${file}.tmp`, JSON.stringify({ orders, fills: [...fills], placed: [...placed] }));
    renameSync(`${file}.tmp`, file);
  };
  const ratio = (): number => { prune(); return orders.length / Math.max(1, fills.size); };
  return Object.freeze({
    // Keeps the window in this file and takes up what an earlier run left there, so a restart does not lift a pause.
    persistTo(path: string): void {
      let saved: { orders: number[]; fills: [string, number][]; placed: [number, number][] } | null = null;
      if (existsSync(path)) {
        try {
          saved = JSON.parse(readFileSync(path, 'utf8'));
          if (!saved!.orders.every(Number.isFinite) || !saved!.fills.every(([, at]) => Number.isFinite(at)) || !saved!.placed.every(([, at]) => Number.isFinite(at))) throw new Error('not a window');
        } catch {
          // An unreadable window may have held a pause: buys wait out a whole window, and exits still run.
          saved = { orders: Array.from({ length: Math.floor(pauseAbove) + 1 }, now), fills: [], placed: [] };
        }
      }
      if (saved) {
        orders.push(...saved.orders);
        orders.sort((a, b) => a - b);
        for (const [id, at] of saved.fills) fills.set(id, at);
        for (const [id, at] of saved.placed) placed.set(id, at);
      }
      file = path;
      save();
    },
    notePlaced(orderIds: readonly number[]): void { const at = now(); for (const id of orderIds) placed.set(id, at); save(); },
    wasPlaced: (orderId: number): boolean => placed.has(orderId),
    recordOrders(count: number): void { const at = now(); for (let i = 0; i < count; i++) orders.push(at); save(); },
    // Takes back messages that were counted at dispatch and proved never to have left.
    releaseOrders(count: number): void { orders.splice(Math.max(0, orders.length - count), count); save(); },
    // A fill counts from the time the execution happened, so one older than the window is pruned at the next read.
    recordFill(execId: string, atMs: number): void { if (!Number.isFinite(atMs) || fills.has(execId)) return; fills.set(execId, atMs); save(); },
    ratio,
    counts: () => { prune(); return { orders: orders.length, fills: fills.size }; },
    buyRefusal: (): string | null => {
      const value = ratio();
      return value > pauseAbove ? `IBKR order-to-fill ratio is ${value.toFixed(1)}, above ${pauseAbove}; buys are paused` : null;
    },
  });
}

export type OrderFlowMonitor = ReturnType<typeof createOrderFlowMonitor>;

// Counts a placement's orders once the gateway accepted the write, a cancel the same way, and each execution a
// read reports. A write that was refused before it left is not an order message and is not counted.
export function watchOrderFlow(gateway: IbGateway, monitor: OrderFlowMonitor, clientId: number): IbGateway {
  // Fills count only for orders this client placed through here: another client's executions on the account
  // say nothing about this client's order flow.
  // Messages are counted when they are dispatched, before the reply, so a fifth bracket cannot slip through while
  // earlier ones still wait for their acknowledgement. Only a refusal that proves nothing left gives them back.
  const counted = async (count: number, send: () => Promise<void>) => {
    monitor.recordOrders(count);
    try { await send(); } catch (error) { if (error instanceof NotSentError) monitor.releaseOrders(count); throw error; }
  };
  return preserveStandIn(gateway, {
    ...gateway,
    async place(contract, orders, expect) { monitor.notePlaced(orders.map(item => item.orderId)); await counted(orders.length, () => gateway.place(contract, orders, expect)); },
    async cancel(orderId, clientId2, expect) { await counted(1, () => gateway.cancel(orderId, clientId2, expect)); },
    async executions() {
      const rows = await gateway.executions();
      // A fill counts only when the answer is internally consistent and the execution is usable: a conflicting or
      // unreadable report credits nothing, and an unreadable time is never replaced by the time of the read.
      let valid: IbExecution[] = [];
      try { valid = validatedExecutions(rows); } catch { valid = []; }
      for (const row of valid) {
        const at = Date.parse(row.at);
        if (row.clientId === clientId && monitor.wasPlaced(row.orderId) && Number.isFinite(at) && row.shares > 0 && row.price > 0) monitor.recordFill(row.execId, at);
      }
      return rows;
    },
  });
}
