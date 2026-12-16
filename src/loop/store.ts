import { historyIndex, sequenceRows } from '../history-index.ts';
import { DatabaseSync } from 'node:sqlite';
import { cacheStatements } from '../sqlite.ts';
import { initializeLegacyStore, type IsolatedOwner } from '../environment.ts';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// Persists loop-level deduplication (which news items Jev has already screened) and
// recent loop activity events for the local dashboard.

const SCHEMA = `
CREATE TABLE IF NOT EXISTS screened_news (
  news_id INTEGER NOT NULL,
  symbol TEXT NOT NULL,
  screened_at TEXT NOT NULL,
  PRIMARY KEY (news_id, symbol)
);
CREATE TABLE IF NOT EXISTS screened_filings (
  accession TEXT NOT NULL,
  symbol TEXT NOT NULL,
  screened_at TEXT NOT NULL,
  PRIMARY KEY (accession, symbol)
);
CREATE TABLE IF NOT EXISTS screened_news_generation (generation TEXT NOT NULL, news_id INTEGER NOT NULL, symbol TEXT NOT NULL, screened_at TEXT NOT NULL, PRIMARY KEY (generation, news_id, symbol));
CREATE TABLE IF NOT EXISTS screened_filings_generation (generation TEXT NOT NULL, accession TEXT NOT NULL, symbol TEXT NOT NULL, screened_at TEXT NOT NULL, PRIMARY KEY (generation, accession, symbol));
CREATE TABLE IF NOT EXISTS pending_early_exits (
  london_date TEXT NOT NULL,
  symbol TEXT NOT NULL,
  position_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (london_date, symbol, position_id)
);
CREATE TABLE IF NOT EXISTS submitted_early_exits (
  london_date TEXT NOT NULL,
  symbol TEXT NOT NULL,
  position_id INTEGER NOT NULL,
  submitted_at TEXT NOT NULL,
  PRIMARY KEY (london_date, symbol, position_id)
);
-- The scheduled decisions taken: one row per stock per schedule fire, so a restart neither decides
-- a fire again nor decides a stock within an hour of its last decision.
CREATE TABLE IF NOT EXISTS decisions (
  symbol TEXT NOT NULL,
  fire_at TEXT NOT NULL,
  decided_at TEXT NOT NULL,
  PRIMARY KEY (symbol, fire_at)
);
CREATE TABLE IF NOT EXISTS loop_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  symbol TEXT,
  summary TEXT NOT NULL,
  detail TEXT
);
`;

export type LoopEventKind =
  | 'planner' | 'error' | 'early-exit' | 'jev-news' | 'jev-chart' | 'blocked' | 'approval' | 'order'
  | 'decision-waits' | 'flatten' | 'ai-paused' | 'ai-resumed' | 'decision' | 'proposal' | 'kill-switch' | 'dashboard-refused' | 'registry';

export interface LoopEvent {
  seq: number;
  at: string;
  kind: LoopEventKind;
  symbol: string | null;
  summary: string;
  detail: string | null;
}

function toEvent(row: Record<string, any>): LoopEvent {
  return {
    seq: row.seq, at: row.at, kind: row.kind, symbol: row.symbol ?? null,
    summary: row.summary, detail: row.detail ?? null,
  };
}

