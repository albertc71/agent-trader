import { claimStores } from "../../src/environment.ts";
import type { SessionPlan } from "../../src/planner/schema.ts";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { historyIndexer } from "../../src/history-index.ts";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { openJevStore } from "../../src/jev/store.ts";
import { openJournal } from "../../src/orders/journal.ts";
import { openLoopStore } from "../../src/loop/store.ts";
import { openPlannerStore } from "../../src/planner/store.ts";
import { openRiskStore } from "../../src/risk/store.ts";

export const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const repo = path.resolve(desktop, "..");

// Each five-minute close's distance below the recorded price, oldest first: a climb with pullbacks into
// that price, so the chart pictures read as a market. The newest close is the recorded price itself.
const CLIMB = [2.6, 2.35, 2.5, 2.1, 1.85, 2, 1.7, 1.45, 1.6, 1.2, 1.3, 0.95, 1.05, 0.7, 0.8, 0.45, 0.55, 0.25, 0.1, 0];

// Five-minute bars ending at the recorded moment, as eToro's candles answer them, newest first. Each
// opens at the close before it.
function bars(instrumentId: number, nowMs: number, count: number, close: number) {
  const cent = (value: number) => Math.round(value * 100) / 100;
  const closes = CLIMB.slice(-count).map((below) => cent(close - below));
  return closes.map((barClose, oldest) => {
    const open = oldest === 0 ? cent(barClose - 0.2) : closes[oldest - 1];
    const wick = 0.12 + (oldest % 3) * 0.08;
    return {
      instrumentId,
      fromDate: new Date(nowMs - (count - oldest) * 5 * 60_000).toISOString(),
      open, high: cent(Math.max(open, barClose) + wick), low: cent(Math.min(open, barClose) - wick), close: barClose,
      volume: 8_000 + (oldest % 4) * 1_500,
    };
  }).reverse();
}

function eligible(symbol: string, instrumentId: number) {
  return {
    symbol, instrumentId, canOpen: true, canClose: true, allowOpenPosition: true, allowEntryOrders: true, fractionalUnits: true,
    maxUnits: 1000, minimumCents: 1000, allowedOrderQuantityType: "All", unitsQuantityType: "Fractional",
  };
}

