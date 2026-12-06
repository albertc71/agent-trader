// Intent: formal verification of p4-jev invariants — ticker disagreement resolves to none,
// daily re-plan escalations never exceed 4, and buy policy blocks whenever any condition fails.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createJevScreener } from './client.ts';
import { evaluateBuyPolicy, evaluateNewsPolicy, JEV_POLICY_DEFAULTS } from './policy.ts';
import { openJevStore } from './store.ts';
import { WATCHLIST } from '../watchlist.ts';

function prng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

test('Formal verification (bounded, all 121 forward x reversed pairs of watchlist + none): disagreement always resolves to none', async () => {
  const watchlist = WATCHLIST.map(s => s.symbol);
  const labels = [...watchlist, 'none'];
  for (const forward of labels) {
    for (const reversed of labels) {
      const screener = createJevScreener({
        client: {
          async systemOne(req) {
            return {
              model: req.model ?? 'jev-latest',
              answers: {
                ticker_forward: { type: 'choice', choice: forward, confidence: 0.8, probabilities: {} },
                ticker_reversed: { type: 'choice', choice: reversed, confidence: 0.8, probabilities: {} },
                material: { type: 'noul', noul: 0.5 },
                direction: { type: 'choice', choice: 'neutral', confidence: 0.5, probabilities: {} },
                contradicts: { type: 'noul', noul: 0.1 },
                promo: { type: 'noul', noul: 0.1 },
                escalate: { type: 'noul', noul: 0.1 },
              } as never,
              usage: { input_tokens: 100, output_tokens: 0 },
            };
          },
        },
      });
      const res = await screener.screenNewsItem({
        item: { headline: 'Item', ageMinutes: 5, ageBucket: 'breaking, under 15 minutes old' },
        watchlist,
        theses: { AAPL: 'Thesis' },
      });
      const expected = forward === reversed ? forward : 'none';
      assert.equal(res.ticker, expected);
      assert.equal(res.tickerAgreed, forward === reversed);
    }
  }
});

test('Formal verification (property, seed 20261206, 500 sequences of up to 12 items across London days): escalations per day never exceed 4', () => {
  const rand = prng(20261206);
  const days = ['2026-12-06', '2026-12-07'];

  for (let c = 0; c < 500; c++) {
    const store = openJevStore(':memory:');
    const count = 1 + Math.floor(rand() * 12);
    for (let i = 0; i < count; i++) {
      const day = days[Math.floor(rand() * days.length)];
      const hour = String(Math.floor(rand() * 24)).padStart(2, '0');
      const minute = String(Math.floor(rand() * 60)).padStart(2, '0');
      const escalate = rand();
      const { action } = store.recordNewsScreenAndApplyPolicy({
        result: {
          ticker: 'AAPL',
          tickerForward: 'AAPL',
          tickerReversed: 'AAPL',
          tickerAgreed: true,
          material: rand(),
          direction: 'neutral',
          contradicts: rand(),
          promo: rand(),
          escalate,
          model: 'jev-latest',
          inputTokens: 100,
          outputTokens: 0,
          costMicros: 4,
        },
        headline: `Case ${c}-${i}`,
        at: new Date(`${day}T${hour}:${minute}:00.000Z`),
        isHeld: rand() > 0.5,
      });
      assert.equal(action.allowBuy, false);
      assert.ok(store.escalationsOn(day) <= JEV_POLICY_DEFAULTS.maxEscalationsPerDay);
    }
    store.close();
  }
});

test('Formal verification (property, seed 20261206, 5000 cases): buy policy blocks unless all conditions and 30-minute news check pass', () => {
  const rand = prng(20261206);
  const now = new Date('2026-12-06T15:00:00.000Z');

  for (let c = 0; c < 5000; c++) {
    const chartCondition = rand() > 0.25;
    const entryMatch = rand() < 0.05 ? NaN : rand();
    const invalidated = rand() < 0.05 ? -0.1 : rand();
    const newsCount = Math.floor(rand() * 5);
    const newsItems = Array.from({ length: newsCount }, () => {
      const ageMinutes = Math.floor(rand() * 45);
      return {
        at: new Date(now.getTime() - ageMinutes * 60_000).toISOString(),
        contradicts: rand(),
        promotional: rand(),
      };
    });

    const decision = evaluateBuyPolicy({ chartCondition, entryMatch, invalidated, newsItems, now });
    const hasRecentBlock = newsItems.some(item => {
      const ageMs = now.getTime() - Date.parse(item.at);
      return ageMs <= JEV_POLICY_DEFAULTS.newsBlockMinutes * 60_000 &&
        (item.contradicts >= JEV_POLICY_DEFAULTS.newsBlockScore || item.promotional >= JEV_POLICY_DEFAULTS.newsBlockScore);
    });
    const expectedAllow =
      chartCondition === true &&
      Number.isFinite(entryMatch) && entryMatch >= JEV_POLICY_DEFAULTS.entryMatchMin &&
      Number.isFinite(invalidated) && invalidated >= 0 && invalidated <= JEV_POLICY_DEFAULTS.invalidatedMax &&
      !hasRecentBlock;

    assert.equal(decision.allowed, expectedAllow);

    // No single news item ever allows a buy via news policy.
    const newsAction = evaluateNewsPolicy({
      result: { ticker: 'AAPL', contradicts: rand(), promo: rand(), escalate: rand() },
      isHeld: rand() > 0.5,
      escalationsToday: Math.floor(rand() * 6),
    });
    assert.equal(newsAction.allowBuy, false);
  }
});
