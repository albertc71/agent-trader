import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { historyIndexer } from "../../src/history-index.ts";
import { openJevStore } from "../../src/jev/store.ts";
import { recordedParts } from "../../src/loop/runtime.ts";
import { createTradingService, storedHistory } from "../../src/loop/service.ts";
import { openLoopStore } from "../../src/loop/store.ts";
import { openFeedCopyRegistry } from "../../src/market/feed-copy-registry.ts";
import { openMarketStore } from "../../src/market/store.ts";
import { openJournal, type FillRow, type IntentKind, type IntentState } from "../../src/orders/journal.ts";
import { loadPlannerConfig } from "../../src/planner/config.ts";
import { openPlannerStore } from "../../src/planner/store.ts";
import { cacheStatements } from "../../src/sqlite.ts";
import { loadRiskConfig } from "../../src/risk/config.ts";
import { createRiskEngine } from "../../src/risk/engine.ts";
import { openRiskStore } from "../../src/risk/store.ts";
import { AAPL_BUY, inputs, NOW, random } from "../../src/risk/test-inputs.ts";
import { readList, type Loaded } from "../src/panel/read-list.ts";
import { readResults, searchResults } from "../src/panel/search-results.ts";
import { listChanges, listCursor, type HistoryRows, type SearchKind } from "../src/panel/model.ts";
import { createSearch } from "../src/search.ts";

const stocks = ["AAPL", "MSFT", "BARC.L"];
const days = ["2026-12-02", "2026-12-03", "2026-12-04"];
const kinds: SearchKind[] = ["positions", "plans", "orders", "fills", "risk", "events"];
const states: Record<IntentState, string> = {
  saved: "Not answered yet", refused: "Refused", accepted: "Accepted", unknown: "Unknown, check the venue",
  pending: "Waiting", partial: "Partly filled", filled: "Filled", "partial-terminal": "Partly filled, ended",
  "filled-closed": "Filled, since closed", rejected: "Rejected", cancelled: "Cancelled", closed: "Closed",
  "terminal-partial": "Partly closed, needs you", done: "Done", "operator-resolved": "Released by you",
};
const orderKinds = { open: "Buy", close: "Sell", cancel: "Cancel order", edit: "Change stops" };
const position = (positionId: number, symbol: string, instrument: `etoro:${number}`) => ({
  positionId, instrument, symbol, units: 2, openRate: 200, currentPrice: 205, stopLossRate: 196, takeProfitRate: 208, valueCents: 41000,
});
const indexOf = (file: string) => file.replace(/\.sqlite$/, ".search.sqlite");
const fillId = (f: FillRow) => f.intentId ?? `venue:${f.positionId}`;
// A list page also names its log position, which these expectations leave to the Show older test.
const shownPage = (answer: { rows: unknown[]; more: boolean }) => ({ rows: answer.rows, more: answer.more });
const desc = (a: string, b: string) => a === b ? 0 : a > b ? -1 : 1;