// Recorded eToro, news, Jev and planner answers at 14:45 London time on a trading day, inside New York's
// regular hours: an MSFT position Flatten can close, and an AAPL buy plan the first tick can act on.
export function recordedRun(root: string) {
  const now = "2026-12-07T14:45:00.000Z";
  const nowMs = Date.parse(now);
  const daily = (instrumentId: number, close: number) => [
    { instrumentId, fromDate: "2026-12-07T00:00:00.000Z", open: close - 2, high: close + 1, low: close - 3, close, volume: 100_000 },
    { instrumentId, fromDate: "2026-12-04T00:00:00.000Z", open: close - 7, high: close - 3, low: close - 8, close: close - 5, volume: 100_000 },
  ];
  const fixtures = {
    now,
    portfolio: { cashCents: 1_000_000, heldOrders: [], positions: [{ positionId: 3384520392, instrumentId: 1002, units: 2, openRate: 410, stopLossRate: 389.5, takeProfitRate: 451, currentPrice: 415 }] },
    eligibility: { AAPL: eligible("AAPL", 1001), MSFT: eligible("MSFT", 1002) },
    search: {
      AAPL: [{ instrumentId: 1001, symbol: "AAPL", displayName: "Apple Inc", exchangeId: 4, isCurrentlyTradable: true, currentRate: 205 }],
      MSFT: [{ instrumentId: 1002, symbol: "MSFT", displayName: "Microsoft Corp", exchangeId: 4, isCurrentlyTradable: true, currentRate: 415 }],
    },
    rates: {
      "1001": { instrumentId: 1001, ask: 205, bid: 204.9, lastExecution: 205, date: "2026-12-07T14:44:55.000Z" },
      "1002": { instrumentId: 1002, ask: 415, bid: 414.8, lastExecution: 415, date: "2026-12-07T14:44:55.000Z" },
    },
    candles: {
      "1001": { OneDay: daily(1001, 205), FiveMinutes: bars(1001, nowMs, 20, 205) },
      "1002": { OneDay: daily(1002, 415), FiveMinutes: bars(1002, nowMs, 20, 415) },
    },
    // The AAPL buy the plan permits is numbered as eToro's Demo numbered a filled AAPL buy, and its lookup
    // answers as that buy's did, priced, so reconciling it records a fill.
    firstOrderId: 13902598,
    openLookups: {
      "13902598": {
        orderId: 13902598, status: { id: 3, name: "Filled", errorCode: 0 }, action: "open", transaction: "buy", type: "limitIOC",
        asset: { symbol: "AAPL", instrumentId: 1001, currency: "usd", side: "long", settlementType: "REAL", leverage: 1 },
        positionExecutions: [{ positionId: 3384520391, state: "open", remainingUnits: 0.0487, openingData: { orderId: 13902598, units: 0.0487, avgPrice: 205.02, executionTime: now, avgConversionRate: 1, fees: 0, taxes: 0 } }],
      },
    },
    // Flatten's close of the MSFT position is numbered and answered as eToro's Demo answered a filled close.
    closeOrderIds: [13904638],
    closeLookups: {
      "13904638": { orderID: 13904638, statusID: 3, positions: [{ positionID: 3384520392, units: 2, rate: 414.8, occurred: now, conversionRate: 1 }] },
    },
    news: { AAPL: [], MSFT: [] },
    filings: { AAPL: [], MSFT: [] },
    jevNews: { ticker: "none", tickerAgreed: true, material: 0.1, direction: "neutral", contradicts: 0, promo: 0, escalate: 0, model: "jev-latest", inputTokens: 50, outputTokens: 5, costMicros: 2 },
    jevChart: { entryMatch: 0.9, invalidated: 0.05, model: "jev-latest", inputTokens: 80, outputTokens: 5, costMicros: 3 },
    plan: {
      version: "tradingagents-v0.7.1",
      date: "2026-12-07",
      generatedAt: now,
      mode: "jev-only",
      marketView: "Recorded desktop run: Apple breaking out, Microsoft held",
      noTradeReasons: [],
      stocks: {
        AAPL: { symbol: "AAPL", rating: "Buy", conviction: 0.8, thesis: "Breakout above Friday's high", entryCondition: "breakout_above_prior_high", invalidation: "Below 200", positionSharePct: 4 },
      },
      ratings: { AAPL: "Buy" },
      usage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0, calls: 0 },
    },
  };
  const config = path.join(root, "config");
  fs.mkdirSync(config, { recursive: true });
  for (const file of ["risk.json", "llm.json", "schedule.json"]) fs.copyFileSync(path.join(repo, "config", file), path.join(config, file));
  // The recorded clock stands still at 14:45, after the US plan's 09:00-09:30 New York window (14:00-14:30
  // London in December): the first tick catches the plan up.
  fs.copyFileSync(path.join(repo, "config", "planner.json"), path.join(config, "planner.json"));
  const fixturesPath = path.join(root, "fixtures.json");
  fs.writeFileSync(fixturesPath, JSON.stringify(fixtures));
  return {
    data: path.join(root, "data"),
    config,
    fixturesPath,
    args: [
      "--data", path.join(root, "data"),
      "--risk-config", path.join(config, "risk.json"),
      "--planner-config", path.join(config, "planner.json"),
      "--llm-config", path.join(config, "llm.json"),
      "--schedule-config", path.join(config, "schedule.json"),
      "--max-order-cents", "1000",
      "--fixtures", fixturesPath,
    ],
  };
}

export function recordedPlanReview(root: string, now: string) {
  const run = recordedRun(root);
  const fixture = JSON.parse(fs.readFileSync(run.fixturesPath, "utf8"));
  fixture.now = now;
  fs.writeFileSync(run.fixturesPath, JSON.stringify(fixture));
  fs.mkdirSync(run.data);
  const plannerFile = path.join(run.data, "planner.sqlite");
  claimStores([plannerFile], "real-recorded");
  const planner = openPlannerStore(plannerFile);
  try {
    planner.savePlan({ ...fixture.plan, generatedAt: "2026-12-07T14:05:00.000Z", trigger: "scheduled", market: "us",
      mode: "providers", liveCodexDraft: "23aae214-13cf-406e-ba18-5ba99cb053a5" } satisfies SessionPlan);
  } finally { planner.close(); }
  const riskFile = path.join(run.config, "risk-real.json");
  fs.copyFileSync(path.join(repo, "config", "risk-real.json"), riskFile);
  return ["--env", "real", "--data", run.data, "--risk-config", riskFile, "--planner-config", path.join(run.config, "planner.json"),
    "--schedule-config", path.join(run.config, "schedule.json"), "--fixtures", run.fixturesPath];
}

