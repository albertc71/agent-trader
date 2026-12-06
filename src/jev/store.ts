import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { londonDate } from '../risk/store.ts';
import type { HeldPosition, CloseMarket, NewsItem, RiskEngine } from '../risk/engine.ts';
import type { ChartScreenResult, NewsScreenResult } from './client.ts';
import { evaluateNewsPolicy, JEV_POLICY_DEFAULTS } from './policy.ts';
import type { JevPolicyThresholds, NewsPolicyAction } from './policy.ts';

// Persists Jev fast-lane screening results, enforces the daily re-plan cap atomically across
// concurrent runs or restarts, and feeds recent news scores to the risk engine's Gate 5.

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
  cost_micros INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS chart_screens_by_symbol_at ON chart_screens (symbol, screened_at);
`;

export function openJevStore(dbPath: string) {
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);

  const countEscalationsStmt = db.prepare(
    'SELECT COUNT(*) AS count FROM news_screens WHERE london_date = ? AND requested_replan = 1',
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
      screened_at, london_date, symbol, entry_match, invalidated, input_tokens, cost_micros
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const recentNewsStmt = db.prepare(`
    SELECT screened_at, contradicts, promo
    FROM news_screens
    WHERE symbol = ? AND screened_at >= ?
    ORDER BY screened_at DESC
  `);
  const latestChartStmt = db.prepare(`
    SELECT screened_at, entry_match, invalidated
    FROM chart_screens
    WHERE symbol = ?
    ORDER BY id DESC
    LIMIT 1
  `);
  const dailyCostStmt = db.prepare(`
    SELECT
      COALESCE((SELECT SUM(cost_micros) FROM news_screens WHERE london_date = ?), 0) +
      COALESCE((SELECT SUM(cost_micros) FROM chart_screens WHERE london_date = ?), 0) AS total
  `);

  function escalationsOn(day: string): number {
    const row = countEscalationsStmt.get(day) as { count: number };
    return row.count;
  }

  function recordNewsScreenAndApplyPolicy(params: {
    result: NewsScreenResult;
    headline: string;
    at: Date;
    isHeld: boolean;
    thresholds?: JevPolicyThresholds;
  }): { id: number; action: NewsPolicyAction; escalationsToday: number } {
    const atIso = params.at.toISOString();
    const day = londonDate(params.at);
    // Atomic transaction ensures concurrent writers cannot both pass the 4/day re-plan cap.
    db.exec('BEGIN IMMEDIATE');
    try {
      const currentEscalations = escalationsOn(day);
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

  function recordChartScreen(params: { symbol: string; result: ChartScreenResult; at: Date }): number {
    const info = insertChartStmt.run(
      params.at.toISOString(),
      londonDate(params.at),
      params.symbol,
      params.result.entryMatch,
      params.result.invalidated,
      params.result.inputTokens,
      params.result.costMicros,
    );
    return Number(info.lastInsertRowid);
  }

  function recentNewsForRiskEngine(
    symbol: string,
    now: Date,
    windowMinutes = JEV_POLICY_DEFAULTS.newsBlockMinutes,
  ): NewsItem[] {
    const cutoff = new Date(now.getTime() - windowMinutes * 60_000).toISOString();
    const rows = recentNewsStmt.all(symbol, cutoff) as {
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

  function latestChartScreen(symbol: string): { screenedAt: string; entryMatch: number; invalidated: number } | null {
    const row = latestChartStmt.get(symbol) as {
      screened_at: string;
      entry_match: number;
      invalidated: number;
    } | undefined;
    if (!row) return null;
    return {
      screenedAt: row.screened_at,
      entryMatch: row.entry_match,
      invalidated: row.invalidated,
    };
  }

  function dailyCostMicros(day: string): number {
    const row = dailyCostStmt.get(day, day) as { total: number };
    return row.total;
  }

  function close() {
    db.close();
  }

  return {
    escalationsOn,
    recordNewsScreenAndApplyPolicy,
    recordChartScreen,
    recentNewsForRiskEngine,
    latestChartScreen,
    dailyCostMicros,
    close,
  };
}

export type JevStore = ReturnType<typeof openJevStore>;

export type EarlyExitCheck =
  | { proposed: false }
  | { proposed: true; riskCheck: ReturnType<RiskEngine['checkClose']> };

// Routes a contradicting-news early exit through the risk engine's close check instead of
// bypassing its kill switch, market gate, or daily order count.
export function proposeEarlyExitThroughRiskEngine(params: {
  action: NewsPolicyAction;
  riskEngine: Pick<RiskEngine, 'checkClose'>;
  position: HeldPosition | null;
  market: CloseMarket | null;
}): EarlyExitCheck {
  if (!params.action.proposeEarlyExit || !params.position || !params.market) {
    return { proposed: false };
  }
  return {
    proposed: true,
    riskCheck: params.riskEngine.checkClose(params.position, params.market),
  };
}
