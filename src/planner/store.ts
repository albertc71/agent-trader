import { DatabaseSync } from 'node:sqlite';
import { londonDate } from '../risk/store.ts';
import { TIINGO_PRODUCTS } from '../market/clearance.ts';
import type { FeedDataset } from '../market/clearance.ts';
import type { PlanTrigger, SessionPlan } from './schema.ts';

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

export function openPlannerStore(path: string) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
  db.exec(SCHEMA);

  const insertPlan = db.prepare(`INSERT INTO session_plans (day, market, trigger, mode, generated_at, data)
    VALUES (?, ?, ?, ?, ?, ?)`);
  const selectLatest = db.prepare(`SELECT data FROM session_plans WHERE day = ? AND market = ? ORDER BY seq DESC LIMIT 1`);
  const selectLatestEntry = db.prepare(`SELECT seq, data FROM session_plans WHERE day = ? AND market = ? ORDER BY seq DESC LIMIT 1`);
  const selectDay = db.prepare(`SELECT data FROM session_plans WHERE day = ? ORDER BY seq ASC`);
  const selectFeedCandidates = db.prepare(`SELECT seq, data FROM session_plans WHERE day = ? AND market = 'us' ORDER BY seq DESC`);
  const countScheduled = db.prepare(`SELECT COUNT(*) AS n FROM session_plans WHERE day = ? AND market = ? AND trigger = 'scheduled'`);
  const countEscalations = db.prepare(`SELECT COUNT(*) AS n FROM jev_escalations WHERE day = ?`);
  const insertEscalation = db.prepare(`INSERT INTO jev_escalations (day, at, reason) VALUES (?, ?, ?)`);

  function savePlan(plan: SessionPlan): number {
    return Number(insertPlan.run(plan.date, plan.market, plan.trigger, plan.mode, plan.generatedAt, JSON.stringify(plan)).lastInsertRowid);
  }

  function latestPlan(day: string, market: 'uk' | 'us'): SessionPlan | null {
    const row = selectLatest.get(day, market) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as SessionPlan) : null;
  }

  // The latest plan with its sequence number, read in one statement so the number names that plan
  // even while a re-plan saves another.
  function latestPlanEntry(day: string, market: 'uk' | 'us'): { seq: number; plan: SessionPlan } | null {
    const row = selectLatestEntry.get(day, market) as { seq: number; data: string } | undefined;
    return row ? { seq: row.seq, plan: JSON.parse(row.data) as SessionPlan } : null;
  }

  function latestFeedPlanEntry(day: string, generation: string): { seq: number; plan: SessionPlan } | null {
    if (!generation.trim()) throw new TypeError('Feed generation is required');
    for (const row of selectFeedCandidates.all(day) as { seq: number; data: string }[]) {
      const plan = JSON.parse(row.data) as SessionPlan;
      const provenance = plan.marketProvenance;
      if (provenance?.source === 'tiingo' && provenance.generation === generation && Array.isArray(provenance.datasets) &&
          (Object.keys(TIINGO_PRODUCTS) as FeedDataset[]).every(dataset => provenance.datasets.includes(dataset) && provenance.products?.[dataset] === TIINGO_PRODUCTS[dataset])) return { seq: row.seq, plan };
    }
    return null;
  }

  function plansForDay(day: string): SessionPlan[] {
    return (selectDay.all(day) as { data: string }[]).map(row => JSON.parse(row.data) as SessionPlan);
  }

  function hasScheduledPlan(day: string, market: 'uk' | 'us'): boolean {
    return (countScheduled.get(day, market) as { n: number }).n > 0;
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
    plansForDay,
    hasScheduledPlan,
    escalationsOn,
    admitJevEscalation,
    close: () => db.close(),
  };
}

export type PlannerStore = ReturnType<typeof openPlannerStore>;
export type { PlanTrigger };
