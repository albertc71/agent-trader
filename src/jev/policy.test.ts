// Intent: p4-jev goal — news policy from config/risk.json, 30-minute buy blocks, bounded chart
// screen freshness, early exit via riskEngine.placeClose, 4/day re-plan cap, and calibration sweep.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRiskConfig } from '../risk/config.ts';
import { openRiskStore } from '../risk/store.ts';
import { createRiskEngine } from '../risk/engine.ts';
import { openJournal } from '../orders/journal.ts';
import { evaluateNewsPolicy } from './policy.ts';
import { openJevStore, placeEarlyExitThroughRiskEngine } from './store.ts';
import { computeConfusion, runCalibration } from './calibrate.ts';
import type { NewsScreenResult } from './client.ts';

function makeScreen(overrides: Partial<NewsScreenResult> = {}): NewsScreenResult {
  return {
    ticker: 'AAPL',
    tickerForward: 'AAPL',
    tickerReversed: 'AAPL',
    tickerAgreed: true,
    material: 0.5,
    direction: 'neutral',
    contradicts: 0.1,
    promo: 0.1,
    escalate: 0.1,
    model: 'jev-latest',
    inputTokens: 1000,
    outputTokens: 10,
    costMicros: 42,
    ...overrides,
  };
}

test('Spec news policy: blocks on contradicts/promo >= 0.7, proposes exit on held stock, caps escalate at 4/day', () => {
  const thresholds = loadRiskConfig();
  const action = evaluateNewsPolicy({
    result: makeScreen({ ticker: 'AAPL', contradicts: 0.7, promo: 0.2, escalate: 0.7 }),
    isHeld: true,
    escalationsToday: 3,
    thresholds,
  });
  assert.deepEqual(action, {
    symbol: 'AAPL',
    blockBuy: true,
    proposeEarlyExit: true,
    requestReplan: true,
  });

  // At 4 escalations today, a 5th is refused.
  const capped = evaluateNewsPolicy({
    result: makeScreen({ ticker: 'AAPL', contradicts: 0.1, promo: 0.1, escalate: 0.95 }),
    isHeld: false,
    escalationsToday: 4,
    thresholds,
  });
  assert.equal(capped.requestReplan, false);
  assert.equal(capped.proposeEarlyExit, false);

  // Unmatched ticker ('none') never blocks or proposes exit.
  const none = evaluateNewsPolicy({
    result: makeScreen({ ticker: 'none', tickerForward: 'AAPL', tickerReversed: 'MSFT', tickerAgreed: false, contradicts: 0.9, promo: 0.9 }),
    isHeld: true,
    escalationsToday: 0,
    thresholds,
  });
  assert.equal(none.blockBuy, false);
  assert.equal(none.proposeEarlyExit, false);

  // Intent (Phase 0: unify escalation accounting): an item tied to no watched stock has no plan to
  // re-read, so even a top escalate score asks for no re-plan and uses no slot.
  const unmatchedEscalation = evaluateNewsPolicy({
    result: makeScreen({ ticker: 'none', tickerForward: 'none', tickerReversed: 'none', escalate: 0.95 }),
    isHeld: false,
    escalationsToday: 0,
    thresholds,
  });
  assert.equal(unmatchedEscalation.requestReplan, false);
});