export function openLoopStore(dbPath: string, owner?: IsolatedOwner) {
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  cacheStatements(db);
  const index = historyIndex(db, 'loop_events');
  db.exec('PRAGMA busy_timeout = 5000;');
  initializeLegacyStore(db, dbPath, SCHEMA, owner);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');

  const hasNewsStmt = db.prepare('SELECT 1 FROM screened_news WHERE news_id = ? AND symbol = ? LIMIT 1');
  const markNewsStmt = db.prepare('INSERT OR IGNORE INTO screened_news (news_id, symbol, screened_at) VALUES (?, ?, ?)');
  const hasFilingStmt = db.prepare('SELECT 1 FROM screened_filings WHERE accession = ? AND symbol = ? LIMIT 1');
  const markFilingStmt = db.prepare('INSERT OR IGNORE INTO screened_filings (accession, symbol, screened_at) VALUES (?, ?, ?)');
  const hasExitStmt = db.prepare('SELECT 1 FROM submitted_early_exits WHERE london_date = ? AND symbol = ? AND position_id = ? LIMIT 1');
  const markExitStmt = db.prepare('INSERT OR IGNORE INTO submitted_early_exits (london_date, symbol, position_id, submitted_at) VALUES (?, ?, ?, ?)');
  const addPendingExitStmt = db.prepare('INSERT OR IGNORE INTO pending_early_exits (london_date, symbol, position_id, created_at) VALUES (?, ?, ?, ?)');
  // A pending early exit stays until a close is sent for that position, whichever London day it was
  // raised on, so an exit blocked by a closed market at 23:59 is still tried after midnight.
  const listPendingExitStmt = db.prepare(`SELECT DISTINCT p.symbol, p.position_id FROM pending_early_exits p
    WHERE NOT EXISTS (SELECT 1 FROM submitted_early_exits s WHERE s.symbol = p.symbol AND s.position_id = p.position_id)`);
  const dropPendingExitStmt = db.prepare('DELETE FROM pending_early_exits WHERE symbol = ? AND position_id = ?');
  const insertEventStmt = db.prepare('INSERT INTO loop_events (at, kind, symbol, summary, detail) VALUES (?, ?, ?, ?, ?)');
  const lastDecisionStmt = db.prepare('SELECT fire_at, decided_at FROM decisions WHERE symbol = ? ORDER BY decided_at DESC LIMIT 1');
  const recordDecisionStmt = db.prepare('INSERT OR IGNORE INTO decisions (symbol, fire_at, decided_at) VALUES (?, ?, ?)');
  // The latest failure can predate the Activity page. Searching for it on every poll would scan an error-free history.
  let lastError: LoopEvent | null | undefined;

  return {
    index,
    isNewsScreened(newsId: number, symbol: string, generation?: string | null): boolean {
      return generation ? Boolean(db.prepare('SELECT 1 FROM screened_news_generation WHERE generation = ? AND news_id = ? AND symbol = ?').get(generation, newsId, symbol)) : Boolean(hasNewsStmt.get(newsId, symbol));
    },
    // True once any tag of the story was screened successfully in this feed generation: markers are
    // written only after a success, so one marker means the story's Jev request was already sent.
    isNewsScreenedAny(newsId: number, generation?: string | null): boolean {
      return generation ? Boolean(db.prepare('SELECT 1 FROM screened_news_generation WHERE generation = ? AND news_id = ? LIMIT 1').get(generation, newsId)) : Boolean(db.prepare('SELECT 1 FROM screened_news WHERE news_id = ? LIMIT 1').get(newsId));
    },
    markNewsScreened(newsId: number, symbol: string, at: string, generation?: string | null) {
      if (generation) db.prepare('INSERT OR IGNORE INTO screened_news_generation VALUES (?, ?, ?, ?)').run(generation, newsId, symbol, at);
      else markNewsStmt.run(newsId, symbol, at);
    },
    isFilingScreened(accession: string, symbol: string, generation?: string | null): boolean {
      return generation ? Boolean(db.prepare('SELECT 1 FROM screened_filings_generation WHERE generation = ? AND accession = ? AND symbol = ?').get(generation, accession, symbol)) : Boolean(hasFilingStmt.get(accession, symbol));
    },
    markFilingScreened(accession: string, symbol: string, at: string, generation?: string | null) {
      if (generation) db.prepare('INSERT OR IGNORE INTO screened_filings_generation VALUES (?, ?, ?, ?)').run(generation, accession, symbol, at);
      else markFilingStmt.run(accession, symbol, at);
    },
    isEarlyExitSubmitted(day: string, symbol: string, positionId: number): boolean {
      return Boolean(hasExitStmt.get(day, symbol, positionId));
    },
    markEarlyExitSubmitted(day: string, symbol: string, positionId: number, at: string) {
      markExitStmt.run(day, symbol, positionId, at);
    },
    addPendingEarlyExit(day: string, symbol: string, positionId: number, at: string) {
      addPendingExitStmt.run(day, symbol, positionId, at);
    },
    dropPendingEarlyExit(symbol: string, positionId: number) {
      dropPendingExitStmt.run(symbol, positionId);
    },
    pendingEarlyExits(): { symbol: string; positionId: number }[] {
      return (listPendingExitStmt.all() as { symbol: string; position_id: number }[]).map(r => ({
        symbol: r.symbol,
        positionId: r.position_id,
      }));
    },
    lastDecision(symbol: string): { fireAt: string; decidedAt: string } | null {
      const row = lastDecisionStmt.get(symbol) as { fire_at: string; decided_at: string } | undefined;
      return row ? { fireAt: row.fire_at, decidedAt: row.decided_at } : null;
    },
    recordDecision(symbol: string, fireAt: string, decidedAt: string) {
      recordDecisionStmt.run(symbol, fireAt, decidedAt);
    },
    logEvent(at: string, kind: LoopEventKind, symbol: string | null, summary: string, detail: string | null = null) {
      const result = insertEventStmt.run(at, kind, symbol, summary, detail);
      if (kind === 'error') lastError = { seq: Number(result.lastInsertRowid), at, kind, symbol, summary, detail };
    },
    lastError(): LoopEvent | null {
      if (lastError === undefined) {
        const row = db.prepare("SELECT seq, at, kind, symbol, summary, detail FROM loop_events WHERE kind = 'error' ORDER BY seq DESC LIMIT 1").get();
        lastError = row ? toEvent(row) : null;
      }
      return lastError;
    },
    events(limit = 50, from = Number.MAX_SAFE_INTEGER, match?: string): LoopEvent[] {
      return sequenceRows(match ? index.reader() : db, 'loop_events', limit, from, 0, match).map(toEvent);
    },
    close() {
      db.close();
    },
  };
}

export type LoopStore = ReturnType<typeof openLoopStore>;
