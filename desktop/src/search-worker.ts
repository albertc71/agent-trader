import { DatabaseSync } from "node:sqlite";
import { parentPort } from "node:worker_threads";
import type { HistoryRows, SearchQuery } from "./panel/model.ts";
import { activitySummary, entries, events, exits, fillKey, gateName, orderKinds, orderStates, planText, riskKinds, stockName, stockText } from "./panel/words.ts";

type Kind = "orders" | "fills" | "plans" | "risk" | "events";
export type Batch = { [K in Kind]: { kind: K; rows: HistoryRows[K] } }[Kind];
export type Hits = { [K in Kind]: K extends "orders" | "fills" ? string[] : number[] };

const db = new DatabaseSync(":memory:");
function table(name: Kind) {
  db.exec(`CREATE VIRTUAL TABLE ${name} USING fts5(words, content='', contentless_delete=1, detail=none, prefix='1 2 3 4 5 6 7 8')`);
  const put = db.prepare(`INSERT OR REPLACE INTO ${name}(rowid, words) VALUES (?, ?)`);
  const remove = db.prepare(`DELETE FROM ${name} WHERE rowid = ?`);
  const find = db.prepare(`SELECT rowid FROM ${name}(?) WHERE rowid < ? ORDER BY rowid DESC LIMIT ?`);
  return { put, remove, find };
}

// The journal sorts timestamp text, so offsets must not shift a row into another wall-clock second.
// Read the whole boundary second and let the full tuple order fractions, offsets and ties.
function journal(name: "orders" | "fills") {
  const index = table(name);
  index.find.setReadBigInts(true);
  type Entry = { id: bigint; key: string; sort: string };
  const byKey = new Map<string, Entry>();
  const byId = new Map<bigint, Entry>();
  const slots = new Map<bigint, bigint>();
  return {
    put(key: string, time: string, sort: string, words: string) {
      const second = BigInt(Date.parse(time.slice(0, 19) + "Z") / 1000);
      const old = byKey.get(key);
      let id = old?.id;
      if (id === undefined || id >> 20n !== second) {
        if (old) {
          index.remove.run(old.id);
          byId.delete(old.id);
        }
        const slot = slots.get(second) ?? 0n;
        if (slot >= 1n << 20n) throw new Error("Too many journal entries in one second.");
        slots.set(second, slot + 1n);
        id = (second << 20n) + slot;
      }
      const entry = { id, key, sort };
      byKey.set(key, entry);
      byId.set(id, entry);
      index.put.run(id, words);
    },
    find(match: string, count: number, after?: string | number) {
      const cursor = after === undefined ? undefined : byKey.get(String(after));
      if (after !== undefined && !cursor) return [];
      const before = cursor ? ((cursor.id >> 20n) + 1n) << 20n : (1n << 63n) - 1n;
      const rows: Entry[] = [];
      for (const { rowid } of index.find.iterate(match, before, -1)) {
        const entry = byId.get(rowid as bigint)!;
        if (cursor && entry.sort >= cursor.sort) continue;
        if (rows.length >= count && entry.id >> 20n !== rows[count - 1].id >> 20n) break;
        rows.push(entry);
      }
      rows.sort((a, b) => a.sort > b.sort ? -1 : 1);
      return rows.slice(0, count).map(row => row.key);
    },
  };
}

const orders = journal("orders");
const fills = journal("fills");
const sequence = { events: table("events"), risk: table("risk"), plans: table("plans") };

function add(batch: Batch) {
  db.exec("BEGIN");
  // FTS5 builds posting lists in increasing rowid order. History arrives newest first.
  batch.rows.reverse();
  switch (batch.kind) {
    case "orders":
      for (const i of batch.rows) orders.put(i.id, i.updatedAt, [i.updatedAt, i.createdAt, i.id].join("\0"),
        [stockName(i.symbol), i.kind, orderKinds[i.kind], i.state, orderStates[i.state], i.subject, i.orderId, i.positionId, i.detail].join(" "));
      break;
    case "fills":
      for (const f of batch.rows) fills.put(fillKey(f), f.executedAt, [f.executedAt, fillKey(f)].join("\0"),
        [stockName(f.symbol), f.kind, orderKinds[f.kind], f.instrument, f.orderId, f.positionId,
          f.entryCondition, entries[f.entryCondition as keyof typeof entries], f.exitReason, exits[f.exitReason as keyof typeof exits], f.strategyId].join(" "));
      break;
    case "plans":
      for (const { seq, plan } of batch.rows) sequence.plans.put.run(seq, [planText(plan), ...Object.values(plan.stocks).map(stockText)].join(" "));
      break;
    case "risk":
      for (const e of batch.rows) sequence.risk.put.run(e.seq, [e.symbol, e.kind, riskKinds[e.kind], e.gate, e.gateName, gateName(e.gateName), e.limit, e.detail].join(" "));
      break;
    case "events":
      for (const e of batch.rows) sequence.events.put.run(e.seq, [e.symbol, e.kind, events[e.kind], e.summary, activitySummary(e), e.detail].join(" "));
  }
  db.exec("COMMIT");
}

function search({ query, kind, limit, after }: SearchQuery): Hits {
  const count = (k: Kind) => (kind === k ? limit ?? 5 : kind ? 5 : Math.min(limit ?? 5, 5)) + 1;
  const cursor = (k: Kind) => kind === k ? after : undefined;
  const find = (k: keyof typeof sequence) =>
    sequence[k].find.all(query, cursor(k) ?? Number.MAX_SAFE_INTEGER, count(k)).map(row => Number(row.rowid));
  return {
    orders: orders.find(query, count("orders"), cursor("orders")),
    fills: fills.find(query, count("fills"), cursor("fills")),
    plans: find("plans"), risk: find("risk"), events: find("events"),
  };
}

parentPort!.on("message", (message: Batch | SearchQuery) => {
  parentPort!.postMessage("query" in message ? search(message) : add(message));
});
