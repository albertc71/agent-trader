import { DatabaseSync } from "node:sqlite";
import type { FillRow, Intent } from "../../src/orders/journal.ts";
import type { History } from "../../src/loop/service.ts";
import type { HistoryRows, List, ListQuery, Page, SearchKind, SearchQuery, SearchResults } from "./panel/model.ts";
import { activitySummary, entries, events, exits, fillKey, gateName, orderKinds, orderStates, planText, riskKinds, searchWords, stockName, stockText } from "./panel/words.ts";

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

type Row<K extends SearchKind> = HistoryRows[K][number];

function orderText(i: Row<"orders">) {
  return [stockName(i.symbol), i.kind, orderKinds[i.kind], i.state, orderStates[i.state], i.subject, i.orderId, i.positionId, i.detail].join(" ");
}

function fillText(f: Row<"fills">) {
  return [stockName(f.symbol), f.kind, orderKinds[f.kind], f.instrument, f.orderId, f.positionId,
    f.entryCondition, entries[f.entryCondition as keyof typeof entries], f.exitReason, exits[f.exitReason as keyof typeof exits], f.strategyId].join(" ");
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
  const find = db.prepare(`SELECT rowid FROM ${name}(?) WHERE rowid < ? ORDER BY rowid DESC LIMIT ?`);
  return {
    put: (id: number, words: string) => put.run(id, words),
    remove: (id: number) => remove.run(id),
    find: (match: string, count: number, before = Number.MAX_SAFE_INTEGER) => find.all(match, before, count).map(r => Number(r.rowid)),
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
    if (previous?.sort === entry.sort) {
      if (previous.words !== entry.words) {
        previous.words = entry.words;
        index.put(previous.id, entry.words);
      }
      return;
    }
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
  return {
    put, has: (key: string) => byKey.has(key),
    find(match: string, count: number, after?: string | number) {
      const before = after === undefined ? undefined : byKey.get(String(after))?.id;
      if (after !== undefined && before === undefined) return [];
      return index.find(match, count, before).map(id => keys.get(id)!);
    },
  };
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
  let ready = Promise.resolve();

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
      find: (match: string, count: number, after?: string | number) => index.find(match, count, after === undefined ? undefined : Number(after)).map(seq => read(1, seq, seq - 1)[0]),
    };
  }
  const events = sequence("events", h.events, eventText);
  const risk = sequence("risk", h.risk, riskText);
  const plans = sequence("plans", h.plans, ({ plan }) => [planText(plan), ...Object.values(plan.stocks).map(stockText)].join(" "));

  // Only rows without a saved symbol depend on later instrument, position or journal names.
  const inferredOrders = new Set<string>();
  const inferredFills = new Set<string>();
  let names = "";
  function indexOrders(rows: Intent[]) {
    for (const row of rows) {
      const symbol = (row.payload as { symbol?: string } | null)?.symbol;
      if (typeof symbol !== "string" || stockName(symbol) !== symbol) inferredOrders.add(row.id);
    }
    h.named(rows, []).recentIntents.forEach(orders.put);
  }
  function indexFills(rows: FillRow[]) {
    for (const row of rows) if (stockName(row.symbol) !== row.symbol) inferredFills.add(fillKey(row));
    h.named([], rows).fills.forEach(fills.put);
  }
  function journalPages<T>(read: (limit: number, from?: T) => T[], add: (rows: T[]) => void) {
    let from: T | undefined;
    return () => {
      const rows = read(batch + 1, from);
      from = rows[batch];
      add(rows.slice(0, batch));
      return !!from;
    };
  }
  pending.push(journalPages<Intent>(h.rawOrders, indexOrders), journalPages<FillRow>(h.rawFills, indexFills), plans.older, risk.older, events.older);

  function changes(read: History["changedOrders"], after: number, through: number, add: (ids: string[]) => void) {
    function chunk() {
      const rows = read(after, through, batch);
      if (!rows.length) return false;
      add([...new Set(rows.map(row => row.id))]);
      through = rows.at(-1)!.seq - 1;
      return rows.length === batch && through > after;
    }
    if (through > after && (pending.length || chunk())) pending.push(chunk);
  }

  function drain<T>(keys: Set<T>, add: (ids: T[]) => void) {
    const iterator = keys.values();
    let left = keys.size;
    function chunk() {
      const ids: T[] = [];
      while (left && ids.length < batch) {
        ids.push(iterator.next().value!);
        left--;
      }
      add(ids);
      return left > 0;
    }
    if (left && (pending.length || chunk())) pending.push(chunk);
  }

  const reloadOrders = (ids: string[]) => indexOrders(ids.map(id => h.order(id)!));
  const reloadFills = (ids: string[]) => indexFills(ids.map(id => h.fill(id)!));
  function refresh() {
    const next = h.cursors();
    changes(h.changedOrders, cursor.orders, next.orders, reloadOrders);
    changes(h.addedFills, cursor.fills, next.fills, reloadFills);
    drain(h.changedAttributions(), ids => reloadFills(ids.filter(fills.has)));
    drain(h.releasedApprovals(), ids => ids.forEach(risk.reload));
    const venues = h.addedVenues();
    drain(venues, reloadFills);
    if (next.venue - cursor.venue !== venues.size) {
      let after = 0;
      function chunk() {
        const ids = h.venueKeys(after, batch);
        after = ids.at(-1) ?? after;
        reloadFills(ids.map(id => `venue:${id}`).filter(key => !fills.has(key)));
        return ids.length === batch;
      }
      if (pending.length || chunk()) pending.push(chunk);
    }
    const current = h.positions();
    const source = JSON.stringify([current.map(p => [p.positionId, p.instrument, p.symbol]), [...h.instruments()]]);
    if (names !== source || next.orders !== cursor.orders || next.fills !== cursor.fills) {
      drain(inferredOrders, reloadOrders);
      drain(inferredFills, reloadFills);
    }
    if (current !== held || names !== source) {
      held.forEach((_, i) => positions.remove(i + 1));
      held = current;
      held.forEach((p, i) => positions.put(held.length - i, [stockName(p.symbol), p.instrument, p.positionId].join(" ")));
    }
    names = source;
    cursor = next;
    events.refresh();
    risk.refresh();
    plans.refresh();
    if (pending.length && !timer) {
      ready = new Promise<void>(resolve => { finish = resolve; });
      timer = setImmediate(step);
    }
  }

  function search({ query, kind, limit, after }: SearchQuery): SearchResults {
    if (failure) throw failure;
    refresh();
    const match = searchWords(query).map(word => `"${word}"*`).join(" AND ");
    function group<T>(name: SearchKind, find: (match: string, count: number, cursor?: string | number) => T[]) {
      const n = name === kind ? limit ?? 5 : !kind && limit ? Math.min(limit, 5) : 5;
      const rows = match ? find(match, n + 1, name === kind ? after : undefined) : [];
      const more = rows.length > n;
      if (more) rows.pop();
      return { rows, more };
    }
    return {
      reading: pending.length > 0,
      positions: group("positions", (m, n, cursor) => {
        const at = cursor === undefined ? -1 : held.findIndex(p => p.positionId === cursor);
        if (cursor !== undefined && at < 0) return [];
        return positions.find(m, n, held.length - at).map(id => held[held.length - id]);
      }),
      plans: group("plans", plans.find),
      orders: group("orders", (m, n, cursor) => h.ordersById(orders.find(m, n, cursor))),
      fills: group("fills", (m, n, cursor) => h.fillsById(fills.find(m, n, cursor))),
      risk: group("risk", risk.find),
      events: group("events", events.find),
    };
  }
  return { search, get ready() { return ready; }, close() { clearImmediate(timer); finish?.(); db.close(); } };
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
