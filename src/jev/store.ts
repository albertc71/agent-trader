import { historyIndex } from '../history-index.ts';
import { DatabaseSync } from 'node:sqlite';
import { cacheStatements } from '../sqlite.ts';
import { initializeLegacyStore, type IsolatedOwner } from '../environment.ts';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { londonDate } from '../risk/store.ts';
import { CHART_SCREEN_MAX_AGE_MS } from '../risk/engine.ts';
import type { CloseMarket, HeldPosition, NewsItem, RiskEngine } from '../risk/engine.ts';
import type { BrokerAdapter } from '../broker/adapter.ts';
import type { Journal } from '../orders/journal.ts';
import type { ChartScreenResult, NewsScreenResult } from './client.ts';
import { evaluateNewsPolicy } from './policy.ts';
import type { NewsPolicyAction, NewsPolicyThresholds } from './policy.ts';

// Persists Jev fast-lane screening results, enforces the daily re-plan cap atomically across
// concurrent runs or restarts, and feeds recent news/chart scores to the risk engine's Gate 5.

// The risk engine's own limit, so a screen the loop reads as fresh is one Gate 5 accepts.
export const DEFAULT_CHART_MAX_AGE_MS = CHART_SCREEN_MAX_AGE_MS;
const FUTURE_SLACK_MS = 60_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS news_screens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  screened_at TEXT NOT NULL,
  london_date TEXT NOT NULL,
  symbol TEXT NOT NULL,
  ticker_forward TEXT NOT NULL,
  ticker_reversed TEXT NOT NULL,
  material REAL NOT NULL,
  direction TEXT NOT NULL,
  contradicts REAL NOT NULL,
  promo REAL NOT NULL,
  escalate REAL NOT NULL,
  blocked_buy INTEGER NOT NULL,
  proposed_exit INTEGER NOT NULL,
  requested_replan INTEGER NOT NULL,
  input_tokens INTEGER,
  cost_micros INTEGER NOT NULL,
  headline TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS news_screens_by_symbol_at ON news_screens (symbol, screened_at);
CREATE INDEX IF NOT EXISTS news_screens_by_day ON news_screens (london_date, requested_replan);

