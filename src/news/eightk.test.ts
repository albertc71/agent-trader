// Intent: the approved Phase 3 scope - structured 8-K event signals. The fixture is SEC's live
// submissions answer for NVIDIA (CIK 1045810) read on 7 Dec 2026, cut to its 24 newest 8-K and
// Form 4 filings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { itemsOf, parseEightKs } from './eightk.ts';

const nvidia = JSON.parse(readFileSync(new URL('../fixtures/edgar-nvda-submissions.json', import.meta.url), 'utf8'));
const NVDA = { symbol: 'NVDA', cik: 1045810 };

test('Spec 8-K: each 8-K keeps its declared items, their names and its event categories', () => {
  const events = parseEightKs(nvidia, NVDA, '2026-08-01');
  assert.deepEqual(events.map(e => [e.filedOn, e.items.map(i => i.code).join(',')]), [
    ['2026-11-23', '5.02,9.01'], ['2026-11-17', '2.02,9.01'], ['2026-11-12', '5.02,9.01'], ['2026-09-03', '8.01'], ['2026-08-26', '2.02,9.01'], ['2026-08-17', '1.01,2.03,7.01'],
  ]);
  assert.deepEqual(events[1], {
    accession: '0001045810-26-000088', cik: 1045810, symbol: 'NVDA', form: '8-K', filedOn: '2026-11-17', reportDate: '2026-11-17', acceptedAt: '2026-11-17T21:20:51.000Z',
    items: [{ code: '2.02', name: 'Results of operations and financial condition', category: 'results' }, { code: '9.01', name: 'Financial statements and exhibits', category: 'exhibits' }],
    categories: ['results'],
    url: 'https://www.sec.gov/Archives/edgar/data/1045810/000104581026000088/nvda-20261117.htm',
  });
  assert.deepEqual(events[5].categories, ['agreement', 'financing', 'disclosure']);
});

test('Spec 8-K: an item number not in the table is kept as unknown', () => {
  assert.deepEqual(itemsOf('2.02, 9.99'), [
    { code: '2.02', name: 'Results of operations and financial condition', category: 'results' },
    { code: '9.99', name: 'Item not in the 8-K form as known here', category: 'unknown' },
  ]);
});

test('Spec 8-K: an answer for another company or with mismatched lists is refused', () => {
  assert.throws(() => parseEightKs(nvidia, { symbol: 'AAPL', cik: 320193 }, '2026-01-01'), /another company/);
  const broken = structuredClone(nvidia);
  broken.filings.recent.items.pop();
  assert.throws(() => parseEightKs(broken, NVDA, '2026-01-01'), /Incomplete/);
});