function generated(t: TestContext, seed: number, count: number) {
  const root = mkdtempSync(join(tmpdir(), "trader-search-"));
  const file = (name: string) => join(root, name + ".sqlite");
  const stores = {
    journal: openJournal(file("orders"), () => new Date("2026-12-07T14:00:00Z")), riskStore: openRiskStore(file("risk")), loopStore: openLoopStore(file("loop")),
    jevStore: openJevStore(file("jev")), plannerStore: openPlannerStore(file("planner")), marketStore: openMarketStore(file("market")),
  };
  const db = new DatabaseSync(file("orders"));
  db.prepare("ATTACH DATABASE ? AS jev").run(file("jev"));
  const rows: HistoryRows = {
    positions: [position(3384520391, "AAPL", "etoro:1001"), position(3384520392, "MSFT", "etoro:1002")],
    orders: [], fills: [], plans: [], events: [], risk: [], news: [], charts: [],
  };
  for (const [index, symbol] of stocks.entries()) stores.marketStore.putInstrument(symbol, 1001 + index, symbol, "2026-12-01T15:00:00Z");
  const instruments = new Map<`etoro:${number}`, string>();
  const history = storedHistory(stores, () => rows.positions, () => new Map(instruments));
  const search = createSearch(history);
  // node:test runs after hooks in the order they were added, so a store or search a test opens on this folder is
  // closed through closeBeforeRemoval rather than its own later hook: Windows refuses to delete a file still open.
  const closers: (() => unknown)[] = [];
  t.after(async () => {
    // Newest first, and every step runs even when one before it throws, so one failed close does not stop the others.
    const failures: unknown[] = [];
    for (const close of [...closers.reverse(), () => search.close(), () => db.close(), ...Object.values(stores).map(store => () => store.close()),
      () => rmSync(root, { recursive: true, force: true })]) {
      try { await close(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw failures.length === 1 ? failures[0] : new AggregateError(failures, "Cleanup failed");
  });

  const rand = random(seed);
  const pick = <T>(choices: T[]) => choices[Math.floor(rand() * choices.length)];
  const intent = db.prepare(`INSERT INTO intents (id,kind,subject,payload,state,order_id,position_id,detail,lookups,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,1,?,?)`);
  const change = db.prepare("INSERT INTO intent_events (intent_id,at,state,detail) VALUES (?,?,?,?)");
  const own = db.prepare(`INSERT INTO fills (intent_id,kind,order_id,position_id,instrument,price,units,conversion_rate,fees_usd,executed_at,recorded_at)
    VALUES (?,?,?,?,?,200,2,1,0,?,?)`);
  const venue = db.prepare(`INSERT INTO venue_closes (position_id,open_intent_id,instrument,units,close_rate,closed_at,exit,net_profit_usd,fees_usd,realized_pnl_cents,recorded_at)
    VALUES (?,?,?,2,196,?,'stop-loss',-8,0,-800,?)`);
  const news = db.prepare(`INSERT INTO news_screens (screened_at,london_date,symbol,ticker_forward,ticker_reversed,material,direction,
    contradicts,promo,escalate,blocked_buy,proposed_exit,requested_replan,cost_micros,headline) VALUES (?,?,?,?,?,0.5,'positive',0,0,0,0,0,0,2,?)`);
  const chart = db.prepare("INSERT INTO chart_screens (screened_at,london_date,symbol,entry_match,invalidated,cost_micros) VALUES (?,?,?,0.9,0.1,3)");
  let lateFill: FillRow;
  const all = Object.keys(states) as IntentState[];
  function add(n: number) {
    db.exec("BEGIN");
    for (let j = 0; j < n; j++) {
      const i = rows.events.length;
      const symbol = i === 13 ? rows.orders[6].symbol! : pick(stocks);
      const instrument = `etoro:${1001 + stocks.indexOf(symbol)}` as const;
      const day = pick(days);
      const at = day + "T15:00:00.000Z";
      const state = all[i % all.length];
      const kind: IntentKind = state === "done" ? (i % 2 ? "edit" : "cancel")
        : state === "closed" || state === "terminal-partial" ? "close" : "open";
      const id = `intent-${i + 1}`;
      // A stop change can name only a position while its opening fill is still missing.
      const pos = i === 13 ? 106 : i + 100;
      const orderId = ["saved", "refused", "unknown", "done", "operator-resolved"].includes(state) ? null : 13_900_000 + i;
      const positionId = ["filled", "filled-closed", "partial-terminal", "closed"].includes(state) ? pos : null;
      const subject = kind === "open" ? "instrument:" + instrument : kind === "close" ? "position:" + pos
        : kind === "cancel" ? `order:${14000000 + i}` : "position-stops:" + pos;
      const payload = kind === "open" ? { symbol, instrument, units: 2, limitRate: 200, stopLossRate: 196, takeProfitRate: 208 }
        : kind === "close" ? { symbol, instrument, positionId: pos } : kind === "cancel" ? { symbol, instrument, orderId: 14000000 + i }
        : { ...(i === 13 ? {} : { symbol }), positionId: pos, stopLossRate: 197 };
      const detail = state === "unknown" ? "Lookup failed: timeout" : null;
      intent.run(id, kind, subject, JSON.stringify(payload), state, orderId, positionId, detail, at, at);
      change.run(id, at, state, detail);
      rows.orders.push({ id, kind, subject, payload, state, orderId: kind === "cancel" ? 14000000 + i : orderId,
        positionId, detail, lookups: 1, createdAt: at, updatedAt: at, symbol });
      if (positionId && (kind === "open" || kind === "close")) {
        const fill: FillRow = { intentId: id, kind, orderId, positionId: pos, symbol, instrument, executedAt: at,
          units: 2, price: 200, conversionRate: 1, feesUsd: 0, slippageBps: null, realizedPnlCents: null, entryCondition: null,
          strategyId: null, planSeq: null, exitReason: null, conviction: null, gitHead: null, riskConfigSha256: null, plannerConfigSha256: null };
        if (i === 6) lateFill = fill;
        else {
          own.run(id, kind, orderId, pos, instrument, at, at);
          rows.fills.push(fill);
        }
        if (state === "filled-closed" && i > 10) addVenue(rows.fills.at(-1)!);
      }
      const gate = i % 37 === 1 ? { kind: "approve" as const, gate: 9, gateName: "churn brakes", limit: "buy", afterCents: 1500 }
        : i % 3 === 0 ? { kind: "block" as const, gate: 1, gateName: "kill switch", limit: "HALT", afterCents: 0 }
        : { kind: "clamp" as const, gate: 6, gateName: "size caps", limit: "stock maximum", afterCents: 1000 };
      const risk = { ...gate, symbol, beforeCents: 1500, detail: pick([null, "Position limit"]) };
      stores.riskStore.logEvent(new Date(at), risk);
      rows.risk.unshift({ ...risk, at, day, seq: i + 1 });
      const event = i % 3 === 0 ? { kind: "error" as const, summary: "Reconciliation failed", detail: "Lookup timeout" }
        : { kind: "jev-chart" as const, summary: "Chart screen entry_match=0.90, invalidated=0.10", detail: null };
      stores.loopStore.logEvent(at, event.kind, symbol, event.summary, event.detail);
      rows.events.unshift({ ...event, symbol, at, seq: i + 1 });
      const headline = symbol + " reports earnings";
      news.run(at, day, symbol, symbol, symbol, headline);
      chart.run(at, day, symbol);
      const screen = { id: i + 1, symbol, screenedAt: at, londonDate: day };
      rows.news.unshift({ ...screen, tickerForward: symbol, tickerReversed: symbol, direction: "positive", material: 0.5,
        contradicts: 0, promo: 0, escalate: 0, blockedBuy: false, proposedExit: false, requestedReplan: false, headline, costMicros: 2 });
      rows.charts.unshift({ ...screen, entryMatch: 0.9, invalidated: 0.1, costMicros: 3 });
      if (i % 8 === 0) {
        const plan: HistoryRows["plans"][number]["plan"] = {
          version: "tradingagents-v0.7.1", date: day, generatedAt: at, market: symbol === "BARC.L" ? "uk" : "us",
          trigger: "manual", mode: "jev-only", marketView: "Strong market", noTradeReasons: [],
          stocks: { [symbol]: { symbol, rating: "Overweight", conviction: 0.8, thesis: "Rising earnings",
            entryCondition: "breakout_above_prior_high", invalidation: "Below 200", positionSharePct: 4 } }, ratings: { [symbol]: "Overweight" },
          usage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0, calls: 0 },
        };
        stores.plannerStore.savePlan(plan);
        rows.plans.unshift({ seq: rows.plans.length + 1, plan });
      }
    }
    db.exec("COMMIT");
    rows.orders.sort((a, b) => desc(a.updatedAt, b.updatedAt) || desc(a.createdAt, b.createdAt) || desc(a.id, b.id));
    rows.fills.sort((a, b) => desc(a.executedAt, b.executedAt) || desc(fillId(a), fillId(b)));
  }
  function addVenue(f: FillRow) {
    venue.run(f.positionId, f.intentId, f.instrument, f.executedAt, f.executedAt);
    rows.fills.push({ ...f, intentId: null, orderId: null, kind: "close", conversionRate: null, price: 196,
      exitReason: "venue-stop-loss", realizedPnlCents: -800 });
  }
  function update(shuffle = false) {
    const unknown = rows.orders.filter(o => o.state === "unknown");
    const item = shuffle ? pick(unknown) : unknown[0];
    item.state = "operator-resolved";
    item.detail = "Resolved by operator: cancelled manually";
    item.updatedAt = "2026-12-07T14:00:00.000Z";
    db.prepare("UPDATE intents SET state=?, detail=?, updated_at=? WHERE id=?").run(item.state, item.detail, item.updatedAt, item.id);
    change.run(item.id, item.updatedAt, item.state, item.detail);
    const closes = rows.fills.filter(f => f.intentId === null);
    const closed = shuffle ? pick(closes) : closes[0];
    const opened = rows.fills.find(f => f.intentId && f.positionId === closed.positionId)!;
    stores.journal.recordAttribution(opened.intentId!, { strategyId: "momentum" });
    opened.strategyId = closed.strategyId = "momentum";
    const late = shuffle ? pick(rows.fills.filter(f => f.kind === "open" && !closes.some(v => v.positionId === f.positionId)))
      : rows.fills.find(f => f.intentId === "intent-9")!;
    addVenue(late);
    own.run(lateFill.intentId, lateFill.kind, lateFill.orderId, lateFill.positionId, lateFill.instrument, lateFill.executedAt, item.updatedAt);
    rows.fills.push(lateFill);
    stores.journal.recordAttribution(late.intentId!, { entryCondition: "pullback_to_20_avg" });
    late.entryCondition = "pullback_to_20_avg";
    const approval = pick(rows.risk.filter(e => e.kind === "approve" && e.limit === "buy"));
    stores.riskStore.releaseApproval(approval.seq);
    approval.limit = "buy not sent";
    rows.positions = [position(3384520393, "BARC.L", "etoro:1003")];
    add(19);
  }
  add(count);
  const closeBeforeRemoval = (close: () => unknown) => { closers.push(close); };
  return { search, rows, update, add, db, instruments, intent, change, own, venue, stores, root, file, closeBeforeRemoval };
}

const text: { [K in SearchKind]: (row: HistoryRows[K][number]) => string } = {
  positions: p => [p.symbol, p.positionId, p.instrument].join(" "),
  orders: i => [i.symbol, i.kind, orderKinds[i.kind], i.state, states[i.state], i.subject, i.orderId, i.positionId, i.detail].join(" "),
  fills: f => [f.symbol, f.kind, orderKinds[f.kind], f.instrument, f.orderId, f.positionId, f.strategyId, f.entryCondition && "pullback_to_20_avg Back near the 20-day average", f.exitReason && "venue-stop-loss Stop loss reached"].join(" "),
  events: e => [e.symbol, e.kind, e.summary, e.detail, e.kind === "error" ? "Order sync failed" : "Chart check Entry match Invalidated"].join(" "),
  risk: e => [e.symbol, e.gate, e.gateName, e.limit, e.detail, e.kind === "block" ? "block blocked HALT switch" : e.kind === "approve" ? "approve approved" : "clamp reduced"].join(" "),
  plans: p => [p.plan.date, p.plan.market, ...Object.keys(p.plan.stocks),
    "manual jev-only quick checks only strong market overweight rising earnings breakout_above_prior_high above the previous day’s high"].join(" "),
};

function matches(query: string, value: string) {
  const words = value.toLowerCase().split(/[^a-z0-9]+/);
  const typed = query.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return typed.length > 0 && typed.every(term => words.some(word => word.startsWith(term)));
}

// User request — "find positions, plans, orders, fills, risk gates and events by stock symbol, order number or words, across the whole history"
test("R1 A search returns, for each kind, the newest stored rows that contain every typed word, none missing and none extra, including rows saved or changed since the last search.", async t => {
  for (let seed = 0x5eed; seed < 0x5ef3; seed++) {
    const { search, rows, update } = generated(t, seed, 235 + seed % 30);
    assert.equal((await search.read({ query: "" })).reading, true);
    await search.ready();
    async function compare<K extends SearchKind>(kind: K, query: string) {
      const result = await search.read({ query, kind, limit: 17 });
      assert.equal(result.reading, false);
      for (const k of kinds) {
        const limit = k === kind ? 17 : 5;
        const all = rows[k].filter(row => matches(query, text[k](row as never)));
        assert.deepEqual(result[k], { rows: all.slice(0, limit), more: all.length > limit }, `${seed} ${k}: ${query}`);
      }
    }
    const queries = ["AaPl", "BARC.L", "MSFT", "13900008", "13900006", "not sent", "near aver", "3384520391", "108", "BUY", "chAn st", "cancel order",
      "106 change", "partly fill", "terminal-partial", "closed", "lookup time", "not answered", "operator-resolved", "released manually",
      "stop loss", "venue-stop", "momentum", "reduced", "barc size", "HALT switch", "position lim", "overweight", "rising earn",
      "strong", "previous day", "quick checks", "order sync", "Jev_chart", "chart check", '"aapl" OR buy*', "!!!"];
    for (const query of queries) await compare("orders", query);
    async function pages(kind: SearchKind, query: string, limit: number, between?: () => void) {
      const key = (row: HistoryRows[SearchKind][number]) => "seq" in row ? row.seq : "intentId" in row ? fillId(row)
        : "id" in row ? row.id : row.positionId;
      const seen = new Set<string | number>();
      let after: string | number | undefined;
      for (;;) {
        const scan = rows[kind].filter(row => matches(query, text[kind](row as never)));
        const start = after === undefined ? 0 : scan.findIndex(row => key(row) === after) + 1;
        const group = (await search.read({ query, kind, limit, after }))[kind];
        assert.deepEqual(group, { rows: scan.slice(start, start + limit), more: scan.length > start + limit });
        for (const row of group.rows) {
          assert.ok(!seen.has(key(row)));
          seen.add(key(row));
        }
        if (!group.more) break;
        if (after === undefined) between?.();
        after = key(group.rows.at(-1)!);
      }
      return seen.size;
    }
    await pages("positions", "etoro", 1);
    await pages("plans", "strong", 8);
    await pages("risk", "reduced", 21);
    await pages("fills", "etoro", 12);
    assert.ok(await pages("events", "chart", 31) > 100);
    const moved = rows.orders.find(o => o.state === "unknown")!.id;
    assert.ok(await pages("orders", "buy", 37, update) > 100);
    const current = rows.orders.filter(o => matches("buy", text.orders(o)));
    assert.equal(current[0].id, moved);
    assert.deepEqual((await search.read({ query: "buy", kind: "orders", after: moved })).orders.rows, current.slice(1, 6));
    for (const query of queries) await compare("fills", query);
  }
});

// User request — search returns matches in the list's own order.
test("Orders and fills page by saved timestamp text even when offsets reverse the order of instants", async t => {
  const { search, intent, change, own, venue } = generated(t, 0x515, 0);
  const payload = JSON.stringify({ symbol: "AAPL", instrument: "etoro:1001", units: 2, limitRate: 200 });
  for (const [i, at] of ["2026-12-04T16:30:00+01:00", "2026-12-04T16:00:00Z", "2026-12-04T15:30:00-01:00"].entries()) {
    const id = `buy-${i}`;
    const state = i === 0 ? "filled-closed" : "filled";
    intent.run(id, "open", "instrument:etoro:1001", payload, state, 13900000 + i, 3384520391 + i, null, at, at);
    change.run(id, at, state, null);
    own.run(id, "open", 13900000 + i, 3384520391 + i, "etoro:1001", at, at);
  }
  venue.run(3384520391, "buy-0", "etoro:1001", "2026-12-04T16:30:00.500+01:00", "2026-12-04T16:31:00Z");
  await search.ready();
  for (const kind of ["orders", "fills"] as const) {
    const expected = kind === "orders" ? ["buy-0", "buy-1", "buy-2"] : ["venue:3384520391", "buy-0", "buy-1", "buy-2"];
    for (const [i, id] of expected.entries()) {
      const page = (await search.read({ query: "aapl", kind, limit: 1, after: expected[i - 1] }))[kind];
      assert.deepEqual(page.rows.map(row => "intentId" in row ? fillId(row) : row.id), [id]);
      assert.equal(page.more, i + 1 < expected.length);
    }
  }
});

// Review — wrong-plan-stock. An exact ticker takes priority over a market-wide match.
test("A plan hit names the matching stock or the plan itself for a market-wide match", async t => {
  const { search, rows, stores } = generated(t, 0x511, 1);
  const base = rows.plans[0].plan;
  const stock = Object.values(base.stocks)[0];
  stores.plannerStore.savePlan({ ...base, market: "us", marketView: "Retail demand improving for AAPL", stocks: {
    AAPL: { ...stock, symbol: "AAPL", thesis: "Earnings in line, unsurprising outlook" },
    MSFT: { ...stock, symbol: "MSFT", thesis: "Earnings surprise in cloud services" },
  }, ratings: { AAPL: "Overweight", MSFT: "Overweight" } });
  stores.plannerStore.savePlan({ ...base, market: "uk", noTradeReasons: ["BARC.L awaits earnings"], stocks: {
    "BARC.L": { ...stock, symbol: "BARC.L", rating: "Hold", entryCondition: "none", positionSharePct: 0 },
  }, ratings: { "BARC.L": "Hold" } });
  await search.ready();
  async function hit(query: string, seq = 2) {
    return searchResults(await search.read({ query }), query).find(r => r.target.kind === "plans" && r.target.key === seq)!;
  }
  assert.equal((await hit("aapl")).target.symbol, "AAPL");
  assert.match((await hit("retail AAPL")).title, /AAPL/);
  assert.equal((await hit("barc.l", 3)).target.symbol, "BARC.L");
  assert.match((await hit("barc.l", 3)).title, /BARC\.L/);
  assert.equal((await hit("barc", 3)).target.symbol, undefined);
  assert.equal((await hit("earnings surprise")).target.symbol, "MSFT");
  assert.match((await hit("RETAIL earn surp")).title, /MSFT/);
  assert.equal((await hit("retail demand")).target.symbol, undefined);
  assert.doesNotMatch((await hit("retail demand")).title, /AAPL|MSFT/);
});

// Review — stale-stock-index. Missing names can arrive from the account, instrument lookup or journal.
test("Orders and fills become searchable by their newly known stock and stop matching Unknown stock", async t => {
  const { search, rows, instruments, intent, change, own } = generated(t, 0x521, 0);
  const at = "2026-12-04T15:00:00.000Z";
  rows.positions = [];
  for (let i = 1; i <= 3; i++) {
    const instrument = `etoro:${1000 + i}`;
    const id = `open-${i}`;
    intent.run(id, "open", "instrument:" + instrument, JSON.stringify({ instrument, units: 2, limitRate: 200 }),
      "filled", 13900000 + i, 3384520390 + i, null, at, at);
    change.run(id, at, "filled", null);
    own.run(id, "open", 13900000 + i, 3384520390 + i, instrument, at, at);
  }
  await search.ready();
  async function check(query: string, expected: string[]) {
    const answer = await search.read({ query });
    assert.deepEqual(answer.orders.rows.filter(o => o.kind === "open").map(o => o.id), expected);
    assert.deepEqual(answer.fills.rows.map(f => f.intentId), expected);
  }
  await check("unknown stock", ["open-3", "open-2", "open-1"]);
  rows.positions = [position(3384520391, "AAPL", "etoro:1001")];
  await check("aapl", ["open-1"]);
  instruments.set("etoro:1002", "MSFT");
  await check("msft", ["open-2"]);
  intent.run("stops", "edit", "position-stops:3384520393", JSON.stringify({ positionId: 3384520393, symbol: "BARC.L", stopLossRate: 198 }),
    "done", null, null, null, at, at);
  change.run("stops", at, "done", null);
  await check("barc.l", ["open-3"]);
  await check("unknown stock", []);
});

// User request — "search reads stored data only": a search never starts or writes an index.
test("Searching before indexing starts writes nothing, and closing prevents a later start", async t => {
  const data = generated(t, 0x527, 4);
  const closed = generated(t, 0x529, 4);
  const indexed = ({ stores }: typeof data) => Object.values(stores).some(store => "index" in store && store.index.installed);
  assert.equal(data.search.read({ query: "timeout" }).reading, true);
  await closed.search.close();
  await closed.search.ready();
  // Another index built from start to end gives a wrongly started one the time to show itself.
  await generated(t, 0x528, 4).search.ready();
  assert.deepEqual([data, closed].map(indexed), [false, false]);
  await data.search.ready();
  assert.equal(indexed(data), true);
  assert.deepEqual(data.search.read({ query: "timeout" }).orders.rows.map(o => o.id), ["intent-4"]);
});

// Captain's review decision — keep index build work off the queue that takes HALT.
test("Indexing finishes while the engine thread is busy", t => {
  const data = generated(t, 0x525, 600);
  data.search.start();
  const done = () => {
    try {
      const db = new DatabaseSync(indexOf(data.file("orders")), { readOnly: true });
      try { return !db.prepare("SELECT 1 FROM history_progress WHERE through IS NOT NULL").get(); } finally { db.close(); }
    } catch { return false; }
  };
  // This thread never yields below, so only another thread can finish the index.
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 30_000;
  while (!done() && Date.now() < deadline) Atomics.wait(pause, 0, 0, 20);
  assert.equal(done(), true);
});

// First start — changes before the log exists cannot be recovered from its first revision.
test("Orders loaded before the change log exists need a full re-read after installation, but reopening uses the saved log immediately", async t => {
  const data = generated(t, 0x529, 80);
  const { service } = recordedService(data);
  const first = service.getState();
  assert.ok(first.revisions.orders < 0);
  const older = data.search.read({ list: "orders", limit: 40, after: listCursor(first.orders.recentIntents.at(-1)!) });
  assert.equal(older.rows.length, 40);
  data.db.prepare("UPDATE intents SET detail=NULL WHERE id=?").run(older.rows.find(o => o.state === "unknown")!.id);
  await data.search.ready();
  const revision = service.getState().revisions.orders;
  assert.equal(revision, 0);
  assert.equal(await listChanges("orders", first.revisions.orders, revision), null);

  const reopened = openJournal(data.file("orders"), undefined, { recoverSaved: false });
  try { assert.equal(reopened.index.revision("orders"), 0); } finally { reopened.close(); }
});

// User request — search finds rows across the whole history, whether backfilled or written since.
test("Backfilled and trigger-built indexes match a scan after order changes, attributions, releases and venue closes", async t => {
  for (const seed of [0x541, 0x542, 0x543]) {
    const old = generated(t, seed, 320);
    const live = generated(t, seed, 0);
    assert.equal(old.search.read({ query: "aapl" }).reading, true);
    await live.search.ready();
    live.add(320);
    assert.equal(live.search.read({ changes: "orders", since: 0 }), null);
    await old.search.ready();
    const check = () => {
      for (const query of ["aapl", "barc.l", "buy", "timeout", "released", "momentum", "not sent", "near average", "venue stop", "quick", "sync"]) {
        for (const kind of kinds) {
          const all = old.rows[kind].filter(row => matches(query, text[kind](row as never)));
          for (const { search } of [old, live]) assert.deepEqual(search.read({ query, kind, limit: 100 })[kind],
            { rows: all.slice(0, 100), more: all.length > 100 }, `${seed} ${kind} ${query}`);
        }
      }
    };
    check();
    old.update(true);
    live.update(true);
    // Changed rows are found both before and after the indexer takes them up.
    check();
    await Promise.all([old.search.ready(), live.search.ready()]);
    check();
    const journal = openJournal(old.file("orders"), undefined, { recoverSaved: false });
    const reopened = createSearch(storedHistory({ ...old.stores, journal }, () => old.rows.positions, () => new Map()));
    try {
      assert.equal(reopened.read({ query: "aapl" }).reading, false);
      assert.deepEqual(reopened.read({ query: "momentum" }).fills.rows, old.rows.fills.filter(f => f.strategyId === "momentum"));
    } finally { await reopened.close(); journal.close(); }
  }
});

// Review — search-hit-and-row-snapshot-diverge. Matching and display must come from one revision.
test("An order stops matching timeout as soon as its detail is cleared", async t => {
  const { search, db } = generated(t, 0x522, 4);
  await search.ready();
  assert.deepEqual(search.read({ query: "timeout" }).orders.rows.map(o => o.id), ["intent-4"]);
  db.exec("UPDATE intents SET detail=NULL WHERE id='intent-4'");
  assert.deepEqual(search.read({ query: "timeout" }).orders.rows, []);
});

// User request — search reads stored data: a search index that cannot be built must not stop trading writes.
test("An index installation error leaves journal writes and list reads available", async t => {
  const { search, db, stores } = generated(t, 0x524, 0);
  db.exec("CREATE TABLE history_dirty(broken)");
  await assert.rejects(search.ready(), /history_dirty.*already exists/);
  await stores.journal.submitOpen({ open: async () => ({ orderId: 13900001 }) },
    { symbol: "AAPL", instrument: "etoro:1001", units: 2, limitRate: 200, stopLossRate: 196, takeProfitRate: 208 });
  assert.equal(search.read({ list: "orders", limit: 1 }).rows[0].orderId, 13900001);
  assert.throws(() => search.read({ query: "aapl" }), /history_dirty/);
});

// Review — index-failure-blocks-trading-writes. A broken index may end search, never a trading write.
const bookkeeping = {
  "indexed words": { orders: ["intents_fts", "fills_fts", "venue_closes_fts"], risk: ["risk_events_fts"], loop: ["loop_events_fts"], planner: ["session_plans_fts"] },
  "notes of changed rows": { orders: ["history_dirty"], risk: ["history_dirty"], loop: ["history_dirty"], planner: ["history_dirty"] },
  "change logs": { orders: ["orders_changes", "fills_changes"], risk: ["risk_changes"], loop: ["events_changes"], planner: [] },
};
for (const [lost, stored] of Object.entries(bookkeeping)) {
  async function installed(t: TestContext) {
    const data = generated(t, 0x523, 0);
    await data.search.ready();
    data.db.prepare("INSERT INTO intents (id,kind,subject,payload,state,lookups,created_at,updated_at) VALUES ('left','open','instrument:etoro:1002','{}','saved',0,?,?)")
      .run("2026-12-07T13:00:00Z", "2026-12-07T13:00:00Z");
    const spoil = () => {
      for (const [name, tables] of Object.entries(stored)) {
        const broken = new DatabaseSync(lost === "indexed words" ? indexOf(data.file(name)) : data.file(name));
        for (const table of tables) broken.exec(`DROP TABLE ${table}`);
        broken.close();
      }
    };
    return { ...data, spoil };
  }

  test(`With its ${lost} lost after a send, the order, audit, approval and plan writes, HALT and the dashboard state still work`, async t => {
    const data = await installed(t);
    const { search, stores, spoil } = data;
    const { plan } = generated(t, 0x531, 1).rows.plans[0];
    const { service } = recordedService(data);
    let sends = 0;
    const submitted = await stores.journal.submitOpen({ open: async () => { sends++; spoil(); return { orderId: 13900001 }; } },
      { symbol: "AAPL", instrument: "etoro:1001", units: 2, limitRate: 200, stopLossRate: 196, takeProfitRate: 208 });
    assert.equal(submitted.state, "accepted");
    assert.equal(sends, 1);
    stores.journal.recordAttribution(submitted.id, { strategyId: "breakout" });
    const approval = stores.riskStore.logEvent(new Date("2026-12-07T14:00:00Z"), { symbol: "AAPL", kind: "approve", gate: 9,
      gateName: "churn brakes", limit: "buy", beforeCents: 40000, afterCents: 40000, detail: null });
    stores.riskStore.releaseApproval(approval);
    stores.plannerStore.savePlan(plan);
    service.setKillSwitch(true, "desktop");
    const state = service.getState();
    assert.equal(state.killSwitch.on, true);
    assert.equal(state.loopEvents[0].summary, "Kill switch turned ON");
    assert.equal(state.orders.recentIntents.find(o => o.id === submitted.id)!.orderId, 13900001);
    await assert.rejects(search.ready(), /History indexing failed/);
    assert.throws(() => search.read({ query: "aapl" }), /History indexing failed/);
  });

  // Review — search-read-enters-write-recovery: searching reads stored data only.
  test(`With its ${lost} lost, searching and reading state attempt no write`, async t => {
    const data = await installed(t);
    const { service } = recordedService(data);
    data.spoil();
    const exec = t.mock.method(DatabaseSync.prototype, "exec");
    try { data.search.read({ query: "aapl" }); } catch { /* Search may end; it may not write. */ }
    service.getState();
    assert.deepEqual(exec.mock.calls.map(call => call.arguments[0]).filter(sql => !/^(BEGIN|ROLLBACK)$/.test(sql)), []);
  });

  test(`With its ${lost} lost, the journal still reopens and settles a saved intent`, async t => {
    const { file, spoil } = await installed(t);
    spoil();
    const reopened = openJournal(file("orders"));
    try { assert.equal(reopened.get("left")!.state, "unknown"); } finally { reopened.close(); }
  });
}

// Review — search-stays-settled-after-index-disabled.
test("A search after a write has removed the triggers does not present its answer as complete", async t => {
  const data = generated(t, 0x535, 0);
  const { search, stores, file } = data;
  await search.ready();
  assert.equal(search.read({ query: "aapl" }).reading, false);
  const broken = new DatabaseSync(file("orders"));
  broken.exec("DROP TABLE orders_changes");
  broken.close();
  await stores.journal.submitOpen({ open: async () => ({ orderId: 13900001 }) },
    { symbol: "AAPL", instrument: "etoro:1001", units: 2, limitRate: 200, stopLossRate: 196, takeProfitRate: 208 });
  assert.equal(search.read({ query: "aapl" }).reading, true);
});

// Review — index-failure-blocks-trading-writes. Only a write the search triggers refuse removes them.
test("A write refused for its own reason keeps the search triggers", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  cacheStatements(db);
  db.exec(`CREATE TABLE intents(id TEXT PRIMARY KEY); CREATE TABLE history_dirty(name, id);
    CREATE TRIGGER intents_history_INSERT AFTER INSERT ON intents BEGIN INSERT INTO history_dirty VALUES('intents',new.rowid); END`);
  const insert = db.prepare("INSERT INTO intents VALUES (?)");
  insert.run("one");
  assert.throws(() => insert.run("one"), /UNIQUE constraint failed/);
  insert.run("two");
  assert.equal(db.prepare("SELECT count(*) AS n FROM history_dirty").get()!.n, 2);
});

// Captain's review decision — "Separate indexing from trading; verify HALT before release".
test("HALT sent while an index batch is held is saved, stays on after a restart and blocks the next buy", async t => {
  const data = generated(t, 0x532, 40);
  const { stores, file, root, closeBeforeRemoval } = data;
  const { service } = recordedService(data);
  const indexers: ReturnType<typeof historyIndexer>[] = [];
  closeBeforeRemoval(() => { for (const indexer of indexers.splice(0)) indexer.close(); });
  for (const [name, store] of [["risk", stores.riskStore], ["loop", stores.loopStore]] as const) {
    store.index.install();
    indexers.push(historyIndexer(file(name), store.index.tables));
  }
  const run = StatementSync.prototype.run;
  let pressed = true, batches = 0;
  const failures: unknown[] = [];
  const held = t.mock.method(StatementSync.prototype, "run", function (this: StatementSync, ...args: Parameters<StatementSync["run"]>) {
    // The indexer is inside its batch here, both of its transactions open.
    if (!pressed && /_fts\(rowid/.test(this.sourceSQL)) {
      pressed = true;
      batches++;
      try { service.setKillSwitch(true, "desktop"); } catch (error) { failures.push(error); }
    }
    return run.apply(this, args);
  });
  try {
    // Once during a batch of each store HALT writes to.
    while (indexers.length) {
      pressed = false;
      while (indexers[0].step()) {}
      indexers.shift()!.close();
    }
  } finally { held.mock.restore(); }
  assert.equal(batches, 2);
  assert.deepEqual(failures, []);
  const riskStore = openRiskStore(file("risk"));
  closeBeforeRemoval(() => riskStore.close());
  const engine = createRiskEngine({ config: loadRiskConfig(), store: riskStore, haltFile: join(root, "HALT"), now: () => NOW });
  assert.equal(engine.killSwitch().on, true);
  let sends = 0;
  const bought = await engine.placeBuy(stores.journal, { open: async () => ({ orderId: ++sends }) }, AAPL_BUY, inputs());
  assert.match(JSON.stringify(bought.verdict), /Kill switch on/);
  assert.equal(sends, 0);
});

// Review — index-install-can-block-halt-dispatch. Adding search to a busy store must not hold HALT's thread.
test("A store another writer holds does not delay HALT and gets its search added later", async t => {
  const data = generated(t, 0x536, 4);
  const { service } = recordedService(data);
  const writer = new DatabaseSync(data.file("orders"));
  writer.exec("BEGIN IMMEDIATE");
  const began = performance.now();
  try {
    data.search.start();
    service.setKillSwitch(true, "desktop");
  } finally { writer.close(); }
  // Waiting out the writer would take the store's whole five-second busy timeout.
  assert.ok(performance.now() - began < 2_500);
  assert.equal(service.getState().killSwitch.on, true);
  assert.equal(data.stores.journal.index.installed, false);
  await data.search.ready();
  assert.deepEqual(data.search.read({ query: "timeout" }).orders.rows.map(o => o.id), ["intent-4"]);
});

// Review — unsearchable-stores-control-search and hidden-history-still-installs-unused-triggers.
for (const [source, untouched, logs] of [["legacy", [], ["charts_changes", "news_changes"]], ["tiingo", ["jev", "planner"], []]] as const) {
  test(`With the ${source} feed, only the stores its screens read get search tables, and only searched groups get an index`, async t => {
    const data = generated(t, 0x537, 40);
    const search = createSearch(storedHistory({ ...data.stores, feedPolicy: { source, generation: null } }, () => data.rows.positions, () => new Map()));
    const added = (name: string) => {
      const db = new DatabaseSync(data.file(name), { readOnly: true });
      try {
        return db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' OR name GLOB 'history*' OR name GLOB '*_changes' ORDER BY name").all().map(row => row.name);
      } finally { db.close(); }
    };
    try {
      await search.ready();
      const answer = search.read({ query: "timeout" });
      assert.equal(answer.reading, false);
      assert.ok(answer.orders.rows.length > 0);
      for (const name of untouched) assert.deepEqual(added(name), []);
      assert.deepEqual(added("jev").filter(name => String(name).endsWith("_changes")), logs);
      assert.deepEqual(["jev", ...untouched].map(name => existsSync(indexOf(data.file(name)))), ["jev", ...untouched].map(() => false));
    } finally { await search.close(); }
  });
}

test("A fault in the news and chart history leaves stock and order search running", async t => {
  const data = generated(t, 0x53a, 40);
  const db = new DatabaseSync(data.file("jev"));
  db.exec("CREATE TABLE history_off(at)");
  db.close();
  await data.search.ready();
  assert.ok(data.search.read({ query: "timeout" }).orders.rows.length > 0);
});

// Review — search-continuation-drops-not-ready.
test("More does not settle a shortened list when the index goes between its reads", async t => {
  const data = generated(t, 0x538, 120);
  await data.search.ready();
  let reads = 0;
  const answer = await readResults("timeout", { orders: 8 }, async input => {
    const result = data.search.read(input);
    // An index no longer built for its store, which leaves the store's rows and revision as they were.
    if (++reads === 1) {
      const index = new DatabaseSync(indexOf(data.file("orders")));
      index.exec("DELETE FROM indexed_state");
      index.close();
    }
    return result;
  });
  assert.equal(answer.reading, true);
});

// Review — search-sidecars-block-feed-purge. The purge in docs/operator-reference.md keeps the engine's own state.
test("A licensed-feed purge after search has indexed keeps the stores and still refuses an unknown file", async t => {
  const data = generated(t, 0x539, 4);
  await data.search.ready();
  await data.search.close();
  const registry = openFeedCopyRegistry(data.root);
  const copy = registry.register("output/run.txt");
  writeFileSync(copy, "a licensed copy");
  const unknown = indexOf(data.file("orders")) + ".bak";
  writeFileSync(unknown, "a backup nobody registered");
  assert.throws(() => registry.purge(), /unknown file/);
  assert.equal(existsSync(copy), true);
  rmSync(unknown);
  registry.purge();
  assert.equal(existsSync(copy), false);
  assert.deepEqual(["orders", "risk", "loop", "planner"].map(name => [existsSync(data.file(name)), existsSync(indexOf(data.file(name)))]),
    Array(4).fill([true, true]));
});

// Captain's review decision — "Retry affected reads before showing complete results".
test("More starts over when a row gains its stock name between its reads, so no match is skipped", async t => {
  const { search, rows, instruments, intent, change } = generated(t, 0x533, 0);
  rows.positions = [];
  instruments.set("etoro:1001", "AAPL");
  for (let i = 1; i <= 9; i++) {
    const instrument = i === 9 ? "etoro:1004" : "etoro:1001";
    const at = `2026-12-04T15:0${i}:00.000Z`;
    intent.run(`open-${i}`, "open", `instrument:${instrument}:${i}`, JSON.stringify({ instrument }), "filled", 13900000 + i, i, null, at, at);
    change.run(`open-${i}`, at, "filled", null);
  }
  await search.ready();
  let reads = 0;
  const answer = await readResults("aapl", { orders: 8 }, async input => {
    const result = search.read(input);
    if (++reads === 1) instruments.set("etoro:1004", "AAPL");
    return result;
  });
  assert.deepEqual(answer.orders.rows.map(o => o.id), [9, 8, 7, 6, 5, 4, 3, 2].map(i => `open-${i}`));
});

// Review — fts-prefilter-drops-normalized-words. The index and the typed words lose the same accents.
test("A word is found with or without its accents, in Greek as in Latin letters", async t => {
  const { search, db } = generated(t, 0x52a, 4);
  db.exec("UPDATE intents SET detail='Ήρεμη αγορά, café' WHERE id='intent-4'");
  await search.ready();
  for (const query of ["ήρεμη", "ηρε", "cafe", "CAFÉ"]) {
    assert.deepEqual(search.read({ query }).orders.rows.map(o => o.id), ["intent-4"], query);
  }
});

// Captain's review decision — "Retry affected reads before showing complete results".
test("More starts over when a list changes between its reads, so no match is skipped", async t => {
  const { search, db } = generated(t, 0x52b, 120);
  await search.ready();
  const shown = () => search.read({ query: "aapl", kind: "orders", limit: 10 }).orders.rows.map(o => o.id);
  const older = search.read({ query: "aapl", kind: "orders", limit: 40 }).orders.rows.at(-1)!.id;
  let reads = 0;
  const answer = await readResults("aapl", { orders: 10 }, async input => {
    const result = search.read(input);
    // The order moves above the first page after that page was read.
    if (++reads === 1) {
      db.prepare("UPDATE intents SET updated_at='2027-01-01T00:00:00.000Z' WHERE id=?").run(older);
      db.prepare("INSERT INTO intent_events (intent_id,at,state,detail) VALUES (?,'2027-01-01T00:00:00.000Z','done',NULL)").run(older);
    }
    return result;
  });
  assert.equal(answer.orders.rows[0].id, older);
  assert.deepEqual(answer.orders.rows.map(o => o.id), shown());
});

// Review — older-refresh-replays-future-revision.
test("Show older repeats no row when a fill lands between the poll and the refresh", async t => {
  const data = generated(t, 0x52c, 200);
  await data.search.ready();
  const { service } = recordedService(data);
  const target = globalThis as { window?: unknown };
  target.window = { traderRequest: async (_name: string, input: unknown) => data.search.read(input) };
  t.after(() => { delete target.window; });
  type Fills = Loaded<"fills">;
  const load = async (page: Fills | undefined, polled: number, count: number): Promise<Fills> => ({
    ...await readList("fills", count, undefined, service.getState().orders.fills, page, polled, "", () => false),
    engine: null, polled, names: "", limit: count,
  });
  const count = Math.min(80, data.search.read({ list: "fills", limit: 400 }).rows.length - 10);
  assert.ok(count > 40, "needs more than one chunk");
  const page = await load(undefined, service.getState().revisions.fills, count);
  const late = (n: number) => data.own.run(`late-${n}`, "close", 1, 3384520391, "etoro:1001", `2027-01-0${n}T15:00:00.000Z`, "2027-01-05T00:00:00.000Z");
  for (const n of [1, 2]) data.intent.run(`late-${n}`, "close", "position:3384520391", JSON.stringify({ symbol: "AAPL", instrument: "etoro:1001" }),
    "closed", 1, 3384520391, null, "2027-01-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z");
  late(1);
  const polled = service.getState().revisions.fills;
  late(2);
  const refreshed = await load(page, polled, count);
  const again = await load(refreshed, service.getState().revisions.fills, count);
  const stored = data.search.read({ list: "fills", limit: count }).rows.map(fillId);
  assert.deepEqual(refreshed.rows.map(fillId), stored);
  assert.deepEqual(again.rows.map(fillId), stored);
});

// Review — older-refresh-replays-future-revision, before there is a change log to name a position.
test("Show older misses no fill that lands between the poll and the next page before indexing starts", async t => {
  const data = generated(t, 0x534, 200);
  const { service } = recordedService(data);
  const target = globalThis as { window?: unknown };
  target.window = { traderRequest: async (_name: string, input: unknown) => data.search.read(input) };
  t.after(() => { delete target.window; });
  type Fills = Loaded<"fills">;
  const load = async (page: Fills | undefined, state: ReturnType<typeof service.getState>, count: number): Promise<Fills> => ({
    ...await readList("fills", count, undefined, state.orders.fills, page, state.revisions.fills, "", () => false),
    engine: null, polled: state.revisions.fills, names: "", limit: count,
  });
  const late = (n: number) => {
    data.intent.run(`late-${n}`, "close", "position:3384520391", JSON.stringify({ symbol: "AAPL", instrument: "etoro:1001" }),
      "closed", 1, 3384520391, null, "2027-01-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z");
    data.own.run(`late-${n}`, "close", 1, 3384520391, "etoro:1001", `2027-01-0${n}T15:00:00.000Z`, "2027-01-05T00:00:00.000Z");
  };
  const stored = () => data.search.read({ list: "fills", limit: 80 }).rows.map(fillId);
  const state = service.getState();
  late(1);
  const page = await load(undefined, state, 80);
  assert.deepEqual(page.rows.map(fillId), stored());
  late(2);
  const next = service.getState();
  // The panel re-reads when the polled position differs from the one its rows were loaded for.
  assert.notEqual(next.revisions.fills, page.polled);
  assert.deepEqual((await load(page, next, 80)).rows.map(fillId), stored());
});

// User request — "long lists get Show older through the same request"
test("R2 Showing older rows of a list, or opening it at a row, gives exactly the full list's rows in the same order, none repeated or skipped.", t => {
  const rand = random(0x9876);
  for (const count of [0, 40, 41, 87, 231]) {
    const { search, rows } = generated(t, Math.floor(rand() * 10000), count);
    for (const list of ["orders", "fills", "risk", "events", "news", "charts"] as const) {
      const all = rows[list];
      const key = (row: typeof all[number]) => "intentId" in row ? fillId(row) : "seq" in row ? row.seq : row.id;
      let i = 0;
      do {
        const limit = 1 + Math.floor(rand() * 40);
        const answer = search.read({ list, after: i ? listCursor(all[i - 1]) : undefined, limit });
        assert.deepEqual(answer.rows, all.slice(i, i + limit), `${list} at ${i}`);
        assert.equal(answer.more, i + limit < all.length);
        i += limit;
      } while (i < all.length);
      for (let j = 0; j < all.length; j += 7) {
        const limit = 40;
        assert.deepEqual(shownPage(search.read({ list, from: key(all[j]), limit })), { rows: all.slice(j, j + limit), more: j + limit < all.length });
      }
    }
    for (const entry of rows.plans) assert.deepEqual(shownPage(search.read({ list: "plans", from: entry.seq, limit: 1 })), { rows: [entry], more: false });
  }
});

// Review — moving-order-page-cursor. A changed boundary row must not shift the next chunk.
test("Showing older orders and fills continues at the original sort tuple after an update", t => {
  const { search, rows, stores } = generated(t, 0x616, 660);
  const boundary = rows.orders.findIndex((row, i) => i >= 399 && row.state === "unknown");
  const first = search.read({ list: "orders", from: rows.orders[boundary - 399].id, limit: 400 });
  const tail = first.rows.at(-1)!;
  assert.equal(tail.id, rows.orders[boundary].id);
  stores.journal.operatorResolve(tail.id, "operator", "checked at the venue");
  const older = search.read({ list: "orders", after: listCursor(tail), limit: 40 });
  assert.deepEqual(older.rows, rows.orders.slice(boundary + 1, boundary + 41));
  assert.equal(search.read({ list: "orders", from: tail.id, limit: 1 }).rows[0].state, "operator-resolved");
  const fill = rows.fills.findIndex((row, i) => i >= 40 && row.intentId && row.kind === "open");
  const fills = search.read({ list: "fills", limit: fill + 1 });
  stores.journal.recordAttribution(rows.fills[fill].intentId!, { entryCondition: "pullback_to_20_avg" });
  assert.deepEqual(search.read({ list: "fills", after: listCursor(fills.rows.at(-1)!), limit: 40 }).rows,
    rows.fills.slice(fill + 1, fill + 41));
});

function recordedService(data: ReturnType<typeof generated>, licensed = false) {
  const { stores, root } = data;
  const recorded = recordedParts({ now: "2026-12-07T15:00:00Z" }, () => stores.plannerStore, "demo");
  const calls: string[] = [];
  function observe<T extends object>(source: T): T {
    return new Proxy(source, {
      get(target, name) {
        const value = Reflect.get(target, name);
        if (typeof value !== "function") return value;
        // The adapter's key and native methods are pure conversions that send nothing outside.
        if (target === recorded.broker && (name === "key" || name === "native")) return value.bind(target);
        return (...args: unknown[]) => { calls.push(String(name)); return value.apply(target, args); };
      },
    });
  }
  const service = createTradingService({
    ...stores, clock: recorded.clock, broker: observe(recorded.broker), finnhub: observe(recorded.finnhub),
    edgar: observe(recorded.edgar), jevScreener: observe(recorded.jevScreener),
    runPlanner: async () => { calls.push("planner"); throw new Error("Unexpected planner call"); },
    riskConfig: loadRiskConfig(), plannerConfig: loadPlannerConfig(), haltFile: join(root, "HALT"),
    feedPolicy: { source: licensed ? "tiingo" : "legacy", generation: null },
  });
  return { service, calls };
}

// Review — expanded-list-stale-old-rows. Expanded lists must notice changes below an unchanged first page.
test("Older fills, attributions, venue closes, approval releases and stock names refresh their lists independently", async t => {
  const data = generated(t, 0x531, 0);
  const { stores, intent, change, own } = data;
  for (let i = 0; i < 60; i++) {
    const at = new Date(Date.UTC(2026, 10, 2, 15, i));
    const id = `buy-${i}`;
    const instrument = i === 0 ? "etoro:1004" : "etoro:1001";
    const symbol = i === 0 ? undefined : "AAPL";
    intent.run(id, "open", "instrument:" + instrument, JSON.stringify({ symbol, instrument, units: 2, limitRate: 200 }),
      "filled-closed", 13900000 + i, 3384520300 + i, null, at.toISOString(), at.toISOString());
    change.run(id, at.toISOString(), "filled-closed", null);
    if (i !== 0) own.run(id, "open", 13900000 + i, 3384520300 + i, instrument, at.toISOString(), at.toISOString());
    stores.riskStore.logEvent(at, { symbol: symbol ?? "NVDA", kind: "approve", gate: 9, gateName: "churn brakes",
      limit: "buy", beforeCents: 40000, afterCents: 40000, detail: null });
  }
  await data.search.ready();
  const { service } = recordedService(data);
  const first = service.getState();
  const revisions = () => {
    const state = service.getState();
    assert.deepEqual(state.orders, first.orders);
    return state.revisions;
  };
  own.run("buy-0", "open", 13900000, 3384520300, "etoro:1004", "2026-11-02T15:00:00.000Z", "2026-12-07T14:00:00.000Z");
  const filled = revisions();
  assert.notEqual(filled.fills, first.revisions.fills);
  assert.equal(filled.orders, first.revisions.orders);
  assert.deepEqual(data.search.read({ changes: "fills", since: first.revisions.fills }), [{ before: null, after: ["2026-11-02T15:00:00.000Z", "buy-0"] }]);
  stores.journal.recordAttribution("buy-0", { strategyId: "breakout", entryCondition: "breakout_above_prior_high" });
  const attributed = revisions();
  assert.notEqual(attributed.fills, filled.fills);
  assert.equal(attributed.orders, filled.orders);
  stores.journal.recordAttribution("buy-0", { strategyId: "breakout" });
  assert.deepEqual(revisions(), attributed);

  const { broker } = recordedParts({ now: "2026-12-07T15:00:00Z", tradeHistory: [{
    positionId: 3384520300, instrumentId: 1004, units: 2, isBuy: true, leverage: 1, closeRate: 196,
    stopLossRate: 196, netProfit: -8, fees: 0, closeTimestamp: "2026-11-02T15:00:30.000Z",
  }] }, () => stores.plannerStore, "demo");
  await stores.journal.reconcile(broker);
  const closed = revisions();
  assert.notEqual(closed.fills, attributed.fills);
  assert.equal(closed.orders, attributed.orders);
  assert.equal(closed.risk, first.revisions.risk);
  stores.riskStore.releaseApproval(1);
  const released = revisions();
  assert.notEqual(released.risk, closed.risk);
  assert.equal(released.fills, closed.fills);
  assert.equal(released.orders, closed.orders);
  stores.riskStore.releaseApproval(1);
  stores.riskStore.recordSpend(new Date("2026-12-07T14:00:00Z"), 350, "jev");
  stores.loopStore.logEvent("2026-12-07T14:00:00Z", "order", "AAPL", "Order filled");
  assert.deepEqual(revisions(), { ...released, events: released.events + 1 });
  stores.marketStore.putInstrument("NVDA", 1004, "NVIDIA", "2026-12-07T14:01:00Z");
  assert.equal(revisions().fills, released.fills);
  assert.ok(service.getState().namedInstruments.includes("etoro:1004"));
  assert.equal(service.history.fills(1, service.history.fill("buy-0")!)[0].symbol, "NVDA");
});

// User request — "search reads stored data only and sends nothing outside"
test("R3 Searching and paging change no stored row and make no broker, news or AI call.", async t => {
  for (const count of [0, 45, 410]) {
    const data = generated(t, 0x3344 + count, count);
    const { service, calls } = recordedService(data);
    const search = createSearch(service.history);
    // A failed assertion must not leave the indexing thread holding the process open.
    data.closeBeforeRemoval(() => search.close());
    const snapshot = () => ["orders", "loop", "risk", "planner", "jev", "market"].map(name => {
      const db = new DatabaseSync(data.file(name), { readOnly: true });
      try {
        return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()
          .map(row => [row.name, db.prepare(`SELECT * FROM "${row.name}"`).all()]);
      } finally { db.close(); }
    });
    await search.ready();
    const before = snapshot();
    await search.read({ query: "" });
    for (const query of ["aapl", "buy", "13900008", "screen", "earnings"]) await search.read({ query });
    for (const list of ["orders", "fills", "events", "risk", "news", "charts"] as const) search.read({ list, limit: 80 });
    search.read({ list: "plans", limit: 1, from: 1 });
    await search.close();
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(calls, []);
  }
});

// User request — "search reads stored data only and sends nothing outside"
test("Licensed history hides saved plans, news and chart checks and honours the legacy generation when reading stored rows only", async t => {
  const data = generated(t, 0x5544, 60);
  const { service, calls } = recordedService(data, true);
  const search = createSearch(service.history);
  data.closeBeforeRemoval(() => search.close());
  await search.ready();
  assert.deepEqual((await search.read({ query: "earnings" })).plans, { rows: [], more: false });
  assert.equal((await search.read({ query: "buy" })).orders.rows.length, 5);
  for (const list of ["news", "charts", "plans"] as const) {
    assert.deepEqual(shownPage(search.read({ list, limit: 1, from: 2 })), { rows: [], more: false });
  }
  for (const input of [null, [], {}, { list: "news", limit: -1 }, { list: "charts", limit: 401 }, { list: "risk", from: 3.5, limit: 1 },
    { query: "aapl", list: "orders" }, { query: "buy", kind: "news" }, { query: "buy", limit: 1.5 }, { query: "aapl", after: 2 },
    { query: "aapl", kind: "fills", after: 2 }, { list: "orders", after: { id: "open-1" }, limit: 40 },
    { list: "events", from: 2, after: 1, limit: 40 }, { list: "orders", from: {}, limit: 5 }]) {
    assert.throws(() => search.read(input), /Invalid history request/);
  }
  await search.close();
  const plannerStore = openPlannerStore(data.file("planner"), undefined, "next-generation");
  const jevStore = openJevStore(data.file("jev"), "next-generation");
  const next = createSearch(storedHistory({ ...data.stores, plannerStore, jevStore }, () => [], () => new Map()));
  try {
    await next.ready();
    assert.equal((await next.read({ query: "earnings" })).plans.rows.length, 0);
    for (const list of ["news", "charts", "plans"] as const) {
      assert.deepEqual(shownPage(next.read({ list, limit: 1, from: 2 })), { rows: [], more: false });
    }
    assert.deepEqual(calls, []);
  } finally {
    await next.close();
    plannerStore.close();
    jevStore.close();
  }
});
