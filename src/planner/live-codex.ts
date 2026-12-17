import { randomUUID } from 'node:crypto';
import type { WatchedStock } from '../watchlist.ts';
import { londonDate } from '../risk/store.ts';
import { beforeLiveSession } from '../real/session-plan.ts';
import { PLANNER_ROLES, type PlannerConfig } from './config.ts';
import { codexState, installedCodex, sendWithCodexCli } from './codex-cli.ts';
import type { LlmConfig } from '../llm/config.ts';
import { oneAtATime } from './subscription-clis.ts';
import { emptyUsage, extractJsonObject, parseSessionPlan, sessionPlanJsonSchema } from './schema.ts';
import type { PlanTrigger, SessionPlan } from './schema.ts';

interface DraftOptions {
  config: PlannerConfig;
  perStockPct: number;
  routes?: LlmConfig['roles'];
  signal?: AbortSignal;
  market: SessionPlan['market'];
  trigger: PlanTrigger;
  stocks: readonly Pick<WatchedStock, 'symbol' | 'market'>[];
  now: () => Date;
}

export async function draftLiveCodexPlan({ config, perStockPct, routes, signal, market, trigger, stocks, now }: DraftOptions, cli = {
  installed: installedCodex, state: codexState, send: sendWithCodexCli,
}): Promise<SessionPlan> {
  if (config.mode !== 'providers' || !routes || PLANNER_ROLES.some(role => routes[role]?.provider !== 'codex-cli')) {
    throw new Error('The live session planner only accepts Codex CLI; Claude and other routes are refused');
  }
  const started = now();
  if (!beforeLiveSession(market, started)) throw new Error('The live session plan must be drafted before the exchange opens');
  const symbols = [...new Set(stocks.filter(stock => stock.market === (market === 'uk' ? 'UK' : 'US')).map(stock => stock.symbol))];
  if (!symbols.length || symbols.some(symbol => !/^[A-Z][A-Z0-9.\-]{0,15}$/.test(symbol))) throw new Error('No usable public watchlist for this live session');
  const route = routes.manager;
  const limits = { perStockPct };
  const outputSchema = sessionPlanJsonSchema(symbols, limits);
  const reply = await oneAtATime('codex-cli', signal, async () => {
    if (!beforeLiveSession(market, now())) throw new Error('The live session began while Codex was waiting');
    const program = cli.installed();
    const state = await cli.state(program, signal);
    if (!program || state.state !== 'ready') throw new Error(state.note);
    signal?.throwIfAborted();
    if (!beforeLiveSession(market, now())) throw new Error('The live session began while checking Codex');
    return cli.send(program, {
      model: route.model, effort: route.effort === 'none' ? 'low' : route.effort,
      system: 'Draft conditional limits for a person to review before a stock-market session. Never place or recommend an order. You have no quotes, news, charts or broker data. Do not invent them. Only propose conditions from the supplied schema. positionSharePct is a percentage of the book, zero unless the rating is Buy or Overweight. Use no allocation if evidence is insufficient.',
      request: JSON.stringify({ market, symbols }),
      outputSchema, timeoutMs: config.timeoutMs, maxOutputBytes: config.maxOutputBytes, signal,
    });
  });
  signal?.throwIfAborted();
  const finished = now();
  const date = londonDate(started);
  if (!beforeLiveSession(market, finished) || londonDate(finished) !== date || finished < started) {
    throw new Error('Codex did not finish before the live session began');
  }
  const plan = parseSessionPlan(extractJsonObject(reply.text), { date, market, generatedAt: finished.toISOString(), trigger,
    mode: 'providers', symbols, usage: { ...emptyUsage(), ...reply.usage, calls: 1 } }, limits);
  return { ...plan, liveCodexDraft: randomUUID() };
}
