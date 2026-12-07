// Intent: the approved market data part - US filings come from SEC EDGAR submissions with no key,
// at most 10 requests a second and a generic User-Agent with no personal details. The fixture is
// SEC's live answer for Apple (CIK 320193) read on 5 Dec 2026, cut to its six newest filings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createEdgar, form4XmlUrl, OtherIssuerForm4Error, parseSubmissions, SEC_HOST, SEC_SUBMISSIONS_MAX_BYTES, SEC_USER_AGENT, SecContactMissingError } from './edgar.ts';
import { createJsonGetter } from './http.ts';
import { manualClock, scriptedRequest } from '../broker/test-request.ts';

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

// Intent: the approved Phase 3 scope - Form 4 XML comes from www.sec.gov/Archives, which refuses the
// generic User-Agent, so it is fetched only with the person's stored contact and only from the
// filing's own folder. The GameStop filing is real (src/fixtures/form4/README.md).
const gmeXml = readFileSync(new URL('../fixtures/form4/0000921895-26-002531.xml', import.meta.url), 'utf8');
const GME_FILING = {
  accession: '0000921895-26-002531', cik: 1326380, symbol: 'GME', form: '4', filedOn: '2026-09-11', acceptedAt: null, description: 'FORM 4',
  url: 'https://www.sec.gov/Archives/edgar/data/1326380/000092189526002531/xslF345X05/form4.xml',
};

test('Spec Form 4 fetch: the raw XML sits beside the rendered view in the filing folder', () => {
  const [appleForm4] = parseSubmissions(apple, AAPL, '2026-12-03');
  assert.equal(form4XmlUrl(appleForm4).href, 'https://www.sec.gov/Archives/edgar/data/320193/000114036126046868/form4.xml');
  assert.throws(() => form4XmlUrl({ ...appleForm4, url: 'https://www.sec.gov/Archives/edgar/data/320193/000000000026000001/form4.xml' }), /own EDGAR folder/);
  assert.throws(() => form4XmlUrl({ ...appleForm4, url: 'https://example.com/Archives/edgar/data/320193/000114036126046868/form4.xml' }), /own EDGAR folder/);
});

test('Spec Form 4 fetch: without a stored contact nothing is requested', async () => {
  let calls = 0;
  const edgar = createEdgar({ getJson: async () => apple, getText: async () => { calls++; return gmeXml; } });
  await assert.rejects(edgar.form4(GME_FILING), SecContactMissingError);
  assert.equal(calls, 0);
});

test('Spec Form 4 fetch: the request carries the contact, and a filing naming another issuer is refused', async () => {
  const sent: { url: URL; headers: Record<string, string> }[] = [];
  const getText = async (url: URL, headers: Record<string, string>) => { sent.push({ url, headers }); return gmeXml; };
  const edgar = createEdgar({ getJson: async () => apple, getText, contactUserAgent: 'Sample Company admin@sample.example' });
  const filing = await edgar.form4(GME_FILING);
  assert.equal(filing.issuer.symbol, 'GME');
  assert.deepEqual(sent, [{ url: new URL('https://www.sec.gov/Archives/edgar/data/1326380/000092189526002531/form4.xml'), headers: { 'user-agent': 'Sample Company admin@sample.example' } }]);
  const wrongFolder = { ...GME_FILING, cik: 320193, url: 'https://www.sec.gov/Archives/edgar/data/320193/000092189526002531/form4.xml' };
  await assert.rejects(edgar.form4(wrongFolder), OtherIssuerForm4Error);
  await assert.rejects(edgar.form4({ ...GME_FILING, form: '8-K' }), /not a Form 4/);
});

// Bug found by the live SEC check on 7 Dec 2026: JPMorgan's submissions answer measured 4.43 MB and
// the feeds' 4 MB limit refused it, so the weekly pull lost every JPMorgan filing.
test('Spec filings: a submissions answer as large as the JPMorgan one is read, though the default feed limit refuses it', async () => {
  const recent = apple.filings.recent as Record<string, unknown[]>;
  const repeated = (copies: number) => JSON.stringify({ ...apple, filings: { recent: Object.fromEntries(Object.entries(recent).map(([key, list]) => [key, Array.from({ length: copies }, () => list).flat()])) } });
  const perCopy = repeated(2).length - repeated(1).length;
  const copies = 1 + Math.ceil((4.43 * 1_048_576 - repeated(1).length) / perCopy);
  const body = repeated(copies);
  const { request } = scriptedRequest(() => ({ status: 200, body }));
  const url = new URL(`https://${SEC_HOST}/submissions/CIK0000320193.json`);
  await assert.rejects(createJsonGetter({ hosts: [SEC_HOST], request })(url, {}), /larger than 4 MB/);
  const read = await createJsonGetter({ hosts: [SEC_HOST], request, maxBytes: SEC_SUBMISSIONS_MAX_BYTES })(url, {});
  assert.equal(parseSubmissions(read, AAPL, '2026-11-25').length, 5 * copies);
});
