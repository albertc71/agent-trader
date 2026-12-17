import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import type { IndexedStore } from "./search-worker.ts";
import type { History } from "../../src/loop/service.ts";
import type { ChangedKeys, Changes, HistoryRows, List, ListQuery, Page, SearchKind, SearchQuery, SearchResults } from "./panel/model.ts";
import { activitySummary, entries, events, exits, failures, gateName, modes, orderKinds, orderStates, planText, riskKinds, searchWords, stockName, stockText, terms, triggers } from "./panel/words.ts";

const kinds: SearchKind[] = ["positions", "plans", "orders", "fills", "risk", "events"];
const lists: List[] = ["orders", "fills", "risk", "events", "news", "charts", "plans"];

function checked(input: unknown): SearchQuery | ListQuery | Changes {
  const invalid = new TypeError("Invalid history request.");
  if (!input || typeof input !== "object" || Array.isArray(input)) throw invalid;
  const { query, kind, list, limit, from, after, changes, since } = input as Record<string, unknown>;
  const only = (...fields: string[]) => Object.keys(input).every(key => fields.includes(key));
  const number = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
  const id = (value: unknown) => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
  const key = (name: unknown, value: unknown) => name === "orders" ? id(value)
    : name === "fills" ? id(value) || typeof value === "string" && /^venue:[1-9]\d{0,15}$/.test(value) : number(value);
  if (only("changes", "since") && changes !== "plans" && lists.includes(changes as List) && (since === 0 || number(since))) return input as Changes;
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

function page(history: History, { list, from, after, limit }: ListQuery, match?: string, lookup?: ReturnType<History["instruments"]>) {
  function read() {
    if (list === "orders") {
      const cursor = typeof after === "object" && "updatedAt" in after ? after : undefined;
      const anchor = typeof from === "string" ? history.order(from) : cursor;
      if (anchor === null) return [];
      const rows = history.orders(limit + (cursor ? 2 : 1), anchor, match, lookup);
      if (cursor && rows[0]?.id === cursor.id && rows[0].updatedAt === cursor.updatedAt && rows[0].createdAt === cursor.createdAt) rows.shift();
      return rows;
    }
    if (list === "fills") {
      const cursor = typeof after === "object" && "executedAt" in after ? after : undefined;
      const anchor = typeof from === "string" ? history.fill(from) : cursor;
      if (anchor === null) return [];
      const rows = history.fills(limit + (cursor ? 2 : 1), anchor, match, lookup);
      if (cursor && rows[0]?.executedAt === cursor.executedAt && rows[0].intentId === cursor.intentId && rows[0].positionId === cursor.positionId) rows.shift();
      return rows;
    }
    const start = typeof after === "number" ? after - 1 : typeof from === "number" ? from : undefined;
    if (list === "plans") return history.plans(limit + 1, start, from ? Number(from) - 1 : 0, match);
    if (list === "news" || list === "charts") return history[list](limit + 1, start);
    return history[list](limit + 1, start, match);
  }
  const rows = read();
  const more = rows.length > limit;
  if (more) rows.length = limit;
  return { rows, more };
}

type Kind = Exclude<SearchKind, "positions">;
const labels = {
  orders: { ...orderKinds, ...orderStates },
  fills: { ...orderKinds, ...entries, ...exits },
  plans: { ...entries, ...modes, ...triggers },
  risk: { ...riskKinds, "kill switch": gateName("kill switch") },
  events: { ...events, ...triggers, ...modes, ...entries, ...orderStates, ...Object.fromEntries(failures),
    "Planner and Jev": terms["Planner and Jev"], "kill switch": terms["Kill switch"], "sec-edgar": "Filing",
    mat: "Material", esc: "Escalate", fallback: "instead of", conv: terms.Conviction, proposal: "Proposed buy at" },
};
const fields: { [K in Kind]: (row: HistoryRows[K][number]) => unknown[] } = {
  orders: i => [stockName(i.symbol), i.kind, orderKinds[i.kind], i.state, orderStates[i.state], i.subject, i.orderId, i.positionId, i.detail],
  fills: f => [stockName(f.symbol), f.kind, orderKinds[f.kind], f.instrument, f.orderId, f.positionId, f.entryCondition,
    entries[f.entryCondition as keyof typeof entries], f.exitReason, exits[f.exitReason as keyof typeof exits], f.strategyId],
  plans: p => [planText(p.plan), ...Object.values(p.plan.stocks).map(stockText)],
  risk: e => [e.symbol, e.kind, riskKinds[e.kind], e.gate, e.gateName, gateName(e.gateName), e.limit, e.detail],
  events: e => [e.symbol, e.kind, events[e.kind], e.summary, activitySummary(e), e.detail],
};

function search(h: History, { query, kind, after, limit }: SearchQuery, reading: boolean, installed: boolean): SearchResults {
  const words = [...new Set(searchWords(query))];
  const held = h.positions();
  const lookup = h.instruments();
  for (const p of held) if (p.instrument) lookup.set(p.instrument, p.symbol);
  const names = [...lookup].map(([key, symbol]) => [Buffer.from(key).toString("hex"), searchWords(symbol)] as const);
  function matches(values: unknown[]) {
    const tokens = searchWords(values.join(" "));
    return words.every(word => tokens.some(token => token.startsWith(word)));
  }
  const count = (name: SearchKind) => kind === name ? limit ?? 5 : Math.min(kind ? 5 : limit ?? 5, 5);
  function find<K extends Kind>(list: K) {
    const n = count(list);
    const rows: HistoryRows[K][number][] = [];
    if (!installed || !words.length || !h.searchable.includes(list)) return { rows, more: false };
    const match = words.map(word => {
      const choices = [`"${word}"*`];
      for (const [value, label] of Object.entries(labels[list])) {
        if (label.toLowerCase().includes(word) && searchWords(label).some(token => token.startsWith(word)) && !searchWords(value).some(token => token.startsWith(word))) {
          choices.push("(" + searchWords(value).map(w => `"${w}"`).join(" AND ") + ")");
        }
      }
      // Private-use tokens separate unresolved names and whole instrument keys from typed words.
      if (list === "orders" || list === "fills") {
        choices.push("\uE001");
        for (const [key, tokens] of names) if (tokens.some(token => token.startsWith(word))) choices.push("\uE000" + key);
      }
      return "(" + choices.join(" OR ") + ")";
    }).join(" AND ");
    return h.indexes[list].snapshot(() => {
      const cursor = kind === list ? after : undefined;
      let start: ListQuery["after"] = typeof cursor === "string" ? (list === "orders" ? h.order(cursor) : h.fill(cursor)) ?? undefined : cursor;
      if (cursor && !start) return { rows, more: false };
      // A stored word can have different labels in different contexts. Check its actual rendering in this snapshot.
      for (;;) {
        const batch = page(h, { list, limit: n + 1, after: start }, match, lookup);
        for (const row of batch.rows) {
          if (matches(fields[list](row as never))) rows.push(row as HistoryRows[K][number]);
          if (rows.length > n) return { rows: rows.slice(0, n), more: true };
        }
        if (!batch.more) return { rows, more: false };
        const last = batch.rows.at(-1)!;
        start = "seq" in last ? last.seq : "id" in last && typeof last.id === "number" ? last.id : last as ListQuery["after"];
      }
    });
  }
  const cursor = kind === "positions" && after !== undefined ? held.findIndex(p => p.positionId === after) : -1;
  const positions = words.length && !(kind === "positions" && after && cursor < 0)
    ? held.slice(cursor + 1).filter(p => matches([stockName(p.symbol), p.instrument, p.positionId])) : [];
  // Changes whenever rows a later page continues from may have moved.
  // Stock names count too: a row that gains its name can start to match above where More continues.
  const revision = JSON.stringify([...(["orders", "fills", "risk", "events"] as const).map(list => h.revision(list)),
    h.plans(1)[0]?.seq, [...lookup], held.map(p => [p.positionId, p.instrument, p.symbol])]);
  return {
    reading, revision, positions: { rows: positions.slice(0, count("positions")), more: positions.length > count("positions") },
    orders: find("orders"), fills: find("fills"), plans: find("plans"), risk: find("risk"), events: find("events"),
  };
}

function startIndexer(stores: IndexedStore[], answered: (ask: number) => void, failed: (error: Error) => void) {
  const url = new URL(import.meta.url.endsWith(".ts") ? "./search-worker.ts" : "./search-worker.mjs", import.meta.url);
  // The worker's Node loader cannot rely on Electron's archive-aware filesystem.
  const worker = new Worker(url.pathname.includes(".asar/") ? new URL("data:text/javascript;base64," + readFileSync(url, "base64")) : url, { workerData: stores });
  worker.on("message", answered);
  worker.on("error", error => failed(new Error(`History indexing failed: ${error.message}`)));
  const exited = new Promise<void>(resolve => worker.once("exit", () => resolve()));
  return { worker, exited };
}

export function createSearch(history: History) {
  const indexes = [...new Set(Object.values(history.indexes))];
  // Only these need an index file; a fault in another store's history leaves search running.
  const searched = [...new Set(history.searchable.map(list => history.indexes[list]))];
  const logged = [...new Set(history.logged.map(list => history.indexes[list]))];
  let indexer: ReturnType<typeof startIndexer> | undefined;
  let closed = false, asked = 0;
  let warmup: Promise<void> | undefined;
  let failure: Error | undefined;
  const waiting: { ask: number; resolve: () => void; reject: (error: Error) => void }[] = [];
  function fail(error: Error) {
    failure ??= error;
    for (const request of waiting.splice(0)) request.reject(failure);
  }
  function answered(ask: number) {
    for (let i = waiting.length - 1; i >= 0; i--) if (waiting[i].ask <= ask) waiting.splice(i, 1)[0].resolve();
    if (closed || warmup) return;
    // The first search would otherwise prepare every statement while someone waits for it.
    warmup = setImmediate().then(() => {
      if (!closed) read({ query: "aapl" });
    }).catch(() => {});
  }
  // Starts indexing, or asks the indexer to take up the rows changed since it last ran.
  function start() {
    if (closed || failure) return;
    try {
      // On the engine's thread: a quick change to each store, once.
      for (const index of searched) index.install();
      for (const index of logged) {
        try { index.install(); } catch { /* Their lists are then read again in full after any change. */ }
      }
      indexer ??= startIndexer(searched.map(index => ({ file: index.file(), tables: index.tables })), answered, fail);
      indexer.worker.postMessage(++asked);
    } catch (error) { fail(new Error(`History indexing failed: ${(error as Error).message}`)); }
  }
  function read(input: SearchQuery): SearchResults;
  function read<K extends List>(input: ListQuery<K>): Page<K>;
  function read(input: Changes): ChangedKeys;
  function read(input: unknown): SearchResults | Page<List> | ChangedKeys;
  function read(input: unknown) {
    const request = checked(input);
    if ("list" in request) {
      const { list } = request;
      // The rows and their log position come from one snapshot, so Show older can tell whether
      // a change landed between two of its reads.
      return history.indexes[list].read(() => ({ ...page(history, request),
        ...(list !== "plans" && { revision: history.revision(list) }) }));
    }
    if ("changes" in request) return history.changes(request.changes, request.since);
    // A search only reads: indexing starts from the engine's own schedule.
    if (failure) throw failure;
    // Asked every time: a trading write can remove a store's index between two searches.
    const installed = searched.every(index => index.installed);
    const ready = installed && searched.every(index => index.ready());
    return history.indexes.orders.read(() => search(history, request, !ready, installed));
  }
  return {
    start,
    read,
    // Resolves when the indexer has taken up everything stored before this call.
    ready: () => new Promise<void>((resolve, reject) => {
      start();
      if (failure) return reject(failure);
      if (closed) return resolve();
      waiting.push({ ask: asked, resolve, reject });
    }),
    async close() {
      closed = true;
      for (const request of waiting.splice(0)) request.resolve();
      indexer?.worker.postMessage("stop");
      await indexer?.exited;
      // The first reply can queue work on this thread just before the indexer exits.
      await warmup;
      for (const index of indexes) index.close();
    },
  };
}
