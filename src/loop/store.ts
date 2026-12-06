import { DatabaseSync } from 'node:sqlite';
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
CREATE TABLE IF NOT EXISTS loop_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  symbol TEXT,
  summary TEXT NOT NULL,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS loop_events_at ON loop_events (seq DESC);
`;

export interface LoopEvent {
  seq: number;
  at: string;
  kind: string;
  symbol: string | null;
  summary: string;
  detail: string | null;
}

export function openLoopStore(dbPath: string) {
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
  db.exec(SCHEMA);

  const hasNewsStmt = db.prepare('SELECT 1 FROM screened_news WHERE news_id = ? AND symbol = ? LIMIT 1');
  const markNewsStmt = db.prepare('INSERT OR IGNORE INTO screened_news (news_id, symbol, screened_at) VALUES (?, ?, ?)');
  const insertEventStmt = db.prepare('INSERT INTO loop_events (at, kind, symbol, summary, detail) VALUES (?, ?, ?, ?, ?)');
  const listEventsStmt = db.prepare('SELECT seq, at, kind, symbol, summary, detail FROM loop_events ORDER BY seq DESC LIMIT ?');

  return {
    isNewsScreened(newsId: number, symbol: string): boolean {
      return Boolean(hasNewsStmt.get(newsId, symbol));
    },
    markNewsScreened(newsId: number, symbol: string, at: string) {
      markNewsStmt.run(newsId, symbol, at);
    },
    logEvent(at: string, kind: string, symbol: string | null, summary: string, detail: string | null = null) {
      insertEventStmt.run(at, kind, symbol, summary, detail);
    },
    events(limit = 50): LoopEvent[] {
      return (listEventsStmt.all(limit) as Record<string, any>[]).map(row => ({
        seq: row.seq as number,
        at: row.at as string,
        kind: row.kind as string,
        symbol: (row.symbol as string | null) ?? null,
        summary: row.summary as string,
        detail: (row.detail as string | null) ?? null,
      }));
    },
    close() {
      db.close();
    },
  };
}

export type LoopStore = ReturnType<typeof openLoopStore>;
