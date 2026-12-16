import { createHash } from 'node:crypto';
import { REGULAR_SESSION, tradingHours } from '../market/calendar.ts';
import { localTime } from '../market/indicators.ts';
import { londonDate } from '../risk/store.ts';
import type { SessionPlan } from '../planner/schema.ts';
import type { PlannerStore } from '../planner/store.ts';
import type { RealStore } from './store.ts';

export type PlanMarket = SessionPlan['market'];
export interface LivePlanReview {
  id: string;
  status: 'pending' | 'approved' | 'closed';
  deadline: string;
}

type PlanEntry = NonNullable<ReturnType<PlannerStore['latestPlanEntry']>>;

function sessionTime(market: PlanMarket, now: Date, day: string) {
  const exchange = market === 'uk' ? 'UK' : 'US';
  const hours = tradingHours(exchange, day);
  if (!hours || !Number.isFinite(now.getTime())) return null;
  const local = localTime(now, REGULAR_SESSION[exchange].zone);
  if (local.date !== day) return null;
  const deadline = `${String(Math.floor(hours.open / 60)).padStart(2, '0')}:${String(hours.open % 60).padStart(2, '0')} ${exchange === 'UK' ? 'London' : 'New York'}`;
  return { deadline, beforeOpen: local.minute < hours.open, open: local.minute >= hours.open && local.minute < hours.close };
}

export function beforeLiveSession(market: PlanMarket, now: Date): boolean {
  return Number.isFinite(now.getTime()) && sessionTime(market, now, londonDate(now))?.beforeOpen === true;
}

// The record names the exact plan shown, not just the next row or a reusable market/day flag.
function identity(entry: PlanEntry): string {
  return createHash('sha256').update(JSON.stringify([entry.seq, entry.plan])).digest('hex');
}

export function livePlanGate(plans: Pick<PlannerStore, 'latestPlanEntry'>, store: Pick<RealStore, 'getState' | 'setState'>, now: () => Date) {
  function read(market: PlanMarket, at: Date) {
    if ((market !== 'uk' && market !== 'us') || !Number.isFinite(at.getTime())) return null;
    const day = londonDate(at);
    const session = sessionTime(market, at, day);
    if (!session) return null;
    const entry = plans.latestPlanEntry(day, market);
    if (!entry) return null;
    const { plan } = entry;
    if (plan.market !== market || plan.date !== day || plan.mode !== 'providers' || plan.fallbackFrom || !plan.liveCodexDraft || plan.marketProvenance) return null;
    const drafted = new Date(plan.generatedAt);
    if (!(drafted.getTime() <= at.getTime()) || londonDate(drafted) !== day || !beforeLiveSession(market, drafted)) return null;
    const id = identity(entry);
    const key = `plan.approval.${market}`;
    const raw = store.getState(key);
    const record: unknown = raw === null ? null : JSON.parse(raw);
    let approved = false;
    if (typeof record === 'object' && record !== null && 'id' in record && 'at' in record && record.id === id && typeof record.at === 'string') {
      const approvedAt = new Date(record.at);
      approved = approvedAt.getTime() >= drafted.getTime() && approvedAt.getTime() <= at.getTime() && londonDate(approvedAt) === day && beforeLiveSession(market, approvedAt);
    }
    return { entry, id, approved, key, session };
  }

  function review(market: PlanMarket): { seq: number; plan: SessionPlan; review: LivePlanReview } | null {
    try {
      const current = read(market, now());
      if (!current) return null;
      return { seq: current.entry.seq, plan: current.entry.plan, review: { id: current.id, deadline: current.session.deadline,
        status: current.approved ? 'approved' : current.session.beforeOpen ? 'pending' : 'closed' } };
    } catch { return null; }
  }

  function approve(market: PlanMarket, id: string): boolean {
    try {
      const at = now();
      const current = read(market, at);
      if (!current || current.id !== id || !current.session.beforeOpen) return false;
      if (!current.approved) store.setState(current.key, JSON.stringify({ id, at: at.toISOString() }));
      return true;
    } catch { return false; }
  }

  function permits(market: PlanMarket, id: string, symbol: string): boolean {
    try {
      const current = read(market, now());
      return Boolean(current?.approved && current.id === id && current.session.open && Object.hasOwn(current.entry.plan.stocks, symbol));
    } catch { return false; }
  }

  return { review, approve, permits };
}
