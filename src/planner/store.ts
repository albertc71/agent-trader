import { historyIndex, sequenceRows } from '../history-index.ts';
import { DatabaseSync } from 'node:sqlite';
import { cacheStatements } from '../sqlite.ts';
import { initializeLegacyStore, type IsolatedOwner } from '../environment.ts';
import { londonDate } from '../risk/store.ts';
import { TIINGO_PRODUCTS } from '../market/clearance.ts';
import type { FeedDataset } from '../market/clearance.ts';
import type { PlanTrigger, SessionPlan } from './schema.ts';
import type { openFeedPlanReceipts } from '../market/feed-plan-receipts.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS session_plans (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  day TEXT NOT NULL,
  market TEXT NOT NULL CHECK (market IN ('uk', 'us')),
  trigger TEXT NOT NULL CHECK (trigger IN ('scheduled', 'jev-escalation', 'manual')),
  mode TEXT NOT NULL,
  generated_at TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS session_plans_day_market ON session_plans (day, market, seq);
CREATE TABLE IF NOT EXISTS legacy_plan_fences (generation TEXT PRIMARY KEY, last_seq INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS feed_plan_receipts (plan_seq INTEGER PRIMARY KEY, receipt TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS jev_escalations (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  day TEXT NOT NULL,
  at TEXT NOT NULL,
  reason TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS jev_escalations_day ON jev_escalations (day, seq);
`;

export interface EscalationAdmission {
  admitted: boolean;
  count: number;
  day: string;
  limit: number;
}

export function openPlannerStore(
  path: string,
  receipts?: ReturnType<typeof openFeedPlanReceipts>,
  legacyGeneration?: string | null,
  owner?: IsolatedOwner,
) {
  const db = new DatabaseSync(path);
  cacheStatements(db);
  const index = historyIndex(db, 'session_plans');
  db.exec('PRAGMA busy_timeout = 5000;');
  initializeLegacyStore(db, path, SCHEMA, owner);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
  if (legacyGeneration) db.prepare('INSERT OR IGNORE INTO legacy_plan_fences SELECT ?, COALESCE(MAX(seq), 0) FROM session_plans').run(legacyGeneration);
  const legacyFence = legacyGeneration ? (db.prepare('SELECT last_seq FROM legacy_plan_fences WHERE generation = ?').get(legacyGeneration) as { last_seq: number }).last_seq : 0;

  const insertPlan = db.prepare(`INSERT INTO session_plans (day, market, trigger, mode, generated_at, data)
    VALUES (?, ?, ?, ?, ?, ?)`);
  const selectLatest = db.prepare(`SELECT data FROM session_plans WHERE day = ? AND market = ? AND seq > ? ORDER BY seq DESC LIMIT 1`);
  const selectLatestEntry = db.prepare(`SELECT seq, data FROM session_plans WHERE day = ? AND market = ? AND seq > ? ORDER BY seq DESC LIMIT 1`);
  const selectDay = db.prepare(`SELECT data FROM session_plans WHERE day = ? AND seq > ? ORDER BY seq ASC`);
  const selectFeedCandidates = db.prepare(`SELECT p.seq, p.day, p.market, p.trigger, p.mode, p.generated_at, p.data, r.receipt FROM session_plans p LEFT JOIN feed_plan_receipts r ON r.plan_seq = p.seq WHERE p.day = ? AND p.market = 'us' ORDER BY p.seq DESC`);
  const countScheduled = db.prepare(`SELECT COUNT(*) AS n FROM session_plans WHERE day = ? AND market = ? AND trigger = 'scheduled' AND seq > ?`);
  const countEscalations = db.prepare(`SELECT COUNT(*) AS n FROM jev_escalations WHERE day = ?`);
  const insertEscalation = db.prepare(`INSERT INTO jev_escalations (day, at, reason) VALUES (?, ?, ?)`);

  function savePlan(plan: SessionPlan): number {
    const data = JSON.stringify(plan);
    if (!receipts) return Number(insertPlan.run(plan.date, plan.market, plan.trigger, plan.mode, plan.generatedAt, data).lastInsertRowid);
    db.exec('BEGIN IMMEDIATE');
    try {
      const seq = Number(insertPlan.run(plan.date, plan.market, plan.trigger, plan.mode, plan.generatedAt, data).lastInsertRowid);
      const receipt = receipts.sign(plan, seq, data);
      db.prepare('INSERT INTO feed_plan_receipts VALUES (?, ?)').run(seq, receipt);
      db.exec('COMMIT');
      return seq;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  function latestPlan(day: string, market: 'uk' | 'us'): SessionPlan | null {
    const row = selectLatest.get(day, market, legacyFence) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as SessionPlan) : null;
  }

  // The latest plan with its sequence number, read in one statement so the number names that plan
  // even while a re-plan saves another.
  function latestPlanEntry(day: string, market: 'uk' | 'us'): { seq: number; plan: SessionPlan } | null {
    const row = selectLatestEntry.get(day, market, legacyFence) as { seq: number; data: string } | undefined;
    return row ? { seq: row.seq, plan: JSON.parse(row.data) as SessionPlan } : null;
  }

  function latestFeedPlanEntry(day: string, generation: string, symbols: readonly string[] = [], asOf?: string, trigger?: PlanTrigger): { seq: number; plan: SessionPlan } | null {
    if (!generation.trim()) throw new TypeError('Feed generation is required');
    for (const row of selectFeedCandidates.all(day) as { seq: number; day: string; market: string; trigger: string; mode: string; generated_at: string; data: string; receipt: string | null }[]) {
      let plan: SessionPlan | null;
      try { plan = receipts ? (row.receipt ? receipts.restore(row.seq, row.data, row.receipt) : null) : JSON.parse(row.data) as SessionPlan; }
      catch { continue; }
      if (!plan || plan.date !== row.day || plan.market !== row.market || plan.trigger !== row.trigger || (trigger !== undefined && plan.trigger !== trigger) || plan.mode !== row.mode || plan.generatedAt !== row.generated_at || !Number.isFinite(Date.parse(plan.generatedAt)) || (asOf !== undefined && (!Number.isFinite(Date.parse(asOf)) || Date.parse(plan.generatedAt) > Date.parse(asOf)))) continue;
      const provenance = plan.marketProvenance;
      if (symbols.some(symbol => !plan.stocks?.[symbol])) continue;
      if (provenance?.source === 'tiingo' && provenance.generation === generation && (!receipts || !!provenance.planId) && Array.isArray(provenance.datasets) &&
          (Object.keys(TIINGO_PRODUCTS) as FeedDataset[]).every(dataset => provenance.datasets.includes(dataset) && provenance.products?.[dataset] === TIINGO_PRODUCTS[dataset])) return { seq: row.seq, plan };
    }
    return null;
  }

  function planEntries(limit: number, from = Number.MAX_SAFE_INTEGER, after = 0, match?: string): { seq: number; plan: SessionPlan }[] {
    const rows = sequenceRows(match ? index.reader() : db, 'session_plans', limit, from, Math.max(after, legacyFence), match) as { seq: number; data: string }[];
    return rows.map(row => ({ seq: row.seq, plan: JSON.parse(row.data) as SessionPlan }));
  }

  function plansForDay(day: string): SessionPlan[] {
    return (selectDay.all(day, legacyFence) as { data: string }[]).map(row => JSON.parse(row.data) as SessionPlan);
  }

  function hasScheduledPlan(day: string, market: 'uk' | 'us'): boolean {
    return (countScheduled.get(day, market, legacyFence) as { n: number }).n > 0;
  }

  function escalationsOn(day: string): number {
    return (countEscalations.get(day) as { n: number }).n;
  }

  // Atomically admits a Jev escalation only when the London day's count is strictly below maxPerDay,
  // so concurrent callers or restarts cannot exceed the daily cap.
  function admitJevEscalation(at: Date, reason: string, maxPerDay = 4): EscalationAdmission {
    const day = londonDate(at);
    if (!Number.isInteger(maxPerDay) || maxPerDay <= 0) {
      return { admitted: false, count: escalationsOn(day), day, limit: maxPerDay };
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = (countEscalations.get(day) as { n: number }).n;
      if (current >= maxPerDay) {
        db.exec('ROLLBACK');
        return { admitted: false, count: current, day, limit: maxPerDay };
      }
      insertEscalation.run(day, at.toISOString(), reason);
      db.exec('COMMIT');
      return { admitted: true, count: current + 1, day, limit: maxPerDay };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw error;
    }
  }

  return {
    savePlan,
    latestPlan,
    latestPlanEntry,
    latestFeedPlanEntry,
    index, planEntries,
    plansForDay,
    hasScheduledPlan,
    escalationsOn,
    admitJevEscalation,
    close: () => db.close(),
  };
}

export type PlannerStore = ReturnType<typeof openPlannerStore>;
export type { PlanTrigger };