export function seedOlderHistory(run: ReturnType<typeof recordedRun>) {
  const fixtures = JSON.parse(fs.readFileSync(run.fixturesPath, "utf8"));
  fixtures.plan.stocks.MSFT = { symbol: "MSFT", rating: "Hold", conviction: 0.6, thesis: "Keep the current position", entryCondition: "none", invalidation: "Below 390", positionSharePct: 0 };
  fixtures.plan.ratings.MSFT = "Hold";
  fixtures.portfolio.positions.push({ positionId: 3384520391, instrumentId: 1001, units: 2, openRate: 200, stopLossRate: 196, takeProfitRate: 208, currentPrice: 205 });
  fs.writeFileSync(run.fixturesPath, JSON.stringify(fixtures));
  fs.mkdirSync(run.data);
  const file = path.join(run.data, "orders.sqlite");
  const journal = openJournal(file);
  const db = new DatabaseSync(file);
  const risk = openRiskStore(path.join(run.data, "risk.sqlite"));
  const loop = openLoopStore(path.join(run.data, "loop.sqlite"));
  const jev = openJevStore(path.join(run.data, "jev.sqlite"));
  const planner = openPlannerStore(path.join(run.data, "planner.sqlite"));
  const stores = [journal, risk, loop, jev, planner];
  const thresholds = JSON.parse(fs.readFileSync(path.join(run.config, "risk.json"), "utf8"));
  try {
    const intent = db.prepare(`INSERT INTO intents (id,kind,subject,payload,state,order_id,position_id,created_at,updated_at)
      VALUES (?,'open',?,?,'filled-closed',?,?,?,?)`);
    const event = db.prepare("INSERT INTO intent_events (intent_id,at,state) VALUES (?,?,'filled-closed')");
    const fill = db.prepare(`INSERT INTO fills (intent_id,kind,order_id,position_id,instrument,price,units,conversion_rate,fees_usd,executed_at,recorded_at)
      VALUES (?,'open',?,?,?,?,2,1,0,?,?)`);
    const close = db.prepare(`INSERT INTO venue_closes (position_id,open_intent_id,instrument,units,close_rate,closed_at,exit,net_profit_usd,fees_usd,realized_pnl_cents,recorded_at)
      VALUES (?,?,?,2,?,?,'take-profit',?,0,?,?)`);
    db.exec("BEGIN");
    for (let i = 0; i < 90; i++) {
      const symbol = i % 2 ? "MSFT" : "AAPL";
      const instrument = i % 2 ? "etoro:1002" : "etoro:1001";
      const price = i % 2 ? 400 : 200;
      const id = `buy-${i}`;
      const position = 3000000000 + i;
      const date = new Date(Date.parse("2023-01-03T15:00:00Z") + i * 7 * 86400000);
      const at = date.toISOString();
      const end = new Date(date.getTime() + 3600000).toISOString();
      intent.run(id, `instrument:${instrument}`, JSON.stringify({ symbol, instrument, units: 2, limitRate: price,
        stopLossRate: price * 0.98, takeProfitRate: price * 1.04 }), 13900000 + i, position, at, end);
      event.run(id, end);
      if (i !== 60) fill.run(id, 13900000 + i, position, instrument, price, at, at);
      close.run(position, id, instrument, price * 1.04, end, price * 0.08, price * 8, end);
      loop.logEvent(at, "order", symbol, "Order filled", i === 0 ? "Opening auction" : null);
      risk.logEvent(date, { kind: "approve", symbol, gate: 9, gateName: "churn brakes", limit: "buy",
        beforeCents: price * 200, afterCents: price * 200, detail: null });
      jev.recordNewsScreenAndApplyPolicy({
        at: date, headline: i === 0 ? "Apple announces January results date" : `${symbol} company update`, isHeld: false, thresholds,
        result: { ...fixtures.jevNews, ticker: symbol, tickerForward: symbol, tickerReversed: symbol },
      });
      jev.recordChartScreen({ at: date, symbol, result: { ...fixtures.jevChart, entryMatch: i === 0 ? 0.83 : 0.9 } });
    }
    db.exec("COMMIT");
    // The stores the palette's groups come from; News and Chart checks have no index.
    for (const { index } of [journal, risk, loop, planner]) {
      index.install();
      const indexer = historyIndexer(index.file(), index.tables);
      while (indexer.step()) {}
      indexer.close();
    }
  } finally {
    db.close();
    for (const store of stores) store.close();
  }
  return function recordLateFill() {
    const writer = new DatabaseSync(file);
    try {
      writer.prepare(`INSERT INTO fills (intent_id,kind,order_id,position_id,instrument,price,units,conversion_rate,fees_usd,executed_at,recorded_at)
        SELECT id,kind,order_id,position_id,'etoro:1001',200,2,1,0,created_at,? FROM intents WHERE id='buy-60'`).run(fixtures.now);
    } finally { writer.close(); }
  };
}

export async function freePort(): Promise<number> {
  const server = net.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as net.AddressInfo;
  server.close();
  return port;
}

// The built app run from a copy in a scratch folder, so the repository it would otherwise take as its
// home, and the config files there it falls back to, stay out of reach; it loads its packages from
// the desktop folder's own through a junction.
export function scratchApp(root: string, source = desktop): { app: string; home: string } {
  const home = path.join(root, "app");
  const app = path.join(home, "desktop");
  fs.mkdirSync(app, { recursive: true });
  fs.cpSync(path.join(source, "dist"), path.join(app, "dist"), { recursive: true });
  fs.copyFileSync(path.join(source, "package.json"), path.join(app, "package.json"));
  fs.symlinkSync(path.join(desktop, "node_modules"), path.join(app, "node_modules"), "junction");
  return { app, home };
}
