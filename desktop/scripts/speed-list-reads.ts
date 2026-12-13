import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openJevStore } from "../../src/jev/store.ts";
import { storedHistory } from "../../src/loop/service.ts";
import { openLoopStore } from "../../src/loop/store.ts";
import { openJournal } from "../../src/orders/journal.ts";
import { openPlannerStore } from "../../src/planner/store.ts";
import { openRiskStore } from "../../src/risk/store.ts";
import { emptyUsage, PLAN_VERSION, type SessionPlan } from "../../src/planner/schema.ts";
import { createSearch } from "../src/search.ts";

const symbols = ["AAPL", "MSFT", "NVDA", "AMZN", "GOOGL", "META", "TSLA", "BARC.L", "HSBA.L", "BP.L"];
const iso = (ms: number) => new Date(ms).toISOString();
const date = (ms: number) => iso(ms).slice(0, 10);

function seedOrders(db: DatabaseSync, days: number[]) {
  const intent = db.prepare(`INSERT INTO intents (id, kind, subject, payload, state, order_id, position_id, lookups, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`);
  const event = db.prepare("INSERT INTO intent_events (intent_id, at, state) VALUES (?, ?, ?)");
  const fill = db.prepare(`INSERT INTO fills (intent_id, kind, order_id, position_id, instrument, price, units, conversion_rate,
    fees_usd, executed_at, slippage_bps, realized_pnl_cents, recorded_at) VALUES (?, ?, ?, ?, ?, ?, 0.05, 1, 0, ?, 2.5, ?, ?)`);
  const venue = db.prepare(`INSERT INTO venue_closes (position_id, open_intent_id, instrument, units, close_rate, closed_at, exit,
    stop_loss_rate, take_profit_rate, net_profit_usd, fees_usd, realized_pnl_cents, recorded_at)
    VALUES (?, ?, ?, 0.05, 201, ?, 'take-profit', 196, 201, 0.05, 0, 5, ?)`);
  const attribution = db.prepare(`INSERT INTO attributions (intent_id, strategy_id, plan_seq, entry_condition, conviction,
    git_head, risk_config_sha256, planner_config_sha256, recorded_at)
    VALUES (?, 'breakout', 1, 'breakout_above_prior_high', 0.8, 'abc', 'r', 'p', ?)`);

  for (const [day, start] of days.entries()) {
    for (let k = 0; k < 8; k++) {
      const n = day * 8 + k;
      const symbol = symbols[(day + k) % symbols.length];
      const instrument = `etoro:${1001 + symbols.indexOf(symbol)}`;
      const position = 3_000_000_000 + n;
      const openAt = start + k * 1_800_000;
      const closeAt = openAt + 3_600_000;
      const byVenue = k === 7;
      for (const kind of ["open", "close"]) {
        const open = kind === "open";
        if (byVenue && !open) {
          venue.run(position, `open-${n}`, instrument, iso(closeAt + 4000), iso(closeAt + 5000));
          event.run(`open-${n}`, iso(closeAt + 5000), "filled-closed");
          continue;
        }
        const payload = JSON.stringify(open ? { symbol, instrument, amountCents: 1000 } : { positionId: position, instrument });
        const id = `${kind}-${n}`;
        const order = (open ? 10_000_000 : 20_000_000) + n + 1;
        const at = open ? openAt : closeAt;
        intent.run(id, kind, open ? instrument : `position:${position}`, payload, byVenue ? "filled-closed" : "filled",
          order, position, iso(at), iso((byVenue ? closeAt : at) + 5000));
        for (const state of ["pending", "sent", "filled"]) event.run(id, iso(at), state);
        fill.run(id, kind, order, position, instrument, open ? 200 : 201, iso(at + 4000), open ? null : 5, iso(at + 5000));
        if (open) attribution.run(id, iso(at));
      }
    }
  }

  const unresolved = ["unknown", "accepted", "pending", "unknown", "pending"];
  for (const [i, state] of unresolved.entries()) {
    const at = iso(days[Math.floor(i * (days.length - 1) / (unresolved.length - 1))]);
    const id = `unresolved-${i}`;
    const instrument = `etoro:${2000 + i}`;
    const payload = JSON.stringify({ symbol: symbols[i], instrument, amountCents: 1000 });
    intent.run(id, "open", `instrument:${instrument}`, payload, state, state === "unknown" ? null : 30_000_000 + i, null, at, at);
    event.run(id, at, state);
  }
}

