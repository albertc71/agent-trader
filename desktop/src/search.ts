import { DatabaseSync } from "node:sqlite";
import type { History } from "../../src/loop/service.ts";
import type { HistoryRows, List, ListQuery, Page, SearchKind, SearchQuery, SearchResults } from "./panel/model.ts";
import { activitySummary, entries, events, exits, fillKey, gateName, modes, orderKinds, orderStates, riskKinds, stockName, triggers } from "./panel/words.ts";

const kinds: SearchKind[] = ["positions", "plans", "orders", "fills", "risk", "events"];
const lists: List[] = ["orders", "fills", "risk", "events", "news", "charts", "plans"];
const batch = 200;

function checked(input: unknown): SearchQuery | ListQuery {
  const invalid = new TypeError("Invalid history request.");
  if (!input || typeof input !== "object" || Array.isArray(input)) throw invalid;
  const { query, kind, list, limit, from } = input as Record<string, unknown>;
  const only = (...fields: string[]) => Object.keys(input).every(key => fields.includes(key));
  const number = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
  if (typeof query === "string" && only("query", "kind", "limit")) {
    if (query.length > 200 || (kind !== undefined && !kinds.includes(kind as SearchKind)) ||
        (limit !== undefined && (!number(limit) || limit > 100))) throw invalid;
    return input as SearchQuery;
  }
  if (!only("list", "limit", "from") || !lists.includes(list as List) || !number(limit) || limit > 400) throw invalid;
  if (list === "plans" && (!number(from) || limit !== 1)) throw invalid;
  if (from !== undefined && (list === "orders" || list === "fills"
    ? typeof from !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(from) && !(list === "fills" && /^venue:[1-9]\d{0,15}$/.test(from))
    : !number(from))) throw invalid;
  return input as ListQuery;
}

function page(history: History, { list, from, limit }: ListQuery) {
  function read() {
    if (list === "orders") {
      const anchor = typeof from === "string" ? history.order(from) : undefined;
      return anchor === null ? [] : history.orders(limit + 1, anchor);
    }
    if (list === "fills") {
      const anchor = typeof from === "string" ? history.fill(from) : undefined;
      return anchor === null ? [] : history.fills(limit + 1, anchor);
    }
    if (list === "plans") return history.plans(1, Number(from), Number(from) - 1);
    return history[list](limit + 1, typeof from === "number" ? from : undefined);
  }
  const rows = read();
  const more = rows.length > limit;
  if (more) rows.pop();
  return { rows, more };
}

type Row<K extends SearchKind> = HistoryRows[K][number];

function orderText(i: Row<"orders">) {
  return [stockName(i.symbol), i.kind, orderKinds[i.kind], i.state, orderStates[i.state], i.subject, i.orderId, i.positionId, i.detail].join(" ");
}

function fillText(f: Row<"fills">) {
  return [stockName(f.symbol), f.kind, orderKinds[f.kind], f.instrument, f.orderId, f.positionId,
    f.entryCondition, entries[f.entryCondition as keyof typeof entries], f.exitReason, exits[f.exitReason as keyof typeof exits], f.strategyId].join(" ");
}

function planText({ plan }: Row<"plans">) {
  return [plan.market, plan.date, plan.mode, modes[plan.mode], plan.trigger, triggers[plan.trigger], plan.marketView,
    ...plan.noTradeReasons, ...Object.values(plan.stocks).flatMap(s => [s.symbol, s.rating, s.entryCondition, entries[s.entryCondition], s.thesis])].join(" ");
}

function eventText(e: Row<"events">) {
  return [e.symbol, e.kind, events[e.kind], e.summary, activitySummary(e), e.detail].join(" ");
}

function riskText(e: Row<"risk">) {
  return [e.symbol, e.kind, riskKinds[e.kind], e.gate, e.gateName, gateName(e.gateName), e.limit, e.detail].join(" ");
}

