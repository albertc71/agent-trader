import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import type { Batch, Hits } from "./search-worker.ts";
import type { FillRow, Intent } from "../../src/orders/journal.ts";
import type { History } from "../../src/loop/service.ts";
import type { List, ListQuery, Page, SearchKind, SearchQuery, SearchResults } from "./panel/model.ts";
import { fillKey, searchWords, stockName } from "./panel/words.ts";

const kinds: SearchKind[] = ["positions", "plans", "orders", "fills", "risk", "events"];
const lists: List[] = ["orders", "fills", "risk", "events", "news", "charts", "plans"];
const batch = 200;

function checked(input: unknown): SearchQuery | ListQuery {
  const invalid = new TypeError("Invalid history request.");
  if (!input || typeof input !== "object" || Array.isArray(input)) throw invalid;
  const { query, kind, list, limit, from, after } = input as Record<string, unknown>;
  const only = (...fields: string[]) => Object.keys(input).every(key => fields.includes(key));
  const number = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
  const id = (value: unknown) => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
  const key = (name: unknown, value: unknown) => name === "orders" ? id(value)
    : name === "fills" ? id(value) || typeof value === "string" && /^venue:[1-9]\d{0,15}$/.test(value) : number(value);
  if (typeof query === "string" && only("query", "kind", "limit", "after")) {
    if (query.length > 200 || (kind !== undefined && !kinds.includes(kind as SearchKind)) ||
        (after !== undefined && (!kind || !key(kind, after))) ||
        (limit !== undefined && (!number(limit) || limit > 100))) throw invalid;
    return input as SearchQuery;
  }
  if (!only("list", "limit", "from", "after") || !lists.includes(list as List) || !number(limit) || limit > 400) throw invalid;
  if (list === "plans" && (!number(from) || limit !== 1)) throw invalid;
  if (from !== undefined && (!key(list, from) || after !== undefined)) throw invalid;
  if (after !== undefined) {
    if (list === "orders" || list === "fills") {
      if (!after || typeof after !== "object" || Array.isArray(after) || Object.keys(after).length !== 3) throw invalid;
      const c = after as Record<string, unknown>;
      const time = (v: unknown) => typeof v === "string" && v.length <= 40 && Number.isFinite(Date.parse(v));
      if (list === "orders" ? !id(c.id) || !time(c.updatedAt) || !time(c.createdAt)
        : !time(c.executedAt) || !(c.intentId === null || id(c.intentId)) || !number(c.positionId)) throw invalid;
    } else if (!number(after)) throw invalid;
  }
  return input as ListQuery;
}

function page(history: History, { list, from, after, limit }: ListQuery) {
  function read() {
    if (list === "orders") {
      const cursor = typeof after === "object" && "updatedAt" in after ? after : undefined;
      const anchor = typeof from === "string" ? history.order(from) : cursor;
      if (anchor === null) return [];
      const rows = history.orders(limit + (cursor ? 2 : 1), anchor);
      if (cursor && rows[0]?.id === cursor.id && rows[0].updatedAt === cursor.updatedAt && rows[0].createdAt === cursor.createdAt) rows.shift();
      return rows;
    }
    if (list === "fills") {
      const cursor = typeof after === "object" && "executedAt" in after ? after : undefined;
      const anchor = typeof from === "string" ? history.fill(from) : cursor;
      if (anchor === null) return [];
      const rows = history.fills(limit + (cursor ? 2 : 1), anchor);
      if (cursor && rows[0]?.executedAt === cursor.executedAt && rows[0].intentId === cursor.intentId && rows[0].positionId === cursor.positionId) rows.shift();
      return rows;
    }
    if (list === "plans") return history.plans(1, Number(from), Number(from) - 1);
    return history[list](limit + 1, typeof after === "number" ? after - 1 : typeof from === "number" ? from : undefined);
  }
  const rows = read();
  const more = rows.length > limit;
  if (more) rows.length = limit;
  return { rows, more };
}

