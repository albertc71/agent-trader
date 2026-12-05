// Intent: the approved market data part's provider rules for the market poll command - SEC EDGAR is
// read with no key, the broker-only run never looks up the Finnhub key or calls a news feed, and a
// Finnhub key that cannot be read stops only the US news reads. Each provider is reached only through
// its factory, so a factory not called is a provider not opened.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseProviders, FINNHUB_KEY_FAILED, runMarketPoll } from './providers.ts';
import type { ProviderFactories } from './providers.ts';
import { openMarketStore } from './store.ts';
import type { FilingInput } from './store.ts';
import { parseCompanyNews } from '../news/finnhub.ts';
import type { WatchedStock } from '../watchlist.ts';

const STOCKS: WatchedStock[] = [{ symbol: 'AAPL', market: 'US', cik: 320193 }, { symbol: 'VOD.L', market: 'UK' }];
// One of AAPL's SEC filings as EDGAR listed it on 4 Dec 2026.
const FORM_4: FilingInput = { accession: '0001140361-26-046868', cik: 320193, symbol: 'AAPL', form: '4', filedOn: '2026-12-03',
  acceptedAt: '2026-12-03T23:35:15.000Z', description: null, url: 'https://www.sec.gov/Archives/edgar/data/320193/000114036126046868/0001140361-26-046868-index.htm' };
// Finnhub's company-news reference example, as parsed.
const [STORY] = parseCompanyNews([{ category: 'company news', datetime: 1796443200, headline: 'More sops needed to boost economic growth: Fitch',
  id: 25286, image: '', related: 'AAPL', source: 'The Economic Times', summary: 'Fitch says more measures are needed to support growth.',
  url: 'https://economictimes.indiatimes.com/news/economy/policy/more-sops-needed-to-boost-economic-growth-fitch/articleshow/71321308.cms' }]);

// Factories that record which were called; any not named in allowed fails the test when called.
function factories(allowed: (keyof ProviderFactories)[], key: () => string | null = () => 'example-finnhub-key') {
  const called: string[] = [];
  const guard = <T>(name: keyof ProviderFactories, make: () => T) => { called.push(name); if (!allowed.includes(name)) throw new Error(`${name} opened`); return make(); };
  const make: ProviderFactories = {
    finnhubKey: () => guard('finnhubKey', key),
    broker: () => guard('broker', () => ({
      search: async () => { called.push('etoro request'); return []; },
      rates: async () => { called.push('etoro request'); return []; },
      candles: async () => { called.push('etoro request'); return { bars: [], rejected: 0 }; },
    })),
    finnhub: () => guard('finnhub', () => ({ companyNews: async (symbol: string) => { called.push(`finnhub ${symbol}`); return [STORY]; } })),
    edgar: () => guard('edgar', () => ({ recentFilings: async (stock: { symbol: string }) => { called.push(`sec ${stock.symbol}`); return [FORM_4]; } })),
  };
  return { make, called };
}

test('Spec providers: broker-only opens eToro alone and never looks up the Finnhub key', () => {
  const { make, called } = factories(['broker']);
  const said: string[] = [];
  const providers = chooseProviders('broker-only', make, line => said.push(line));
  assert.deepEqual([providers.broker !== null, providers.finnhub, providers.edgar], [true, null, null]);
  assert.deepEqual(called, ['broker']);
  assert.deepEqual(said, []);
});

test('Spec providers: sec-only reads one round of filings with no key read and no eToro request', async () => {
  const { make, called } = factories(['edgar']);
  const store = openMarketStore(':memory:');
  try {
    await runMarketPoll({ mode: 'sec-only', minutes: 5, make, store, stocks: STOCKS, say: () => {} });
    assert.deepEqual(called, ['edgar', 'sec AAPL']);
    assert.equal(store.counts().filings, 1);
  } finally { store.close(); }
});

test('Spec providers: news-only reads Finnhub once a run, and a second run names the same story as seen again', async () => {
  const { make, called } = factories(['finnhubKey', 'finnhub']);
  const store = openMarketStore(':memory:');
  try {
    for (let run = 0; run < 2; run++) await runMarketPoll({ mode: 'news-only', minutes: 5, make, store, stocks: STOCKS, say: () => {} });
    assert.deepEqual(called, ['finnhubKey', 'finnhub', 'finnhub AAPL', 'finnhubKey', 'finnhub', 'finnhub AAPL']);
    const details = (store.db.prepare("SELECT detail FROM fetch_log WHERE source = 'store' ORDER BY seq").all() as { detail: string }[]).map(row => row.detail);
    assert.deepEqual(details, ['1 new (feed ids 25286), 0 seen again, of 1 read', '0 new, 1 seen again (feed ids 25286), of 1 read']);
    assert.equal(store.counts().news_items, 1);
  } finally { store.close(); }
});

test('Spec providers: a Finnhub key lookup that throws leaves eToro and SEC open and says one fixed line', () => {
  const secret = 'Credential Manager entry agent-trader/finnhub-api-key: access denied';
  const { make, called } = factories(['finnhubKey', 'broker', 'edgar'], () => { throw new Error(secret); });
  const said: string[] = [];
  const providers = chooseProviders('all', make, line => said.push(line));
  assert.deepEqual([providers.broker !== null, providers.finnhub, providers.edgar !== null], [true, null, true]);
  assert.deepEqual(called, ['finnhubKey', 'broker', 'edgar']);
  assert.deepEqual(said, [FINNHUB_KEY_FAILED]);
});
