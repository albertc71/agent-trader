import { runSessionPlan } from '../planner/agents.ts';
import { createTradingService } from './service.ts';
import type { TradingServiceOptions } from './service.ts';

export function createModelTradingService(options: TradingServiceOptions) {
  return createTradingService({ ...options, runPlanner: options.runPlanner ?? runSessionPlan });
}
