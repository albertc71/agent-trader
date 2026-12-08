// A deterministic review of a hypothesis and its template before any backtest, adapted from the
// edge-strategy-reviewer criteria in tradermonty/claude-trading-skills (MIT). A failed check sends
// the hypothesis back before it sees the data, so it costs no trial; warnings are kept with it.
// The lab's gates still decide every verdict: passing review only earns a backtest.
import { checkCitations, CitationError } from './citations.ts';
import type { Evidence } from './citations.ts';
import { combinations } from '../lab/templates.ts';
import type { Template, TemplateKind } from '../lab/templates.ts';

export interface Hypothesis {
  title: string;
  // Why the edge should exist, citing the evidence behind each claim.
  thesis: string;
  kind: TemplateKind;
  // What observation would show the edge is gone.
  invalidation: string;
}

export interface Check {
  id: string;
  name: string;
  severity: 'pass' | 'warn' | 'fail';
  detail: string;
}

export interface Review {
  verdict: 'test' | 'reject';
  checks: Check[];
}

const words = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;
// Most a template may vary at once: each varied setting multiplies the combinations the permutation
// tests rerun and the ways the search can fit noise.
export const MAX_VARIED_SETTINGS = 3;
// Reward over risk: a target nearer than 1.5 stops needs a win rate the costs rarely leave.
export const MIN_REWARD_RISK = 1.5;

export function review(hypothesis: Hypothesis, template: Template, evidence: readonly Evidence[]): Review {
  const checks: Check[] = [];
  const add = (id: string, name: string, severity: Check['severity'], detail: string) => checks.push({ id, name, severity, detail });

  try {
    const ids = checkCitations(hypothesis.thesis, evidence, 'The thesis');
    const signals = ids.filter(id => evidence.find(e => e.id === id)?.kind !== 'dataset');
    if (words(hypothesis.thesis) < 12) add('C1', 'Edge plausibility', 'fail', 'the thesis is under 12 words, too short to name a cause');
    else if (signals.length === 0) add('C1', 'Edge plausibility', 'warn', 'the thesis cites only the dataset, no event or earlier trial');
    else add('C1', 'Edge plausibility', 'pass', `cites ${ids.join(', ')}`);
  } catch (error) {
    if (!(error instanceof CitationError)) throw error;
    add('C1', 'Edge plausibility', 'fail', error.message);
  }

  if (template.kind !== hypothesis.kind) add('C2', 'Template matches hypothesis', 'fail', `the hypothesis is ${hypothesis.kind} but the template is ${template.kind}`);
  else add('C2', 'Template matches hypothesis', 'pass', template.kind);

  const varied = Object.keys(template.grid);
  const precise = Object.entries({ ...template.params, ...Object.fromEntries(varied.map(k => [k, template.grid[k]])) })
    .filter(([, v]) => [v].flat().some(n => Math.abs(n * 100 - Math.round(n * 100)) > 1e-9)).map(([k]) => k);
  if (varied.length > MAX_VARIED_SETTINGS) add('C3', 'Overfitting risk', 'fail', `varies ${varied.length} settings, more than ${MAX_VARIED_SETTINGS}`);
  else if (precise.length > 0) add('C3', 'Overfitting risk', 'warn', `settings with more than two decimals: ${precise.join(', ')}`);
  else add('C3', 'Overfitting risk', 'pass', `varies ${varied.length} settings`);

  const ratios = combinations(template).map(c => c.targetAtr / c.stopAtr);
  const worst = Math.min(...ratios);
  if (worst < 1) add('C4', 'Exit calibration', 'fail', `a combination's target is ${worst.toFixed(2)} stops away, nearer than its stop`);
  else if (worst < MIN_REWARD_RISK) add('C4', 'Exit calibration', 'warn', `a combination's target is ${worst.toFixed(2)} stops away, under ${MIN_REWARD_RISK}`);
  else add('C4', 'Exit calibration', 'pass', `every target is at least ${worst.toFixed(2)} stops away`);

  const trendAware = template.kind === 'regime' || combinations(template).every(c => (c.trendPeriod ?? 0) > 0);
  add('C5', 'Regime dependency', trendAware ? 'pass' : 'warn', trendAware ? 'filters by trend or regime' : 'no trend filter in some combination, so one regime may carry the result');

  const invalidation = words(hypothesis.invalidation);
  add('C6', 'Invalidation', invalidation === 0 ? 'fail' : invalidation < 8 ? 'warn' : 'pass', invalidation === 0 ? 'no observation would show the edge is gone' : `${invalidation} words`);

  return { verdict: checks.some(c => c.severity === 'fail') ? 'reject' : 'test', checks };
}