function table(db: DatabaseSync, name: SearchKind) {
  db.exec(`CREATE VIRTUAL TABLE ${name} USING fts5(words, content='', contentless_delete=1, detail=none, prefix='1 2 3 4 5 6 7 8')`);
  const put = db.prepare(`INSERT OR REPLACE INTO ${name}(rowid, words) VALUES (?, ?)`);
  const remove = db.prepare(`DELETE FROM ${name} WHERE rowid = ?`);
  const find = db.prepare(`SELECT rowid FROM ${name}(?) ORDER BY rowid DESC LIMIT ?`);
  return {
    put: (id: number, words: string) => put.run(id, words),
    remove: (id: number) => remove.run(id),
    find: (match: string, count: number) => find.all(match, count).map(r => Number(r.rowid)),
  };
}

// Journal timestamps tie, and a late fill or changed order can belong anywhere in the list.
// Leave space between neighbouring rowids so an insertion rarely moves another row.
function journalIndex<T>(db: DatabaseSync, name: "orders" | "fills", key: (row: T) => string, sort: (row: T) => string, text: (row: T) => string) {
  const index = table(db, name);
  type Entry = { key: string; sort: string; id: number; words: string };
  const sorted: Entry[] = [];
  const byKey = new Map<string, Entry>();
  const keys = new Map<number, string>();
  const gap = 1_000_000;

  function remove(entry: Entry) {
    index.remove(entry.id);
    keys.delete(entry.id);
  }
  function save(entry: Entry, id: number) {
    entry.id = id;
    keys.set(id, entry.key);
    index.put(id, entry.words);
  }
  function put(row: T) {
    const entry = { key: key(row), sort: sort(row), id: 0, words: text(row) };
    const previous = byKey.get(entry.key);
    if (previous) {
      remove(previous);
      sorted.splice(sorted.indexOf(previous), 1);
    }
    let lo = 0, hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sorted[mid].sort > entry.sort) lo = mid + 1;
      else hi = mid;
    }
    const upper = sorted[lo - 1]?.id;
    const lower = sorted[lo]?.id;
    const id = upper === undefined ? (lower ?? 0) + gap : lower === undefined ? upper - gap : Math.floor((upper + lower) / 2);
    if (id === lower) {
      let end = lo;
      while (sorted[end + 1]?.id === sorted[end].id - 1) end++;
      for (let i = end; i >= lo; i--) {
        remove(sorted[i]);
        save(sorted[i], sorted[i].id - 1);
      }
    }
    sorted.splice(lo, 0, entry);
    byKey.set(entry.key, entry);
    save(entry, id);
  }
  return { put, has: (key: string) => byKey.has(key), find: (match: string, count: number) => index.find(match, count).map(id => keys.get(id)!) };
}

