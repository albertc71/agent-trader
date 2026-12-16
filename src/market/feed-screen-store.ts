import { DatabaseSync } from 'node:sqlite';
import { cacheStatements } from '../sqlite.ts';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { openFeedPlanReceipts, isRestoredFeedPlan } from './feed-plan-receipts.ts';
import { isFeedPlan } from '../planner/feed-plan-proof.ts';
import type { SessionPlan } from '../planner/schema.ts';
import { isLicensedChartResult, isLicensedNewsResult } from '../jev/feed-proof.ts';
import type { ChartScreenInput, ChartScreenResult, NewsScreenResult } from '../jev/client.ts';
import type { openFeedCopyRegistry } from './feed-copy-registry.ts';

type PositionThesis = { generation: string; day: string; planId: string; planSeq: number; symbol: string; positionId: number; thesis: string };
const verifiedTheses = new WeakSet<object>();
export function isVerifiedPositionThesis(value: unknown): value is PositionThesis {
  return !!value && typeof value === 'object' && verifiedTheses.has(value);
}

export function openRegisteredFeedScreenStore(registry: ReturnType<typeof openFeedCopyRegistry>) {
  const receipts = openFeedPlanReceipts(registry);
  return openStore(registry.registerSqlite('jev.sqlite'), data => receipts.effectMac(data));
}

export function openFeedScreenStore(path: ':memory:') {
  if (path !== ':memory:') throw new TypeError('Persistent feed screens must be registered');
  const key = randomBytes(32);
  return openStore(path, data => createHmac('sha256', key).update(data).digest('hex'));
}

function openStore(path: string, effectMac: (data: string) => string | null) {
  const db = new DatabaseSync(path);
  cacheStatements(db);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS news_screens (
      generation TEXT NOT NULL, plan_id TEXT NOT NULL, plan_seq INTEGER NOT NULL, symbol TEXT NOT NULL,
      news_id TEXT NOT NULL, observed_at TEXT NOT NULL, screened_at TEXT NOT NULL, result TEXT NOT NULL,
      PRIMARY KEY(generation, plan_id, plan_seq, symbol, news_id, observed_at)
    );
    CREATE TABLE IF NOT EXISTS news_effects (
      effect TEXT NOT NULL, revision TEXT NOT NULL, PRIMARY KEY(effect, revision)
    );
    CREATE TABLE IF NOT EXISTS position_theses (
      generation TEXT NOT NULL, symbol TEXT NOT NULL, position_id INTEGER NOT NULL, payload TEXT NOT NULL, mac TEXT NOT NULL,
      PRIMARY KEY(generation, symbol, position_id)
    );
    CREATE TABLE IF NOT EXISTS news_exit_work (
      revision TEXT PRIMARY KEY, symbol TEXT NOT NULL, position_id INTEGER NOT NULL, mac TEXT NOT NULL, queued INTEGER NOT NULL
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
  const revision = (item: { id: string; headline: string; description: string | null; publishedAt: string }) =>
    createHash('sha256').update(JSON.stringify([item.id, item.headline, item.description, item.publishedAt])).digest('hex');
  const exitKey = (digest: string, symbol: string, positionId: number) => {
    const old = db.prepare('SELECT symbol, position_id FROM news_exit_work WHERE revision = ?').get(digest) as { symbol: string; position_id: number } | undefined;
    return old?.symbol === symbol && old.position_id === positionId ? digest : createHash('sha256').update(JSON.stringify([digest, symbol, positionId])).digest('hex');
  };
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
    savePositionThesis(plan: SessionPlan, planSeq: number, generation: string, symbol: string, positionId: number): void {
      const provenance = plan.marketProvenance;
      const thesis = plan.stocks[symbol]?.thesis;
      if (!(isFeedPlan(plan) || isRestoredFeedPlan(plan)) || plan.market !== 'us' || provenance?.source !== 'tiingo' || provenance.generation !== generation || !provenance.planId || !thesis || !Number.isSafeInteger(positionId) || !Number.isSafeInteger(planSeq)) throw new Error('Position thesis has no verified plan');
      const value: PositionThesis = { generation, day: plan.date, planId: provenance.planId, planSeq, symbol, positionId, thesis };
      const payload = JSON.stringify(value);
      const mac = effectMac(payload);
      if (!mac) throw new Error('Position thesis cannot be authenticated');
      db.prepare('INSERT OR REPLACE INTO position_theses VALUES (?, ?, ?, ?, ?)').run(generation, symbol, positionId, payload, mac);
    },
    positionThesis(generation: string, symbol: string, positionId: number, day: string): PositionThesis | null {
      const row = db.prepare('SELECT payload, mac FROM position_theses WHERE generation = ? AND symbol = ? AND position_id = ?').get(generation, symbol, positionId) as { payload: string; mac: string } | undefined;
      if (!row || effectMac(row.payload) !== row.mac) return null;
      let value: PositionThesis;
      try { value = JSON.parse(row.payload) as PositionThesis; } catch { return null; }
      if (!value || value.generation !== generation || value.symbol !== symbol || value.positionId !== positionId || value.day !== day || !value.planId || !value.thesis || !Number.isSafeInteger(value.planSeq)) return null;
      Object.freeze(value);
      verifiedTheses.add(value);
      return value;
    },
    claimNewsExit(item: { id: string; headline: string; description: string | null; publishedAt: string }, symbol: string, positionId: number): boolean {
      const digest = revision(item);
      const payload = JSON.stringify([digest, symbol, positionId, 0]);
      const mac = effectMac(payload);
      if (!mac) return false;
      const workKey = exitKey(digest, symbol, positionId);
      db.prepare('INSERT OR IGNORE INTO news_exit_work VALUES (?, ?, ?, ?, 0)').run(workKey, symbol, positionId, mac);
      const row = db.prepare('SELECT symbol, position_id, mac, queued FROM news_exit_work WHERE revision = ?').get(workKey) as { symbol: string; position_id: number; mac: string; queued: number } | undefined;
      return !!row && row.queued === 0 && row.symbol === symbol && row.position_id === positionId && row.mac === mac;
    },
    completeNewsExit(item: { id: string; headline: string; description: string | null; publishedAt: string }, symbol: string, positionId: number): void {
      const digest = revision(item);
      const mac = effectMac(JSON.stringify([digest, symbol, positionId, 1]));
      if (!mac) throw new Error('Feed exit work cannot be authenticated');
      db.prepare('UPDATE news_exit_work SET queued = 1, mac = ? WHERE revision = ? AND symbol = ? AND position_id = ? AND queued = 0').run(mac, exitKey(digest, symbol, positionId), symbol, positionId);
    },
    claimNewsEffect(effect: 'replan', item: { id: string; headline: string; description: string | null; publishedAt: string }): boolean {
      return Number(db.prepare('INSERT OR IGNORE INTO news_effects VALUES (?, ?)').run(effect, revision(item)).changes) === 1;
    },
    releaseNewsEffect(effect: 'replan', item: { id: string; headline: string; description: string | null; publishedAt: string }): void {
      db.prepare('DELETE FROM news_effects WHERE effect = ? AND revision = ?').run(effect, revision(item));
    },
    close() { db.close(); },
  };
}