test('Spec store & early exit: 4/day cap, 30-min Gate 5 window, chart staleness, and placeClose order count', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jev-store-'));
  const dbPath = join(dir, 'jev.sqlite');
  const riskDbPath = join(dir, 'risk.sqlite');
  const journalPath = join(dir, 'journal.sqlite');
  const config = loadRiskConfig();
  const baseTime = new Date('2026-12-06T10:00:00.000Z');
  const now = new Date('2026-12-06T10:20:00.000Z');

  let store1: ReturnType<typeof openJevStore> | null = openJevStore(dbPath);
  const riskStore = openRiskStore(riskDbPath);
  const journal = openJournal(journalPath);
  let store2: ReturnType<typeof openJevStore> | null = null;

  t.after(() => {
    store1?.close();
    store2?.close();
    riskStore.close();
    journal.close();
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // Windows file handle release on private-temp can lag briefly after SQLite close.
    }
  });

  // 5 contradicting/escalating AAPL items within 30 minutes: first 4 escalate, 5th is capped.
  for (let i = 0; i < 5; i++) {
    const { action } = store1.recordNewsScreenAndApplyPolicy({
      result: makeScreen({ escalate: 0.8, contradicts: i === 0 ? 0.75 : 0.1 }),
      headline: `Item ${i}`,
      at: new Date(baseTime.getTime() + i * 60_000),
      isHeld: true,
      thresholds: config,
    });
    assert.equal(action.requestReplan, i < 4);
  }
  // An AAPL item older than 30 minutes and an item resolved to 'none' must be excluded from AAPL Gate 5 news.
  store1.recordNewsScreenAndApplyPolicy({
    result: makeScreen({ contradicts: 0.95 }),
    headline: 'Stale AAPL item',
    at: new Date(now.getTime() - (config.newsBlockMinutes + 1) * 60_000),
    isHeld: false,
    thresholds: config,
  });
  store1.recordNewsScreenAndApplyPolicy({
    result: makeScreen({ ticker: 'none', tickerForward: 'AAPL', tickerReversed: 'MSFT', tickerAgreed: false, contradicts: 0.95 }),
    headline: 'Disagreed ticker item',
    at: now,
    isHeld: false,
    thresholds: config,
  });
  assert.equal(store1.escalationsOn('2026-12-06'), 4);
  store1.close();
  store1 = null;

  // Reopen and verify the 4/day cap still holds on the same London day.
  store2 = openJevStore(dbPath);
  assert.equal(store2.escalationsOn('2026-12-06'), 4);
  const afterReopen = store2.recordNewsScreenAndApplyPolicy({
    result: makeScreen({ escalate: 0.99 }),
    headline: 'Item 5',
    at: new Date('2026-12-06T10:10:00.000Z'),
    isHeld: false,
    thresholds: config,
  });
  assert.equal(afterReopen.action.requestReplan, false);

  // Intent (Phase 0: one escalation counter): the cap is judged on the planner store's admitted
  // count when given, not on this store's count of items that asked. On a fresh day this store holds
  // none, yet 4 admitted re-plans close the cap and 0 leave it open.
  const plannerSaysFull = store2.recordNewsScreenAndApplyPolicy({
    result: makeScreen({ ticker: 'MSFT', tickerForward: 'MSFT', tickerReversed: 'MSFT', escalate: 0.99 }),
    headline: 'Next-day item, planner cap full',
    at: new Date('2026-12-08T10:00:00.000Z'),
    isHeld: false,
    thresholds: config,
    escalationsToday: 4,
  });
  assert.equal(plannerSaysFull.action.requestReplan, false);
  const plannerSaysOpen = store2.recordNewsScreenAndApplyPolicy({
    result: makeScreen({ ticker: 'MSFT', tickerForward: 'MSFT', tickerReversed: 'MSFT', escalate: 0.99 }),
    headline: 'Next-day item, planner cap open',
    at: new Date('2026-12-08T10:01:00.000Z'),
    isHeld: false,
    thresholds: config,
    escalationsToday: 0,
  });
  assert.equal(plannerSaysOpen.action.requestReplan, true);

  const recent = store2.recentNewsForRiskEngine('AAPL', now, config.newsBlockMinutes);
  assert.equal(recent.length, 6);
  assert.equal(recent.some(item => item.contradicts === 0.75), true);
  assert.equal(recent.some(item => item.contradicts === 0.95), false);

  // Chart screen recording and staleness bound (6 minutes default).
  store2.recordChartScreen({
    symbol: 'AAPL',
    result: { entryMatch: 0.88, invalidated: 0.12, model: 'jev-latest', inputTokens: 400, outputTokens: 0, costMicros: 17 },
    at: new Date('2026-12-06T10:15:00.000Z'),
  });
  const freshChart = store2.latestChartScreen('AAPL', now);
  assert.deepEqual(freshChart, { screenedAt: '2026-12-06T10:15:00.000Z', entryMatch: 0.88, invalidated: 0.12 });
  assert.equal(store2.latestChartScreen('AAPL', new Date('2026-12-06T10:21:00.001Z')), null);

  // Early exit refuses a position for a different stock, and routes a matching stock through
  // riskEngine.placeClose, spending one daily order slot.
  const engine = createRiskEngine({ config, store: riskStore, haltFile: join(dir, 'HALT'), now: () => now });
  let brokerCalls = 0;
  const wrongStockResult = await placeEarlyExitThroughRiskEngine({
    action: { symbol: 'AAPL', blockBuy: true, proposeEarlyExit: true, requestReplan: false },
    riskEngine: engine,
    journal,
    broker: {
      async close(positionId, instrument) {
        brokerCalls++;
        return { orderId: 9001, positionId, instrument };
      },
    },
    position: { positionId: 11, instrument: 'etoro:1004', symbol: 'MSFT', valueCents: 50_000 },
    market: { instrument: 'etoro:1004', exchangeOpen: true, currentlyTradable: true },
  });
  assert.deepEqual(wrongStockResult, { placed: false });
  assert.equal(brokerCalls, 0);
  assert.equal(riskStore.ordersApprovedOn('2026-12-06'), 0);

  const exitResult = await placeEarlyExitThroughRiskEngine({
    action: { symbol: 'AAPL', blockBuy: true, proposeEarlyExit: true, requestReplan: false },
    riskEngine: engine,
    journal,
    broker: {
      async close(positionId, instrument) {
        brokerCalls++;
        return { orderId: 9001, positionId, instrument };
      },
    },
    position: { positionId: 10, instrument: 'etoro:1001', symbol: 'AAPL', valueCents: 50_000 },
    market: { instrument: 'etoro:1001', exchangeOpen: true, currentlyTradable: true },
  });
  assert.equal(exitResult.placed, true);
  assert.equal(brokerCalls, 1);
  assert.equal(riskStore.ordersApprovedOn('2026-12-06'), 1);
});