function buildIndex(h: History) {
  const url = new URL(import.meta.url.endsWith(".ts") ? "./search-worker.ts" : "./search-worker.mjs", import.meta.url);
  // The worker's Node loader cannot rely on Electron's archive-aware filesystem.
  const worker = new Worker(url.pathname.includes(".asar/") ? new URL("data:text/javascript;base64," + readFileSync(url, "base64")) : url);
  const waiting: { resolve: (reply: Hits | void) => void; reject: (error: Error) => void }[] = [];
  let failure: Error | undefined;
  function stop(error: Error) {
    if (failure) return;
    failure = error;
    for (const request of waiting.splice(0)) request.reject(error);
    void worker.terminate();
  }
  worker.on("error", error => stop(new Error(`History search worker failed: ${error.message}`)));
  worker.on("exit", code => stop(new Error(`History search worker stopped (exit ${code}).`)));
  worker.on("message", hits => waiting.shift()?.resolve(hits));
  function send(message: Batch): Promise<void>;
  function send(message: SearchQuery): Promise<Hits>;
  function send(message: Batch | SearchQuery) {
    return new Promise<Hits | void>((resolve, reject) => {
      if (failure) throw failure;
      worker.postMessage(message);
      waiting.push({ resolve, reject });
    });
  }

  const newest = { plans: 0, risk: 0, events: 0 };
  function* sequence(kind: keyof typeof newest): Generator<Batch> {
    const after = newest[kind];
    let from: number | undefined;
    for (;;) {
      const rows = h[kind](batch, from, after);
      if (!rows.length) return;
      if (from === undefined) newest[kind] = rows[0].seq;
      yield { kind, rows } as Batch;
      if (rows.length < batch) return;
      from = rows.at(-1)!.seq - 1;
    }
  }

  // Only rows without a saved symbol depend on later instrument, position or journal names.
  const inferredOrders = new Set<string>();
  const inferredFills = new Set<string>();
  const venues = new Set<number>();
  function orders(rows: Intent[]): Batch {
    for (const row of rows) {
      const symbol = (row.payload as { symbol?: string } | null)?.symbol;
      if (typeof symbol !== "string" || stockName(symbol) !== symbol) inferredOrders.add(row.id);
    }
    return { kind: "orders", rows: h.named(rows, []).recentIntents };
  }
  function fills(rows: FillRow[]): Batch {
    for (const row of rows) {
      if (!row.intentId) venues.add(row.positionId);
      if (stockName(row.symbol) !== row.symbol) inferredFills.add(fillKey(row));
    }
    return { kind: "fills", rows: h.named([], rows).fills };
  }
  const reloadOrders = (ids: string[]) => orders(ids.map(id => h.order(id)!));
  const reloadFills = (ids: string[]) => fills(ids.map(id => h.fill(id)).filter(row => row !== null));
  function* journal<T>(read: (limit: number, from?: T) => T[], add: (rows: T[]) => Batch) {
    let from: T | undefined;
    do {
      const rows = read(batch + 1, from);
      from = rows[batch];
      if (rows.length) yield add(rows.slice(0, batch));
    } while (from);
  }
  function* changes(read: History["changedOrders"], after: number, through: number, add: (ids: string[]) => Batch) {
    while (through > after) {
      const rows = read(after, through, batch);
      if (!rows.length) return;
      yield add([...new Set(rows.map(row => row.id))]);
      through = rows.at(-1)!.seq - 1;
    }
  }
  function* drain<T>(keys: Set<T>, add: (ids: T[]) => Batch) {
    let ids: T[] = [];
    for (const key of keys) {
      ids.push(key);
      if (ids.length === batch) {
        yield add(ids);
        ids = [];
      }
    }
    if (ids.length) yield add(ids);
  }
  function* otherVenues() {
    let after = 0;
    for (;;) {
      const ids = h.venueKeys(after, batch);
      if (!ids.length) return;
      yield reloadFills(ids.filter(id => !venues.has(id)).map(id => `venue:${id}`));
      if (ids.length < batch) return;
      after = ids.at(-1)!;
    }
  }

  let cursor: ReturnType<History["cursors"]> | undefined;
  let names: number;
  let reading: Promise<void> | undefined;
  function refresh() {
    const next = h.cursors();
    const source = h.stockRevision();
    const work: Generator<Batch>[] = [sequence("plans"), sequence("risk"), sequence("events")];
    const cold = !cursor;
    if (cursor) {
      work.unshift(changes(h.changedOrders, cursor.orders, next.orders, reloadOrders),
        changes(h.addedFills, cursor.fills, next.fills, reloadFills));
      if (next.external !== cursor.external) work.push(otherVenues());
      if (names !== source || next.savedNames !== cursor.savedNames || next.external !== cursor.external || next.fills !== cursor.fills) {
        work.push(drain(inferredOrders, reloadOrders), drain(inferredFills, reloadFills));
      }
    } else {
      work.unshift(journal<Intent>(h.rawOrders, orders), journal<FillRow>(h.rawFills, fills));
    }
    work.push(drain(h.changedAttributions(), reloadFills), drain(h.addedVenues(), reloadFills),
      drain(h.releasedApprovals(), ids => ({ kind: "risk", rows: ids.flatMap(seq => h.risk(1, seq, seq - 1)) })));
    cursor = next;
    names = source;

    // Small changes precede this query. The first full batch lets the palette show partial results.
    let respond: () => void;
    const first = new Promise<void>(resolve => { respond = resolve; });
    async function pump() {
      if (cold) {
        respond();
        await setImmediate();
      }
      while (work.length) {
        if (failure) throw failure;
        const read = work.shift()!;
        const item = read.next();
        if (item.done) continue;
        work.push(read);
        const ack = send(item.value);
        if (item.value.rows.length === batch) respond();
        await ack;
        await setImmediate();
      }
    }
    reading = pump().catch(stop).finally(() => { reading = undefined; respond(); });
    return first;
  }

  async function search(request: SearchQuery): Promise<SearchResults> {
    if (failure) throw failure;
    if (!reading) await refresh();
    if (failure) throw failure;
    const { query, kind, limit, after } = request;
    const words = searchWords(query);
    const partial = !!reading;
    const hits = words.length ? await send({ ...request, query: words.map(word => `"${word}"*`).join(" AND ") })
      : { orders: [], fills: [], risk: [], events: [], plans: [] };
    if (failure) throw failure;
    const held = h.positions();
    const cursor = kind === "positions" && after !== undefined ? held.findIndex(p => p.positionId === after) : -1;
    const positions = !words.length || (kind === "positions" && after !== undefined && cursor < 0) ? [] : held.slice(cursor + 1).filter(p => {
      const fields = searchWords([stockName(p.symbol), p.instrument, p.positionId].join(" "));
      return words.every(word => fields.some(w => w.startsWith(word)));
    });
    function group<T>(name: SearchKind, rows: T[]) {
      const n = name === kind ? limit ?? 5 : !kind && limit ? Math.min(limit, 5) : 5;
      return { rows: rows.slice(0, n), more: rows.length > n };
    }
    return {
      reading: partial,
      positions: group("positions", positions),
      orders: group("orders", hits.orders.length ? h.ordersById(hits.orders) : []),
      fills: group("fills", hits.fills.length ? h.fillsById(hits.fills) : []),
      plans: group("plans", hits.plans.flatMap(seq => h.plans(1, seq, seq - 1))),
      risk: group("risk", hits.risk.flatMap(seq => h.risk(1, seq, seq - 1))),
      events: group("events", hits.events.flatMap(seq => h.events(1, seq, seq - 1))),
    };
  }
  return {
    search,
    async ready() { await reading; if (failure) throw failure; },
    close() { stop(new Error("History search closed.")); },
  };
}

export function createSearch(history: History) {
  let index: ReturnType<typeof buildIndex> | undefined;
  function read(input: SearchQuery): Promise<SearchResults>;
  function read<K extends List>(input: ListQuery<K>): Page<K>;
  function read(input: unknown): Promise<SearchResults> | Page<List>;
  function read(input: unknown) {
    const request = checked(input);
    if ("list" in request) return page(history, request);
    index ??= buildIndex(history);
    return index.search(request);
  }
  return { read, ready: () => index?.ready(), close: () => index?.close() };
}