function buildIndex(h: History) {
  const db = new DatabaseSync(":memory:");
  const orders = journalIndex(db, "orders", i => i.id, i => [i.updatedAt, i.createdAt, i.id].join("\0"), orderText);
  const fills = journalIndex(db, "fills", fillKey, f => [f.executedAt, fillKey(f)].join("\0"), fillText);
  const positions = table(db, "positions");
  let held: HistoryRows["positions"] = [];
  let cursor = h.cursors();
  const pending: (() => boolean)[] = [];
  let timer: NodeJS.Immediate | undefined;
  let failure: unknown;
  let finish: () => void;
  const ready = new Promise<void>(resolve => { finish = resolve; });

  function step() {
    try {
      const read = pending.shift()!;
      db.exec("BEGIN");
      if (read()) pending.push(read);
      db.exec("COMMIT");
      timer = pending.length ? setImmediate(step) : undefined;
      if (!timer) finish();
    } catch (error) {
      failure = error;
      finish();
    }
  }

  function sequence<T extends { seq: number }>(kind: "events" | "risk" | "plans", read: (limit: number, from?: number, after?: number) => T[], text: (row: T) => string) {
    const index = table(db, kind);
    let newest: number | undefined;
    let from: number | undefined;
    function add(rows: T[]) {
      for (let i = rows.length - 1; i >= 0; i--) index.put(rows[i].seq, text(rows[i]));
    }
    return {
      reload(seq: number) { add(read(1, seq, seq - 1)); },
      older() {
        const rows = read(batch, from);
        newest ??= rows[0]?.seq ?? 0;
        add(rows);
        from = (rows.at(-1)?.seq ?? 1) - 1;
        return rows.length === batch;
      },
      refresh() {
        if (newest === undefined) return;
        const after = newest;
        const rows = read(batch, undefined, after);
        if (!rows.length) return;
        add(rows);
        newest = rows[0].seq;
        if (rows.length === batch) {
          let before = rows.at(-1)!.seq;
          pending.push(() => {
            const older = read(batch, before - 1, after);
            add(older);
            before = older.at(-1)?.seq ?? 0;
            return older.length === batch;
          });
        }
      },
      find: (match: string, count: number) => index.find(match, count).map(seq => read(1, seq, seq - 1)[0]),
    };
  }
  const events = sequence("events", h.events, eventText);
  const risk = sequence("risk", h.risk, riskText);
  const plans = sequence("plans", h.plans, planText);

  function journalPages<T>(read: (limit: number, from?: T) => T[], put: (row: T) => void) {
    let from: T | undefined;
    return () => {
      const rows = read(batch + 1, from);
      from = rows[batch];
      rows.slice(0, batch).forEach(put);
      return !!from;
    };
  }
  pending.push(journalPages(h.orders, orders.put), journalPages(h.fills, fills.put), plans.older, risk.older, events.older);
  timer = setImmediate(step);

  // The palette may have been closed for days. Drain a large backlog in the same
  // small turns as the first build, with no open transaction between turns.
  function update<T>(keys: string[], read: (keys: string[]) => T[], put: (row: T) => void) {
    let start = 0;
    function chunk() {
      read(keys.slice(start, start + batch)).forEach(put);
      start += batch;
      return start < keys.length;
    }
    if (keys.length && chunk()) pending.push(chunk);
  }

  function refresh() {
    const next = h.cursors();
    if (next.orders !== cursor.orders) update(h.changedOrders(cursor.orders, next.orders), h.ordersById, orders.put);
    if (next.fills !== cursor.fills) update(h.addedFills(cursor.fills, next.fills), h.fillsById, fills.put);
    update([...h.changedAttributions()].filter(id => fills.has(id)), h.fillsById, fills.put);
    for (const seq of h.releasedApprovals()) risk.reload(seq);
    if (next.venue !== cursor.venue) update(h.venueKeys().filter(key => !fills.has(key)), h.fillsById, fills.put);
    cursor = next;
    events.refresh();
    risk.refresh();
    plans.refresh();
    if (pending.length && !timer) timer = setImmediate(step);
    const current = h.positions();
    if (current !== held) {
      held.forEach((_, i) => positions.remove(i + 1));
      held = current;
      held.forEach((p, i) => positions.put(held.length - i, [stockName(p.symbol), p.instrument, p.positionId].join(" ")));
    }
  }

  function search({ query, kind, limit }: SearchQuery): SearchResults {
    if (failure) throw failure;
    refresh();
    const match = query.match(/[\p{L}\p{N}]+/gu)?.map(word => `"${word}"*`).join(" AND ");
    function group<T>(name: SearchKind, find: (match: string, count: number) => T[]) {
      const n = name === kind ? limit ?? 5 : !kind && limit ? Math.min(limit, 5) : 5;
      const rows = match ? find(match, n + 1) : [];
      const more = rows.length > n;
      if (more) rows.pop();
      return { rows, more };
    }
    return {
      reading: pending.length > 0,
      positions: group("positions", (m, n) => positions.find(m, n).map(id => held[held.length - id])),
      plans: group("plans", plans.find),
      orders: group("orders", (m, n) => h.ordersById(orders.find(m, n))),
      fills: group("fills", (m, n) => h.fillsById(fills.find(m, n))),
      risk: group("risk", risk.find),
      events: group("events", events.find),
    };
  }
  return { search, ready, close() { clearImmediate(timer); finish(); db.close(); } };
}

export function createSearch(history: History) {
  let index: ReturnType<typeof buildIndex> | undefined;
  function read(input: SearchQuery): SearchResults;
  function read<K extends List>(input: ListQuery<K>): Page<K>;
  function read(input: unknown): SearchResults | Page<List>;
  function read(input: unknown) {
    const request = checked(input);
    if ("list" in request) return page(history, request);
    index ??= buildIndex(history);
    return index.search(request);
  }
  return { read, ready: () => index?.ready, close: () => index?.close() };
}
