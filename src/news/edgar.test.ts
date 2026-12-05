// Intent: the approved market data part - US filings come from SEC EDGAR submissions with no key,
// at most 10 requests a second and a generic User-Agent with no personal details. The fixture is
// SEC's live answer for Apple (CIK 320193) read on 5 Dec 2026, cut to its six newest filings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createEdgar, parseSubmissions, SEC_USER_AGENT } from './edgar.ts';
import { manualClock } from '../broker/test-request.ts';

const apple = JSON.parse(readFileSync(new URL('../fixtures/edgar-aapl-submissions.json', import.meta.url), 'utf8'));
const AAPL = { symbol: 'AAPL', cik: 320193 };

test('Spec filings: each recent filing since the given day keeps its form, times and link', () => {
  const filings = parseSubmissions(apple, AAPL, '2026-11-25');
  assert.deepEqual(filings.map(filing => filing.accession), ['0001140361-26-046868', '0001140361-26-046128', '0001950047-26-011560', '0001140361-26-045775', '0001950047-26-011519']);
  assert.deepEqual(filings[0], {
    accession: '0001140361-26-046868', cik: 320193, symbol: 'AAPL', form: '4', filedOn: '2026-12-03', acceptedAt: '2026-12-03T23:35:15.000Z',
    description: 'FORM 4', url: 'https://www.sec.gov/Archives/edgar/data/320193/000114036126046868/xslF345X06/form4.xml',
  });
  assert.equal(filings[2].description, null);
});

test('Spec filings: an answer for another company is refused', () => {
  assert.throws(() => parseSubmissions(apple, { symbol: 'MSFT', cik: 789019 }, '2026-11-01'), /another company/);
});

test('Spec filings: the request goes to data.sec.gov with the generic User-Agent and no key', async () => {
  const sent: { url: URL; headers: Record<string, string> }[] = [];
  const edgar = createEdgar({ getJson: async (url, headers) => { sent.push({ url, headers }); return apple; } });
  await edgar.recentFilings(AAPL, new Date('2026-12-01T00:00:00Z'));
  assert.equal(sent[0].url.href, 'https://data.sec.gov/submissions/CIK0000320193.json');
  assert.deepEqual(sent[0].headers, { 'user-agent': 'agent-trader/0.1 (personal research tool)' });
  assert.doesNotMatch(SEC_USER_AGENT, /@/);
});

// Formal verification (bounded check): the SEC allows at most 10 requests a second. Every way of
// spreading 12 requests over 5 arrival times (0, 200, 600, 990 and 1500 ms) - 1,820 cases - runs
// through the real EDGAR client on a clock moved 10 ms at a time, and no rolling second may hold
// more than 10 starts.
test('Formal SEC limit: no rolling second ever holds more than 10 request starts', async () => {
  const ARRIVALS = [0, 200, 600, 990, 1500];
  const STEP_MS = 10;
  const TOTAL = 12;
  let cases = 0;
  async function check(counts: number[]) {
    const clock = manualClock();
    const starts: number[] = [];
    const edgar = createEdgar({ clock, getJson: async () => { starts.push(clock.now()); return apple; } });
    const pending: Promise<unknown>[] = [];
    for (let slot = 0; slot < ARRIVALS.length; slot++) {
      while (clock.now() < ARRIVALS[slot]) { clock.advance(STEP_MS); await new Promise(resolve => setImmediate(resolve)); }
      for (let n = 0; n < counts[slot]; n++) pending.push(edgar.recentFilings(AAPL, new Date('2026-12-01T00:00:00Z')));
      await new Promise(resolve => setImmediate(resolve));
    }
    while (starts.length < TOTAL) { clock.advance(STEP_MS); await new Promise(resolve => setImmediate(resolve)); }
    await Promise.all(pending);
    for (const start of starts) {
      const inWindow = starts.filter(other => other >= start && other < start + 1000).length;
      assert.ok(inWindow <= 10, `counts ${counts.join(',')}: ${inWindow} starts in the second from ${start}`);
    }
    cases++;
  }
  async function spread(slot: number, left: number, counts: number[]) {
    if (slot === ARRIVALS.length - 1) { await check([...counts, left]); return; }
    for (let n = 0; n <= left; n++) await spread(slot + 1, left - n, [...counts, n]);
  }
  await spread(0, TOTAL, []);
  assert.equal(cases, 1820);
});
