// One backtest trial from template to journal record, shared by the lab command and the research
// plane so both write the same record and both count toward n_trials_to_date.
import type { VenueCostModel } from '../broker/adapter.ts';
import { costLegs } from './backtest.ts';
import type { Dataset, Manifest } from './data.ts';
import { validate } from './gates.ts';
import type { Validation, ValidationOptions } from './gates.ts';
import { appendTrial } from './journal.ts';
import type { Appended } from './journal.ts';
import type { Template } from './templates.ts';

export interface TrialInput {
  journalDir: string;
  template: Template;
  dataset: Dataset & { manifest: Manifest };
  venue: string;
  costs: VenueCostModel;
  options: ValidationOptions;
  author: string;
  gitHead: string | null;
  now: () => Date;
  // What the research plane adds, kept under its own field: the hypothesis's cited evidence, the
  // models that wrote it and the Validator's answer.
  research?: Record<string, unknown>;
  // A Validator veto turns a gate pass into REJECT; nothing can turn a gate failure into PASS.
  veto?: boolean;
}

export function runTrial(input: TrialInput): Appended & { result: Validation } {
  const { template, dataset, options, venue, costs } = input;
  let result: Validation | null = null;
  const appended = appendTrial(input.journalDir, (prior) => {
    result = validate(dataset.securities, template, costs, options, prior);
    return {
      combinations: result.combinations, combination_daily_sharpes: result.combinationDailySharpes, verdict: result.pass && !input.veto ? 'PASS' : 'REJECT',
      ts: input.now().toISOString(), author: input.author, hypothesis: template.description, template, chosen: result.chosen,
      failed: input.veto ? [...result.failed, 'validator-veto'] : result.failed, gates: result.gates, info: result.info, trades: result.trades, in_sample_end: result.inSampleEnd,
      data: { digest: dataset.digest, firstDate: dataset.manifest.firstDate, lastDate: dataset.manifest.lastDate, stocks: dataset.securities.length,
        delisted: dataset.securities.filter(s => s.delisted).length, survivorshipFree: dataset.manifest.survivorshipFree },
      costs: { venue, stress: options.stress, notionalCents: options.notionalCents, assumed: options.assumedCosts,
        legs: Object.fromEntries([...new Set(dataset.securities.map(s => s.market))].map(market => [market, costLegs(costs, market, options.notionalCents, options.stress, options.assumedCosts[market] ?? {})])) },
      options: { seed: options.seed, inSamplePermutations: options.inSamplePermutations, walkForwardPermutations: options.walkForwardPermutations, trainBars: options.trainBars, stepBars: options.stepBars },
      git_head: input.gitHead,
      ...(input.research ? { research: input.research } : {}),
      returns: { dates: result.dates, values: result.returns },
    };
  });
  return { ...appended, result: result! };
}