test('Spec calibration: computes confusion counts and threshold sweep over items', async () => {
  const confusion = computeConfusion([true, true, false, false], [true, false, false, true]);
  assert.deepEqual(confusion, {
    tp: 1,
    fp: 1,
    tn: 1,
    fn: 1,
    total: 4,
    precision: 0.5,
    recall: 0.5,
    accuracy: 0.5,
  });

  const config = loadRiskConfig();
  const report = await runCalibration({
    screener: {
      async screenNewsItem(input) {
        if (input.item.headline.includes('Apple')) {
          return makeScreen({ ticker: 'AAPL', contradicts: 0.85, escalate: 0.8, material: 0.9 });
        }
        return makeScreen({ ticker: 'none', tickerForward: 'none', tickerReversed: 'none', contradicts: 0.1, escalate: 0.1, material: 0.2 });
      },
    },
    items: [
      {
        id: 'aapl-hit',
        item: { headline: 'Apple warning', ageMinutes: 5, ageBucket: 'breaking, under 15 minutes old' },
        expected: { ticker: 'AAPL', material: true, contradicts: true, promo: false, escalate: true },
      },
      {
        id: 'other-miss',
        item: { headline: 'Macro report', ageMinutes: 20, ageBucket: 'under an hour old' },
        expected: { ticker: 'none', material: false, contradicts: false, promo: false, escalate: false },
      },
    ],
    watchlist: ['AAPL', 'MSFT'],
    theses: { AAPL: 'Thesis' },
    thresholds: {
      material: 0.5,
      contradicts: config.newsBlockScore,
      promo: config.newsBlockScore,
      escalate: config.escalateScore,
    },
  });

  assert.equal(report.ticker.exactMatchCount, 2);
  assert.equal(report.ticker.accuracy, 1);
  assert.equal(report.confusion.contradicts.tp, 1);
  assert.equal(report.confusion.contradicts.tn, 1);
  assert.equal(report.sweep.contradicts.length, 5);
  assert.equal(report.sweep.contradicts.find(e => e.threshold === 0.9)?.confusion.fn, 1);
});
