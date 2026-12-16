import type { SessionPlan } from './schema.ts';

const feedPlans = new WeakSet<object>();
export const markFeedPlan = (plan: SessionPlan): void => { feedPlans.add(plan); };
export function isFeedPlan(plan: unknown): plan is SessionPlan {
  return !!plan && typeof plan === 'object' && feedPlans.has(plan);
}
