// Intent: the approved Phase 3 scope - an offline validation checklist adapted from the MIT-licensed
// edge-strategy-reviewer runs before any backtest, so a hypothesis that cannot be tested well never
// spends a trial.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTemplate } from '../lab/templates.ts';
import type { Evidence } from './citations.ts';
import { review } from './review.ts';

const EVIDENCE: Evidence[] = [
  { id: 'e1', kind: 'dataset', symbol: null, asOf: '2026-12-03', source: 'Lab dataset', summary: '2 stocks', ref: 'dataset 3f2a91c07b44' },
  { id: 'e2', kind: 'form4-cluster', symbol: 'CBKM', asOf: '2025-12-24', source: 'SEC EDGAR Form 4', summary: '7 insiders bought US$50,490 of stock in the open market from 2025-12-05 to 2025-12-24', ref: 'https://www.sec.gov/Archives/edgar/data/1006830/000143774925037044/' },
];
const HYPOTHESIS = {
  title: 'Insider cluster breakout',
  thesis: 'When several insiders buy in the open market within two weeks, the stock tends to break out above its recent range [e2].',
  kind: 'breakout' as const,
  invalidation: 'Breakouts after insider clusters fail as often as breakouts without them over two years.',
};
const BREAKOUT = { id: 'insider-breakout', kind: 'breakout', description: 'Breakouts after insider buying keep going [e2]',
  params: { atrPeriod: 14, stopAtr: 1.5, targetAtr: 3, maxHoldBars: 20, cooldownLosses: 3, cooldownBars: 10, lookback: 20, trendPeriod: 200 }, grid: { lookback: [20, 55], stopAtr: [1.5, 2] } };

test('Spec research review: a cited, trend-filtered breakout with targets two stops away earns a backtest', () => {
  const result = review(HYPOTHESIS, parseTemplate(BREAKOUT), EVIDENCE);
  assert.equal(result.verdict, 'test');
  assert.deepEqual(result.checks.map(c => [c.id, c.severity]), [['C1', 'pass'], ['C2', 'pass'], ['C3', 'pass'], ['C4', 'pass'], ['C5', 'pass'], ['C6', 'pass']]);
  assert.equal(result.checks[3].detail, 'every target is at least 1.50 stops away');
});

test('Spec research review: an uncited thesis, a target inside the stop or four varied settings is sent back', () => {
  const uncited = review({ ...HYPOTHESIS, thesis: 'When several insiders buy in the open market within two weeks, the stock tends to break out.' }, parseTemplate(BREAKOUT), EVIDENCE);
  assert.deepEqual([uncited.verdict, uncited.checks[0].severity, uncited.checks[0].detail], ['reject', 'fail', 'The thesis cites no evidence']);
  const tight = review(HYPOTHESIS, parseTemplate({ ...BREAKOUT, params: { ...BREAKOUT.params, targetAtr: 1.5 } }), EVIDENCE);
  assert.deepEqual([tight.verdict, tight.checks[3].detail], ['reject', "a combination's target is 0.75 stops away, nearer than its stop"]);
  const wide = review(HYPOTHESIS, parseTemplate({ ...BREAKOUT, grid: { lookback: [20, 55], stopAtr: [1, 1.5], targetAtr: [3, 4], maxHoldBars: [10, 20] } }), EVIDENCE);
  assert.deepEqual([wide.verdict, wide.checks[2].detail], ['reject', 'varies 4 settings, more than 3']);
  const mismatch = review({ ...HYPOTHESIS, kind: 'pullback' }, parseTemplate(BREAKOUT), EVIDENCE);
  assert.deepEqual([mismatch.verdict, mismatch.checks[1].severity], ['reject', 'fail']);
});

test('Spec research review: no trend filter and a short invalidation are warnings, not refusals', () => {
  const result = review({ ...HYPOTHESIS, invalidation: 'Clusters stop working.' }, parseTemplate({ ...BREAKOUT, params: { ...BREAKOUT.params, trendPeriod: 0 } }), EVIDENCE);
  assert.equal(result.verdict, 'test');
  assert.deepEqual(result.checks.filter(c => c.severity === 'warn').map(c => c.id), ['C5', 'C6']);
});