function seedRisk(db: DatabaseSync, days: number[]) {
  const event = db.prepare(`INSERT INTO risk_events (at, day, kind, gate, gate_name, limit_name, symbol, before_cents, after_cents)
    VALUES (?, ?, 'approve', 1, 'size', 'buy', ?, 1000, 1000)`);
  const spend = db.prepare("INSERT INTO ai_spend (at, day, micros, purpose, state) VALUES (?, ?, 5, 'jev', 'charged')");
  for (const start of days) {
    const day = date(start);
    for (let k = 0; k < 120; k++) event.run(iso(start + k * 60_000), day, symbols[k % symbols.length]);
    for (let k = 0; k < 40; k++) spend.run(iso(start + k * 60_000), day);
  }
}

function seedLoop(db: DatabaseSync, days: number[]) {
  const event = db.prepare("INSERT INTO loop_events (at, kind, symbol, summary) VALUES (?, 'tick', ?, 'Tick finished')");
  for (const start of days) {
    for (let k = 0; k < 400; k++) event.run(iso(start + k * 60_000), symbols[k % symbols.length]);
  }
}

function seedScreens(db: DatabaseSync, days: number[]) {
  const news = db.prepare(`INSERT INTO news_screens (screened_at, london_date, symbol, ticker_forward, ticker_reversed,
    material, direction, contradicts, promo, escalate, blocked_buy, proposed_exit, requested_replan, input_tokens, cost_micros, headline)
    VALUES (?, ?, ?, ?, ?, 0.2, 'neutral', 0, 0, 0, 0, 0, 0, 50, 2, 'A recorded headline about the company')`);
  const chart = db.prepare(`INSERT INTO chart_screens (screened_at, london_date, symbol, entry_match, invalidated, input_tokens, cost_micros)
    VALUES (?, ?, ?, 0.9, 0.05, 80, 3)`);
  for (const start of days) {
    const day = date(start);
    for (let k = 0; k < 80; k++) {
      const symbol = symbols[k % symbols.length];
      const at = iso(start + k * 60_000);
      news.run(at, day, symbol, symbol, symbol);
      chart.run(at, day, symbol);
    }
  }
}

function seedPlans(db: DatabaseSync, days: number[]) {
  const insert = db.prepare("INSERT INTO session_plans (day, market, trigger, mode, generated_at, data) VALUES (?, ?, ?, ?, ?, ?)");
  for (const start of days) {
    for (const market of ["uk", "us"] as const) {
      const plan: SessionPlan = {
        version: PLAN_VERSION, date: date(start), market, generatedAt: iso(start - (market === "us" ? 1 : 14) * 1_800_000),
        trigger: "scheduled", mode: "jev-only", marketView: "Steady market", noTradeReasons: [], stocks: {}, ratings: {}, usage: emptyUsage(),
      };
      for (const symbol of symbols.filter(s => s.endsWith(".L") === (market === "uk"))) {
        plan.stocks[symbol] = { symbol, rating: "Buy", conviction: 0.8, thesis: "Strength above the previous high",
          entryCondition: "breakout_above_prior_high", invalidation: "Below the prior low", positionSharePct: 4 };
        plan.ratings[symbol] = "Buy";
      }
      insert.run(plan.date, market, plan.trigger, plan.mode, plan.generatedAt, JSON.stringify(plan));
    }
  }
}

