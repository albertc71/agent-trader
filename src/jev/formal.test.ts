// Intent: formal verification of p4-jev invariants — ticker disagreement resolves to none,
// daily re-plan escalations never exceed 4, and Risk Engine Gate 5 blocks unless chartCondition,
// entry_match >= 0.8, invalidated <= 0.3, and no 30-min contradicts/promo >= 0.7 hold.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createJevScreener } from './client.ts';
import { openJevStore } from './store.ts';
import { createRiskEngine } from '../risk/engine.ts';
import { openRiskStore } from '../risk/store.ts';
import { engineFor, inputs, AAPL_BUY, NOW } from '../risk/test-inputs.ts';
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
  const thresholds = { newsBlockScore: 0.7, escalateScore: 0.7, maxEscalationsPerDay: 4 };

  for (let c = 0; c < 500; c++) {
    const store = openJevStore(':memory:');
    const count = 1 + Math.floor(rand() * 12);
    for (let i = 0; i < count; i++) {
      const day = days[Math.floor(rand() * days.length)];
      const hour = String(Math.floor(rand() * 24)).padStart(2, '0');
      const minute = String(Math.floor(rand() * 60)).padStart(2, '0');
      store.recordNewsScreenAndApplyPolicy({
        result: {
          ticker: 'AAPL',
          tickerForward: 'AAPL',
          tickerReversed: 'AAPL',
          tickerAgreed: true,
          material: rand(),
          direction: 'neutral',
          contradicts: rand(),
          promo: rand(),
          escalate: rand(),
          model: 'jev-latest',
          inputTokens: 100,
          outputTokens: 0,
          costMicros: 4,
        },
        headline: `Case ${c}-${i}`,
        at: new Date(`${day}T${hour}:${minute}:00.000Z`),
        isHeld: rand() > 0.5,
        thresholds,
      });
      assert.ok(store.escalationsOn(day) <= 4);
    }
    store.close();
  }
});

test('Formal verification (property, seed 20261206, 1000 cases): Risk Engine Gate 5 blocks buys unless chartCondition, entry_match >= 0.8, invalidated <= 0.3, and no 30-min block >= 0.7', t => {
  const rand = prng(20261206);
  const { config, haltFile } = engineFor(t);
  let riskStore = openRiskStore(':memory:');
  let engine = createRiskEngine({ config, store: riskStore, haltFile, now: () => NOW });
  let approvalsInStore = 0;
  t.after(() => riskStore.close());

  for (let c = 0; c < 1000; c++) {
    // A fresh store after each approval keeps the later gates from masking Gate 5 across 1000 checks:
    // Gate 9 holds a stock to one order an hour, and Gate 8 caps the day at 20 orders.
    if (approvalsInStore >= 1) {
      riskStore.close();
      riskStore = openRiskStore(':memory:');
      engine = createRiskEngine({ config, store: riskStore, haltFile, now: () => NOW });
      approvalsInStore = 0;
    }
    const checkInputs = inputs();
    const chartCondition = rand() > 0.25;
    const entryMatch = rand() < 0.05 ? NaN : rand();
    const invalidated = rand() < 0.05 ? 1.2 : rand();
    const newsCount = Math.floor(rand() * 4);
    const news = Array.from({ length: newsCount }, () => {
      const ageMinutes = Math.floor(rand() * 45);
      return {
        at: new Date(NOW.getTime() - ageMinutes * 60_000).toISOString(),
        contradicts: rand(),
        promotional: rand(),
      };
    });

    checkInputs.stock.chartCondition = chartCondition;
    checkInputs.stock.entryMatch = entryMatch;
    checkInputs.stock.invalidated = invalidated;
    checkInputs.stock.news = news;

    const verdict = engine.check(AAPL_BUY, checkInputs);
    if (verdict.approved) approvalsInStore++;
    const hasRecentBlock = news.some(item => {
      const ageMs = NOW.getTime() - Date.parse(item.at);
      return ageMs <= 30 * 60_000 && (item.contradicts >= 0.7 || item.promotional >= 0.7);
    });
    const expectedAllow =
      chartCondition === true &&
      Number.isFinite(entryMatch) && entryMatch >= 0.8 &&
      Number.isFinite(invalidated) && invalidated >= 0 && invalidated <= 0.3 &&
      !hasRecentBlock;

    assert.equal(verdict.approved, expectedAllow);
  }
});
