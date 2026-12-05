// Intent: the approved market data part - US news from Finnhub company-news on the free tier, with
// the key kept out of addresses and logs, and each feed reaching only its own host. The news item is
// Finnhub's own company-news reference example.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFinnhub, parseCompanyNews } from './finnhub.ts';
import { createJsonGetter, FeedStatusError } from './http.ts';
import { manualClock, scriptedRequest } from '../broker/test-request.ts';

const EXAMPLE = [{ category: 'company news', datetime: 1569550360, headline: 'More sops needed to boost economic growth: Fitch', id: 25286,
  image: 'https://img.etimg.com/thumb/msid-71321314,width-1070,height-580,imgsize-481831,overlay-economictimes/photo.jpg', related: 'AAPL',
  source: 'The Economic Times', summary: 'NEW DELHI | Fitch says more measures are needed to support growth.',
  url: 'https://economictimes.indiatimes.com/news/economy/policy/more-sops-needed-to-boost-economic-growth-fitch/articleshow/71321308.cms' }];

test('Spec Finnhub: a company-news item keeps its id, headline, source, link and publish time in UTC', () => {
  assert.deepEqual(parseCompanyNews(EXAMPLE), [{
    source: 'finnhub', externalId: '25286', headline: 'More sops needed to boost economic growth: Fitch',
    summary: 'NEW DELHI | Fitch says more measures are needed to support growth.', url: EXAMPLE[0].url,
    publisher: 'The Economic Times', publishedAt: '2019-09-27T02:12:40.000Z',
  }]);
  assert.deepEqual(parseCompanyNews([{ ...EXAMPLE[0], headline: ' ' }, { ...EXAMPLE[0], datetime: 0 }]), []);
  assert.throws(() => parseCompanyNews({ error: 'You don\'t have access to this resource.' }), /without a news list/);
});

test('Spec Finnhub: the request names the symbol and days, and the key travels only in its header', async () => {
  const { request, sent } = scriptedRequest(() => ({ status: 200, body: JSON.stringify(EXAMPLE) }));
  const finnhub = createFinnhub({ getJson: createJsonGetter({ hosts: ['finnhub.io'], request }), key: 'example-finnhub-key', clock: manualClock() });
  await finnhub.companyNews('AAPL', new Date('2026-12-04T15:00:00Z'), new Date('2026-12-05T15:00:00Z'));
  assert.equal(sent[0].url.href, 'https://finnhub.io/api/v1/company-news?symbol=AAPL&from=2026-12-04&to=2026-12-05');
  assert.equal(sent[0].headers['x-finnhub-token'], 'example-finnhub-key');
  assert.doesNotMatch(sent[0].url.href, /example-finnhub-key/);
});

test('Spec feeds: a feed reaches only its own host over HTTPS, and a refusal keeps its status', async () => {
  const { request, sent } = scriptedRequest(() => ({ status: 429, body: '{"error":"API limit reached."}' }));
  const getJson = createJsonGetter({ hosts: ['finnhub.io'], request });
  await assert.rejects(getJson(new URL('https://example.org/api/v1/company-news'), { 'x-finnhub-token': 'example-finnhub-key' }), /Host not allowed/);
  await assert.rejects(getJson(new URL('http://finnhub.io/api/v1/company-news'), {}), /Host not allowed/);
  assert.equal(sent.length, 0);
  await assert.rejects(getJson(new URL('https://finnhub.io/api/v1/company-news'), {}), (error: unknown) => error instanceof FeedStatusError && error.status === 429);
});

test('Spec feeds: no answer within the deadline gives up', async () => {
  const { request } = scriptedRequest(() => 'hang');
  await assert.rejects(createJsonGetter({ hosts: ['finnhub.io'], request, deadlineMs: 20 })(new URL('https://finnhub.io/api/v1/company-news'), {}), /deadline/);
});
