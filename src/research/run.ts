// One weekly research run: hypotheses from the evidence, a template for each, a deterministic
// review, the Validator's answer and a lab trial in the journal. A run is claimed per ISO week before
// any paid call, so a second run that week is refused; it writes the journal and its own run record,
// never the registry: approval stays an operator's signed act.
import { closeSync, mkdirSync, openSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { VenueCostModel } from '../broker/adapter.ts';
import { costLegs } from '../lab/backtest.ts';
import type { Dataset, Manifest } from '../lab/data.ts';
import type { ValidationOptions } from '../lab/gates.ts';
import type { Template } from '../lab/templates.ts';
import { runTrial } from '../lab/trial.ts';
import type { LlmCall, LlmReply } from '../llm/caller.ts';
import type { Route } from '../llm/config.ts';
import { isSubscriptionCli } from '../llm/models.ts';
import { SpendCapError } from '../planner/claude-api.ts';
import type { runBudget } from './budget.ts';
import { numberCitations, sourceLine } from './citations.ts';
import type { Evidence } from './citations.ts';
import { review } from './review.ts';
import type { Hypothesis, Review } from './review.ts';
import {
  ALPHA_ROLE, alphaPrompt, AUTHOR_ROLE, authorPrompt, HYPOTHESES_SCHEMA, parseAuthoredTemplate, parseHypotheses, parseVerdict,
  TEMPLATE_SCHEMA, VALIDATOR_ROLE, validatorPrompt, VERDICT_SCHEMA,
} from './roles.ts';

export class WeeklyRunTakenError extends Error {}
export class ResearchFamilyError extends Error {}
export class ResearchRouteError extends Error {}

// ISO 8601 week, such as 2026-W50: weeks start on Monday and belong to the year of their Thursday.
export function isoWeek(at: Date): string {
  const day = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  const weekday = day.getUTCDay() || 7;
  day.setUTCDate(day.getUTCDate() + 4 - weekday);
  const yearStart = Date.UTC(day.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((day.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return `${day.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

// The Validator must not share a blind spot with either model whose work it judges.
export function checkFamilies(routes: Record<string, Route>): void {
  const validator = routes[VALIDATOR_ROLE];
  for (const role of [ALPHA_ROLE, AUTHOR_ROLE]) {
    if (routes[role].family === validator.family) throw new ResearchFamilyError(`${role} and ${VALIDATOR_ROLE} both use the ${validator.family} family; the Validator must come from another`);
  }
}

// The research run has no subscription CLI (Claude Code, Codex, Grok or Antigravity) in reach, so a
// role routed to one would fail only when called, after the week is claimed and earlier roles are paid.
export function checkProviders(routes: Record<string, Route>): void {
  for (const role of [ALPHA_ROLE, AUTHOR_ROLE, VALIDATOR_ROLE]) {
    if (isSubscriptionCli(routes[role].provider)) throw new ResearchRouteError(`${role} is routed to ${routes[role].provider}, a subscription CLI research runs cannot call; route it to an API provider`);
  }
}

export interface HypothesisOutcome {
  hypothesis: Hypothesis;
  stage: 'author-failed' | 'review-rejected' | 'tested';
  detail: string | null;
  template: Template | null;
  review: Review | null;
  validator: { veto: boolean; reasons: string } | null;
  trial: { seq: number; id: string; verdict: 'PASS' | 'REJECT'; failed: string[]; nTrialsToDate: number } | null;
  sources: string[];
}

export interface RunRecord {
  week: string;
  startedAt: string;
  finishedAt: string | null;
  status: 'running' | 'finished' | 'stopped';
  stopReason: string | null;
  models: Record<string, string>;
  budgetMicros: number;
  chargedMicros: number;
  evidence: Evidence[];
  outcomes: HypothesisOutcome[];
}

export interface ResearchInput {
  call: (spec: LlmCall) => Promise<LlmReply>;
  routes: Record<string, Route>;
  budget: ReturnType<typeof runBudget>;
  evidence: Evidence[];
  universe: string[];
  dataset: Dataset & { manifest: Manifest };
  venue: string;
  costs: VenueCostModel;
  options: ValidationOptions;
  journalDir: string;
  runsDir: string;
  gitHead: string | null;
  now: () => Date;
}

// Claims the week by creating its record file; the file system refuses a second creation.
function claimWeek(runsDir: string, record: RunRecord): string {
  mkdirSync(runsDir, { recursive: true });
  const file = join(runsDir, `${record.week}.json`);
  let fd: number;
  try { fd = openSync(file, 'wx'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new WeeklyRunTakenError(`A research run already claimed ${record.week}; the next may start on Monday`);
    throw error;
  }
  try { writeSync(fd, `${JSON.stringify(record, null, 2)}\n`); } finally { closeSync(fd); }
  return file;
}

export async function runResearch(input: ResearchInput): Promise<RunRecord> {
  checkFamilies(input.routes);
  checkProviders(input.routes);
  // A market the venue cannot cost would throw at the first trial, after the paid calls before it.
  for (const market of new Set(input.dataset.securities.map(s => s.market))) {
    costLegs(input.costs, market, input.options.notionalCents, input.options.stress, input.options.assumedCosts[market] ?? {});
  }
  const startedAt = input.now();
  const record: RunRecord = {
    week: isoWeek(startedAt), startedAt: startedAt.toISOString(), finishedAt: null, status: 'running', stopReason: null,
    models: Object.fromEntries([ALPHA_ROLE, AUTHOR_ROLE, VALIDATOR_ROLE].map(role => [role, `${input.routes[role].provider}/${input.routes[role].model}`])),
    budgetMicros: input.budget.budgetMicros, chargedMicros: 0, evidence: input.evidence, outcomes: [],
  };
  const file = claimWeek(input.runsDir, record);
  const save = () => { record.chargedMicros = input.budget.chargedMicros(); writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`); };
  const ask = (role: string, name: string, prompt: { system: string; request: string }, outputSchema: Record<string, unknown>) =>
    input.call({ role, name: `research-${name}`, ...prompt, outputSchema });

  try {
    const alpha = await ask(ALPHA_ROLE, 'hypotheses', alphaPrompt(input.evidence, input.universe), HYPOTHESES_SCHEMA);
    let hypotheses: Hypothesis[];
    try { hypotheses = parseHypotheses(alpha.text, input.evidence); } catch (error) {
      record.status = 'stopped';
      record.stopReason = `Alpha Researcher reply refused: ${(error as Error).message}`;
      return record;
    }
    for (const hypothesis of hypotheses) {
      const outcome: HypothesisOutcome = { hypothesis, stage: 'author-failed', detail: null, template: null, review: null, validator: null, trial: null, sources: [] };
      record.outcomes.push(outcome);
      const authored = await ask(AUTHOR_ROLE, 'template', authorPrompt(hypothesis, input.evidence), TEMPLATE_SCHEMA);
      try { outcome.template = parseAuthoredTemplate(authored.text, input.evidence); } catch (error) {
        outcome.detail = (error as Error).message;
        save();
        continue;
      }
      outcome.review = review(hypothesis, outcome.template, input.evidence);
      if (outcome.review.verdict === 'reject') {
        outcome.stage = 'review-rejected';
        outcome.detail = outcome.review.checks.filter(c => c.severity === 'fail').map(c => `${c.id} ${c.detail}`).join('; ');
        save();
        continue;
      }
      const answered = await ask(VALIDATOR_ROLE, 'validate', validatorPrompt(hypothesis, outcome.template, input.evidence), VERDICT_SCHEMA);
      // An unreadable or uncited answer counts as a veto: the Validator's silence is not consent.
      let verdict: { veto: boolean; reasons: string; cited: string[] };
      try { verdict = parseVerdict(answered.text, input.evidence); } catch (error) { verdict = { veto: true, reasons: `Validator reply refused: ${(error as Error).message}`, cited: [] }; }
      const numbered = numberCitations([hypothesis.thesis, outcome.template.description, verdict.reasons], input.evidence);
      outcome.sources = numbered.sources.map(sourceLine);
      outcome.validator = { veto: verdict.veto, reasons: verdict.reasons };
      const { stored } = runTrial({
        journalDir: input.journalDir, template: outcome.template, dataset: input.dataset, venue: input.venue, costs: input.costs, options: input.options,
        author: `research ${record.week}: ${record.models[AUTHOR_ROLE]}`, gitHead: input.gitHead, now: input.now, veto: verdict.veto,
        research: {
          week: record.week, models: record.models, hypothesis: { title: hypothesis.title, thesis: numbered.texts[0], invalidation: hypothesis.invalidation },
          sources: outcome.sources, review: outcome.review.checks, validator: { verdict: verdict.veto ? 'veto' : 'no-objection', reasons: numbered.texts[2] },
        },
      });
      outcome.stage = 'tested';
      outcome.trial = { seq: stored.record.seq, id: stored.record.id, verdict: stored.record.verdict, failed: stored.record.failed as string[], nTrialsToDate: stored.record.n_trials_to_date };
      save();
    }
    record.status = 'finished';
  } catch (error) {
    if (!(error instanceof SpendCapError)) {
      record.status = 'stopped';
      record.stopReason = (error as Error).message;
      throw error;
    }
    record.status = 'stopped';
    record.stopReason = error.message;
  } finally {
    record.finishedAt = input.now().toISOString();
    save();
  }
  return record;
}