export function median(values: number[]) {
  return values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

export const searchQueries = ["aapl", "10000001", "tick", "aapl buy", "fin"];

export async function listReads(scratch: string, tradingDays: number) {
  const root = path.join(scratch, `history-${tradingDays}`, "data");
  fs.mkdirSync(root, { recursive: true });
  const first = Date.parse("2026-01-02T14:30:00Z");
  const days = Array.from({ length: tradingDays }, (_, i) => first + i * 86_400_000);
  const today = date(days[tradingDays - 1]);
  const stores: { close(): void }[] = [];

  function open<T extends { close(): void }>(name: string, opener: (file: string) => T, seed?: (db: DatabaseSync, days: number[]) => void) {
    const file = path.join(root, `${name}.sqlite`);
    if (seed) {
      // Let the store create its own schema, then reopen it on the populated history.
      opener(file).close();
      const db = new DatabaseSync(file);
      try {
        db.exec("BEGIN");
        seed(db, days);
        db.exec("COMMIT");
      } finally {
        db.close();
      }
    }
    if (tradingDays === 1250) {
      const copy = path.join(scratch, "unindexed", "data");
      fs.mkdirSync(copy, { recursive: true });
      fs.copyFileSync(file, path.join(copy, path.basename(file)));
    }
    const store = opener(file);
    stores.push(store);
    return store;
  }

  try {
    const journal = open("orders", openJournal, seedOrders);
    const risk = open("risk", openRiskStore, seedRisk);
    const loop = open("loop", openLoopStore, seedLoop);
    const jev = open("jev", openJevStore, seedScreens);
    const planner = open("planner", openPlannerStore, seedPlans);
    // Keep the original page sizes for comparison. getState reads one extra row for Show older.
    const reads = {
      "journal.unresolved": () => journal.unresolved(),
      "journal.recent(40)": () => journal.recent(40),
      "journal.fills(40)": () => journal.fills(40),
      "risk.events(50)": () => risk.events(50),
      "risk.spentOn(today)": () => risk.spentOn(today),
      "risk.lossState": () => risk.lossState(),
      "jev.recentNewsScreens(40)": () => jev.recentNewsScreens(40),
      "jev.recentChartScreens(40)": () => jev.recentChartScreens(40),
      "planner.escalationsOn": () => planner.escalationsOn(today),
      "planner.latestPlan(uk, us)": () => [planner.latestPlan(today, "uk"), planner.latestPlan(today, "us")],
      "loop.events(40)": () => loop.events(40),
    };
    const samples = 15;
    const readsMs: Record<string, number> = {};
    let total = 0;
    for (const [name, read] of Object.entries(reads)) {
      read();
      const ms = median(Array.from({ length: samples }, () => {
        const start = performance.now();
        read();
        return performance.now() - start;
      }));
      total += ms;
      readsMs[name] = Math.round(ms * 100) / 100;
    }
    const history = storedHistory({ journal, riskStore: risk, loopStore: loop, jevStore: jev, plannerStore: planner }, () => [], () => new Map());
    const start = performance.now();
    let last = start, longest = 0;
    function sample() {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    }
    function turn() {
      sample();
      timer = setImmediate(turn);
    }
    let timer = setImmediate(turn);
    const search = createSearch(history);
    stores.unshift(search);
    try {
      await search.ready();
      sample();
    } finally { clearImmediate(timer); }
    const backfillMs = Math.round(performance.now() - start);
    const longestStallMs = Math.round(longest * 100) / 100;
    const searchMs: Record<string, number> = {};
    for (const query of searchQueries) {
      const times: number[] = [];
      for (let i = 0; i < samples; i++) {
        const before = performance.now();
        const answer = await search.read({ query });
        times.push(performance.now() - before);
        if (answer.reading) throw new Error("History search is still building");
      }
      searchMs[query] = Math.round(median(times) * 100) / 100;
    }
    return { tradingDays, samples, onePassMs: Math.round(total * 100) / 100, readsMs,
      backfillMs, longestStallMs, searchMs, slowestSearchMs: Math.max(...Object.values(searchMs)) };
  } finally {
    // The indexer closes first: it holds read connections to the stores that follow it.
    for (const store of stores) await store.close();
  }
}
