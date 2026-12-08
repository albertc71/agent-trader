// Intent: the approved Phase 3 scope - research answers carry evidence-ID citations modeled on
// TradingAgents' citation contract, and an answer citing a source it was not shown is refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkCitations, CitationError, citedIds, numberCitations, sourceLine } from './citations.ts';
import type { Evidence } from './citations.ts';

const EVIDENCE: Evidence[] = [
  { id: 'e1', kind: 'dataset', symbol: null, asOf: '2026-12-03', source: 'Lab dataset', summary: '2 stocks (0 delisted) of daily bars from 2026-09-11 to 2026-12-03, survivors only', ref: 'dataset 3f2a91c07b44' },
  { id: 'e2', kind: 'form4-cluster', symbol: 'CBKM', asOf: '2025-12-24', source: 'SEC EDGAR Form 4', summary: '7 insiders bought US$50,490 of stock in the open market from 2025-12-05 to 2025-12-24', ref: 'https://www.sec.gov/Archives/edgar/data/1006830/000143774925037044/' },
  { id: 'e3', kind: '8-k', symbol: 'NVDA', asOf: '2026-11-17', source: 'SEC EDGAR 8-K', summary: 'items 2.02 Results of operations and financial condition; 9.01 Financial statements and exhibits', ref: 'https://www.sec.gov/Archives/edgar/data/1045810/000104581026000088/nvda-20261117.htm' },
];

test('Spec citations: ids are read in first-appearance order from single and grouped brackets', () => {
  assert.deepEqual(citedIds('Insiders kept buying [e2]; results beat [e3, e2] and [e1;e3].'), ['e2', 'e3', 'e1']);
  assert.deepEqual(citedIds('No brackets e2, a word [see e2], an upper-case [E2].'), []);
});

test('Spec citations: cited ids become numbers by first appearance across texts, with one source line each', () => {
  const { texts, sources } = numberCitations(['Cluster buying precedes drift [e2].', 'Results confirm it [e3, e2].'], EVIDENCE);
  assert.deepEqual(texts, ['Cluster buying precedes drift [1].', 'Results confirm it [2, 1].']);
  assert.deepEqual(sources.map(sourceLine), [
    '[1] SEC EDGAR Form 4, CBKM, as of 2025-12-24: 7 insiders bought US$50,490 of stock in the open market from 2025-12-05 to 2025-12-24 (https://www.sec.gov/Archives/edgar/data/1006830/000143774925037044/)',
    '[2] SEC EDGAR 8-K, NVDA, as of 2026-11-17: items 2.02 Results of operations and financial condition; 9.01 Financial statements and exhibits (https://www.sec.gov/Archives/edgar/data/1045810/000104581026000088/nvda-20261117.htm)',
  ]);
});

// Formal verification (bounded check): "A research answer is accepted only when it cites at least
// one id and every id it cites is in the evidence it was shown." Evidence e1 to e3; every text of up
// to two brackets, each holding one or two ids from e1, e2, e3, e4, e0 and e10 - 1,807 texts - runs
// through checkCitations, and the expected answer comes from the ids the case put in.
test('Formal citations: an answer is accepted exactly when it cites only ids it was shown, and at least one', () => {
  const TOKENS = ['e1', 'e2', 'e3', 'e4', 'e0', 'e10'];
  const SHOWN = new Set(['e1', 'e2', 'e3']);
  const groups: string[][] = [...TOKENS.map(t => [t]), ...TOKENS.flatMap(a => TOKENS.map(b => [a, b]))];
  const cases: string[][][] = [[], ...groups.map(g => [g]), ...groups.flatMap(a => groups.map(b => [a, b]))];
  for (const brackets of cases) {
    const text = `Claim one ${brackets.map(g => `[${g.join(', ')}]`).join(' and claim two ')}.`;
    const ids = brackets.flat();
    const accepted = ids.length > 0 && ids.every(id => SHOWN.has(id));
    if (accepted) assert.deepEqual(checkCitations(text, EVIDENCE, 'Case'), [...new Set(ids)], text);
    else assert.throws(() => checkCitations(text, EVIDENCE, 'Case'), CitationError, text);
  }
  assert.equal(cases.length, 1807);
});