CREATE TABLE IF NOT EXISTS chart_screens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  screened_at TEXT NOT NULL,
  london_date TEXT NOT NULL,
  symbol TEXT NOT NULL,
  entry_match REAL NOT NULL,
  invalidated REAL NOT NULL,
  input_tokens INTEGER,
  cost_micros INTEGER NOT NULL,
  -- The entry and invalidation asked about, including session comparisons for a signed rule.
  -- Older plan screens have NULL here and cannot answer a new buy decision.
  question TEXT
);
CREATE INDEX IF NOT EXISTS chart_screens_by_symbol_at ON chart_screens (symbol, screened_at);
CREATE TABLE IF NOT EXISTS legacy_screen_fences (generation TEXT PRIMARY KEY, last_news INTEGER NOT NULL, last_chart INTEGER NOT NULL);
`;

export function openJevStore(dbPath: string, legacyGeneration?: string | null, owner?: IsolatedOwner) {
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  cacheStatements(db);
  db.exec('PRAGMA busy_timeout = 5000;');
  initializeLegacyStore(db, dbPath, SCHEMA, owner);
  // A file written before signed rules were screened gains the column; its rows were plan screens.
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!(db.prepare('PRAGMA table_info(chart_screens)').all() as { name: string }[]).some(column => column.name === 'question')) {
      db.exec('ALTER TABLE chart_screens ADD COLUMN question TEXT');
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  db.exec('PRAGMA journal_mode = WAL;');
  if (legacyGeneration) db.prepare('INSERT OR IGNORE INTO legacy_screen_fences SELECT ?, (SELECT COALESCE(MAX(id), 0) FROM news_screens), (SELECT COALESCE(MAX(id), 0) FROM chart_screens)').run(legacyGeneration);
  const fence = legacyGeneration ? db.prepare('SELECT last_news, last_chart FROM legacy_screen_fences WHERE generation = ?').get(legacyGeneration) as { last_news: number; last_chart: number } : { last_news: 0, last_chart: 0 };

  const countEscalationsStmt = db.prepare(
    'SELECT COUNT(*) AS count FROM news_screens WHERE london_date = ? AND requested_replan = 1',
  );
  const sumNewsCostStmt = db.prepare(
    'SELECT COALESCE(SUM(cost_micros), 0) AS total FROM news_screens WHERE london_date = ?',
  );
  const sumChartCostStmt = db.prepare(
    'SELECT COALESCE(SUM(cost_micros), 0) AS total FROM chart_screens WHERE london_date = ?',
  );
  const insertNewsStmt = db.prepare(`
    INSERT INTO news_screens (
      screened_at, london_date, symbol, ticker_forward, ticker_reversed,
      material, direction, contradicts, promo, escalate,
      blocked_buy, proposed_exit, requested_replan,
      input_tokens, cost_micros, headline
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertChartStmt = db.prepare(`
    INSERT INTO chart_screens (
      screened_at, london_date, symbol, entry_match, invalidated, input_tokens, cost_micros, question
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const recentNewsStmt = db.prepare(`
    SELECT screened_at, contradicts, promo
    FROM news_screens
    WHERE symbol = ? AND screened_at >= ? AND id > ?
    ORDER BY screened_at DESC
  `);
  const latestChartStmt = db.prepare(`
    SELECT screened_at, entry_match, invalidated
    FROM chart_screens
    WHERE symbol = ? AND id > ? AND question IS ?
    ORDER BY id DESC
    LIMIT 1
  `);

  function escalationsOn(day: string): number {
    const row = countEscalationsStmt.get(day) as { count: number };
    return row.count;
  }

  function costMicrosOn(day: string): number {
    const news = (sumNewsCostStmt.get(day) as { total: number }).total;
    const chart = (sumChartCostStmt.get(day) as { total: number }).total;
    return news + chart;
  }

  function recordNewsScreenAndApplyPolicy(params: {
    result: NewsScreenResult;
    headline: string;
    at: Date;
    isHeld: boolean;
    thresholds: NewsPolicyThresholds;
    // The day's admitted re-plans from the planner store, which alone admits them. Without it the
    // cap is judged on this store's own count of items that asked.
    escalationsToday?: number;
  }): { id: number; action: NewsPolicyAction; escalationsToday: number } {
    const atIso = params.at.toISOString();
    const day = londonDate(params.at);
    // Atomic transaction ensures concurrent writers cannot both pass the 4/day re-plan cap.
    db.exec('BEGIN IMMEDIATE');
    try {
      const currentEscalations = params.escalationsToday ?? escalationsOn(day);
      const action = evaluateNewsPolicy({
        result: params.result,
        isHeld: params.isHeld,
        escalationsToday: currentEscalations,
        thresholds: params.thresholds,
      });
      const info = insertNewsStmt.run(
        atIso,
        day,
        action.symbol,
        params.result.tickerForward,
        params.result.tickerReversed,
        params.result.material,
        params.result.direction,
        params.result.contradicts,
        params.result.promo,
        params.result.escalate,
        action.blockBuy ? 1 : 0,
        action.proposeEarlyExit ? 1 : 0,
        action.requestReplan ? 1 : 0,
        params.result.inputTokens,
        params.result.costMicros,
        params.headline,
      );
      db.exec('COMMIT');
      return {
        id: Number(info.lastInsertRowid),
        action,
        escalationsToday: currentEscalations + (action.requestReplan ? 1 : 0),
      };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function recordChartScreen(params: { symbol: string; result: ChartScreenResult; at: Date; question?: string | null }): number {
    const info = insertChartStmt.run(
      params.at.toISOString(),
      londonDate(params.at),
      params.symbol,
      params.result.entryMatch,
      params.result.invalidated,
      params.result.inputTokens,
      params.result.costMicros,
      params.question ?? null,
    );
    return Number(info.lastInsertRowid);
  }

  function recentNewsForRiskEngine(symbol: string, now: Date, windowMinutes: number): NewsItem[] {
    const cutoff = new Date(now.getTime() - windowMinutes * 60_000).toISOString();
    const rows = recentNewsStmt.all(symbol, cutoff, fence.last_news) as {
      screened_at: string;
      contradicts: number;
      promo: number;
    }[];
    return rows.map(row => ({
      at: row.screened_at,
      contradicts: row.contradicts,
      promotional: row.promo,
    }));
  }

  // Returns null if no chart screen exists or the latest one is older than maxAgeMs, so a
  // trading loop cannot buy on a stale entry_match after Jev calls fail.
  function latestChartScreen(
    symbol: string,
    now: Date,
    maxAgeMs = DEFAULT_CHART_MAX_AGE_MS,
    // A null lookup reads only historical screens whose questions were not recorded.
    question: string | null = null,
  ): { screenedAt: string; entryMatch: number; invalidated: number } | null {
    const row = latestChartStmt.get(symbol, fence.last_chart, question) as {
      screened_at: string;
      entry_match: number;
      invalidated: number;
    } | undefined;
    if (!row) return null;
    const screenedMs = Date.parse(row.screened_at);
    if (!Number.isFinite(screenedMs)) return null;
    const ageMs = now.getTime() - screenedMs;
    if (ageMs > maxAgeMs || ageMs < -FUTURE_SLACK_MS) return null;
    return {
      screenedAt: row.screened_at,
      entryMatch: row.entry_match,
      invalidated: row.invalidated,
    };
  }

  function recentNewsScreens(limit = 50, from = Number.MAX_SAFE_INTEGER) {
    return (db.prepare(`
      SELECT id, screened_at, london_date, symbol, ticker_forward, ticker_reversed,
             material, direction, contradicts, promo, escalate,
             blocked_buy, proposed_exit, requested_replan, cost_micros, headline
      FROM news_screens
      WHERE id > ? AND id <= ?
      ORDER BY id DESC
      LIMIT ?
    `).all(fence.last_news, from, limit) as Record<string, any>[]).map(row => ({
      id: row.id as number,
      screenedAt: row.screened_at as string,
      londonDate: row.london_date as string,
      symbol: row.symbol as string,
      tickerForward: row.ticker_forward as string,
      tickerReversed: row.ticker_reversed as string,
      material: row.material as number,
      direction: row.direction as NewsScreenResult['direction'],
      contradicts: row.contradicts as number,
      promo: row.promo as number,
      escalate: row.escalate as number,
      blockedBuy: row.blocked_buy === 1,
      proposedExit: row.proposed_exit === 1,
      requestedReplan: row.requested_replan === 1,
      costMicros: row.cost_micros as number,
      headline: row.headline as string,
    }));
  }

  function recentChartScreens(limit = 50, from = Number.MAX_SAFE_INTEGER) {
    return (db.prepare(`
      SELECT id, screened_at, london_date, symbol, entry_match, invalidated, cost_micros
      FROM chart_screens
      WHERE id > ? AND id <= ?
      ORDER BY id DESC
      LIMIT ?
    `).all(fence.last_chart, from, limit) as Record<string, any>[]).map(row => ({
      id: row.id as number,
      screenedAt: row.screened_at as string,
      londonDate: row.london_date as string,
      symbol: row.symbol as string,
      entryMatch: row.entry_match as number,
      invalidated: row.invalidated as number,
      costMicros: row.cost_micros as number,
    }));
  }

  function close() {
    db.close();
  }

  return {
    escalationsOn,
    costMicrosOn,
    recordNewsScreenAndApplyPolicy,
    recordChartScreen,
    recentNewsForRiskEngine,
    latestChartScreen,
    index: historyIndex(db, 'news_screens', 'chart_screens'),
    recentNewsScreens,
    recentChartScreens,
    close,
  };
}

export type JevStore = ReturnType<typeof openJevStore>;

export type EarlyExitResult =
  | { placed: false }
  | { placed: true; closeResult: Awaited<ReturnType<RiskEngine['placeClose']>> };

// Routes a contradicting-news early exit through riskEngine.placeClose so the close is actually
// submitted and counted once against the daily order limit, and refuses to close a position whose
// symbol differs from the news action's symbol.
export async function placeEarlyExitThroughRiskEngine(params: {
  action: NewsPolicyAction;
  riskEngine: Pick<RiskEngine, 'placeClose'>;
  journal: Pick<Journal, 'submitClose' | 'openedAt'>;
  broker: Pick<BrokerAdapter, 'close'>;
  position: HeldPosition | null;
  market: CloseMarket | null;
}): Promise<EarlyExitResult> {
  if (
    !params.action.proposeEarlyExit ||
    !params.position ||
    !params.market ||
    params.position.symbol !== params.action.symbol
  ) {
    return { placed: false };
  }
  const closeResult = await params.riskEngine.placeClose(
    params.journal,
    params.broker,
    params.position,
    params.market,
  );
  return { placed: true, closeResult };
}
