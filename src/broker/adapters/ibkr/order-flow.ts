import { NotSentError } from '../../errors.ts';
import { preserveStandIn } from './gateway-stand-in.ts';
import type { IbGateway } from './gateway.ts';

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
  const prune = () => {
    const edge = now() - windowMs;
    while (orders.length > 0 && orders[0] <= edge) orders.shift();
    for (const [id, at] of fills) if (at <= edge) fills.delete(id);
  };
  const ratio = (): number => { prune(); return orders.length / Math.max(1, fills.size); };
  return Object.freeze({
    recordOrders(count: number): void { const at = now(); for (let i = 0; i < count; i++) orders.push(at); },
    // A fill counts from the time the execution happened, so one older than the window is pruned at the next read.
    recordFill(execId: string, atMs: number = now()): void { const at = Number.isFinite(atMs) ? atMs : now(); if (!fills.has(execId)) fills.set(execId, at); },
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
  const placed = new Set<number>();
  const note = (orders: readonly { orderId: number }[]) => { for (const item of orders) placed.add(item.orderId); };
  return preserveStandIn(gateway, {
    ...gateway,
    // An unclear failure may have left the message at Gateway, so only a refusal before the write goes uncounted.
    async place(contract, orders, expect) {
      try { await gateway.place(contract, orders, expect); } catch (error) { if (!(error instanceof NotSentError)) { note(orders); monitor.recordOrders(orders.length); } throw error; }
      note(orders);
      monitor.recordOrders(orders.length);
    },
    async cancel(orderId, clientId, expect) {
      try { await gateway.cancel(orderId, clientId, expect); } catch (error) { if (!(error instanceof NotSentError)) monitor.recordOrders(1); throw error; }
      monitor.recordOrders(1);
    },
    async executions() { const rows = await gateway.executions(); for (const row of rows) if (row.clientId === clientId && placed.has(row.orderId)) monitor.recordFill(row.execId, Date.parse(row.at)); return rows; },
  });
}
