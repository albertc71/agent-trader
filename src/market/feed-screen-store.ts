import { DatabaseSync } from 'node:sqlite';
import { isLicensedChartResult, isLicensedNewsResult } from '../jev/client.ts';
import type { ChartScreenInput, ChartScreenResult, NewsScreenResult } from '../jev/client.ts';
import type { openFeedCopyRegistry } from './feed-copy-registry.ts';

export function openRegisteredFeedScreenStore(registry: ReturnType<typeof openFeedCopyRegistry>) {
  return openStore(registry.registerSqlite('jev.sqlite'));
}

export function openFeedScreenStore(path: ':memory:') {
  if (path !== ':memory:') throw new TypeError('Persistent feed screens must be registered');
  return openStore(path);
}

function openStore(path: string) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS news_screens (
      generation TEXT NOT NULL, plan_id TEXT NOT NULL, plan_seq INTEGER NOT NULL, symbol TEXT NOT NULL,
      news_id TEXT NOT NULL, observed_at TEXT NOT NULL, screened_at TEXT NOT NULL, result TEXT NOT NULL,
      PRIMARY KEY(generation, plan_id, plan_seq, symbol, news_id, observed_at)
    );
    CREATE TABLE IF NOT EXISTS chart_screens (
      generation TEXT NOT NULL, plan_id TEXT NOT NULL, plan_seq INTEGER NOT NULL, symbol TEXT NOT NULL,
      bar_end TEXT NOT NULL, screened_at TEXT NOT NULL, input TEXT NOT NULL, result TEXT NOT NULL,
      PRIMARY KEY(generation, plan_id, plan_seq, symbol, bar_end)
    );`);
  const getNews = db.prepare('SELECT screened_at, result FROM news_screens WHERE generation = ? AND plan_id = ? AND plan_seq = ? AND symbol = ? AND news_id = ? AND observed_at = ?');
  const putNews = db.prepare('INSERT OR REPLACE INTO news_screens VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const getChart = db.prepare('SELECT screened_at, input, result FROM chart_screens WHERE generation = ? AND plan_id = ? AND plan_seq = ? AND symbol = ? AND bar_end = ?');
  const putChart = db.prepare('INSERT OR REPLACE INTO chart_screens VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const verifiedNews = new Map<string, string>();
  const verifiedCharts = new Map<string, string>();
  const key = (...parts: (string | number)[]) => JSON.stringify(parts);
  return {
    news(generation: string, planId: string, planSeq: number, symbol: string, id: string, observedAt: string): { screenedAt: string; result: NewsScreenResult } | null {
      const row = getNews.get(generation, planId, planSeq, symbol, id, observedAt) as { screened_at: string; result: string } | undefined;
      if (!row || verifiedNews.get(key(generation, planId, planSeq, symbol, id, observedAt)) !== JSON.stringify([row.screened_at, row.result])) return null;
      return { screenedAt: row.screened_at, result: JSON.parse(row.result) as NewsScreenResult };
    },
    saveNews(generation: string, planId: string, planSeq: number, symbol: string, id: string, observedAt: string, screenedAt: string, result: NewsScreenResult): void {
      if (!isLicensedNewsResult(result, generation, planId, symbol, id, observedAt)) throw new Error('Feed news screen has no verified origin');
      const payload = JSON.stringify(result);
      putNews.run(generation, planId, planSeq, symbol, id, observedAt, screenedAt, payload);
      verifiedNews.set(key(generation, planId, planSeq, symbol, id, observedAt), JSON.stringify([screenedAt, payload]));
    },
    chart(generation: string, planId: string, planSeq: number, symbol: string, barEnd: string): { screenedAt: string; input: ChartScreenInput; result: ChartScreenResult } | null {
      const row = getChart.get(generation, planId, planSeq, symbol, barEnd) as { screened_at: string; input: string; result: string } | undefined;
      if (!row || verifiedCharts.get(key(generation, planId, planSeq, symbol, barEnd)) !== JSON.stringify([row.screened_at, row.input, row.result])) return null;
      return { screenedAt: row.screened_at, input: JSON.parse(row.input) as ChartScreenInput, result: JSON.parse(row.result) as ChartScreenResult };
    },
    saveChart(generation: string, planId: string, planSeq: number, symbol: string, barEnd: string, screenedAt: string, input: ChartScreenInput, result: ChartScreenResult): void {
      if (!isLicensedChartResult(result, generation, planId, symbol, barEnd, input)) throw new Error('Feed chart screen has no verified origin');
      const inputPayload = JSON.stringify(input), resultPayload = JSON.stringify(result);
      putChart.run(generation, planId, planSeq, symbol, barEnd, screenedAt, inputPayload, resultPayload);
      verifiedCharts.set(key(generation, planId, planSeq, symbol, barEnd), JSON.stringify([screenedAt, inputPayload, resultPayload]));
    },
    close() { db.close(); },
  };
}
