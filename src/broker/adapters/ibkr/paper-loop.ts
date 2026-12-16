import { runSessionPlan } from '../../../planner/agents.ts';
import { createIbkrLoop } from './loop.ts';
import type { IbkrPaperLoopOptions } from './loop.ts';
import { IBKR_PAPER_DEFAULTS } from './paper-engine.ts';
import { createPaperSession } from './paper-session.ts';

export { createIbkrLoopBroker } from './loop.ts';

export function createIbkrPaperLoop(options: IbkrPaperLoopOptions) {
  return createIbkrLoop({ ...options, runPlanner: options.runPlanner ?? runSessionPlan },
    { owner: IBKR_PAPER_DEFAULTS.owner, session: createPaperSession(options.account) });
}
