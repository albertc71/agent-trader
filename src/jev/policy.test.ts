// Intent: p4-jev goal — deterministic code policy, 30-minute buy blocks, early exit proposals
// through the risk engine, 4/day re-plan cap, and calibration confusion counts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateBuyPolicy, evaluateNewsPolicy } from './policy.ts';
import { openJevStore, proposeEarlyExitThroughRiskEngine } from './store.ts';
import { computeConfusion, runCalibration } from './calibrate.ts';
import type { NewsScreenResult } from './client.ts';
import type { CloseMarket, HeldPosition } from '../risk/engine.ts';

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

test('Spec buy policy: allows only when chartCondition true, entry_match >= 0.8, invalidated <= 0.3, and no 30-min block', () => {
  const now = new Date('2026-12-06T15:00:00.000Z');
  assert.equal(evaluateBuyPolicy({
    chartCondition: true,
    entryMatch: 0.8,
    invalidated: 0.3,
    newsItems: [],
    now,
  }).allowed, true);

  assert.equal(evaluateBuyPolicy({
    chartCondition: false,
    entryMatch: 0.95,
    invalidated: 0.05,
    newsItems: [],
    now,
  }).allowed, false);

  assert.equal(evaluateBuyPolicy({
    chartCondition: true,
    entryMatch: 0.7999,
    invalidated: 0.1,
    newsItems: [],
    now,
  }).allowed, false);

  assert.equal(evaluateBuyPolicy({
    chartCondition: true,
    entryMatch: 0.9,
    invalidated: 0.3001,
    newsItems: [],
    now,
  }).allowed, false);

  // News at exactly 30 minutes ago (0.7) blocks; 30 minutes + 1 ms ago does not.
  assert.equal(evaluateBuyPolicy({
    chartCondition: true,
    entryMatch: 0.9,
    invalidated: 0.1,
    newsItems: [{ at: '2026-12-06T14:30:00.000Z', contradicts: 0.7, promotional: 0.1 }],
    now,
  }).allowed, false);

  assert.equal(evaluateBuyPolicy({
    chartCondition: true,
    entryMatch: 0.9,
    invalidated: 0.1,
    newsItems: [{ at: '2026-12-06T14:29:59.999Z', contradicts: 0.9, promotional: 0.9 }],
    now,
  }).allowed, true);
});

test('Spec news policy: never allows buy, blocks on contradicts/promo >= 0.7, proposes exit on held stock, caps escalate at 4/day', () => {
  const action = evaluateNewsPolicy({
    result: makeScreen({ ticker: 'AAPL', contradicts: 0.7, promo: 0.2, escalate: 0.7 }),
    isHeld: true,
    escalationsToday: 3,
  });
  assert.deepEqual(action, {
    symbol: 'AAPL',
    allowBuy: false,
    blockBuy: true,
    proposeEarlyExit: true,
    requestReplan: true,
  });

  // At 4 escalations today, a 5th is refused.
  const capped = evaluateNewsPolicy({
    result: makeScreen({ ticker: 'AAPL', contradicts: 0.1, promo: 0.1, escalate: 0.95 }),
    isHeld: false,
    escalationsToday: 4,
  });
  assert.equal(capped.requestReplan, false);
  assert.equal(capped.proposeEarlyExit, false);

  // Unmatched ticker ('none') never blocks or proposes exit.
  const none = evaluateNewsPolicy({
    result: makeScreen({ ticker: 'none', tickerForward: 'AAPL', tickerReversed: 'MSFT', tickerAgreed: false, contradicts: 0.9, promo: 0.9 }),
    isHeld: true,
    escalationsToday: 0,
  });
  assert.equal(none.blockBuy, false);
  assert.equal(none.proposeEarlyExit, false);
});

test('Spec store & early exit: persists 4/day cap across reopen, feeds Gate 5 news, and routes exit through risk engine', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jev-store-'));
  const dbPath = join(dir, 'jev.sqlite');
  let store1: ReturnType<typeof openJevStore> | null = null;
  let store2: ReturnType<typeof openJevStore> | null = null;
  try {
    store1 = openJevStore(dbPath);
    const baseTime = new Date('2026-12-06T10:00:00.000Z');

    for (let i = 0; i < 5; i++) {
      const { action } = store1.recordNewsScreenAndApplyPolicy({
        result: makeScreen({ escalate: 0.8, contradicts: i === 0 ? 0.75 : 0.1 }),
        headline: `Item ${i}`,
        at: new Date(baseTime.getTime() + i * 60_000),
        isHeld: true,
      });
      assert.equal(action.requestReplan, i < 4);
    }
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
    });
    assert.equal(afterReopen.action.requestReplan, false);

    // Recent news for Risk Engine Gate 5 includes the 0.75 contradicts item within 30 minutes.
    const recent = store2.recentNewsForRiskEngine('AAPL', new Date('2026-12-06T10:20:00.000Z'));
    assert.equal(recent.length, 6);
    assert.equal(recent.some(item => item.contradicts === 0.75), true);

    // Early exit routes through riskEngine.checkClose.
    const closeCalls: Array<{ position: HeldPosition; market: CloseMarket }> = [];
    const exitResult = proposeEarlyExitThroughRiskEngine({
      action: { symbol: 'AAPL', allowBuy: false, blockBuy: true, proposeEarlyExit: true, requestReplan: false },
      riskEngine: {
        checkClose(position, market) {
          closeCalls.push({ position, market });
          return { approved: true };
        },
      },
      position: { positionId: 10, instrumentId: 1001, symbol: 'AAPL', valueCents: 50_000 },
      market: { instrumentId: 1001, exchangeOpen: true, currentlyTradable: true },
    });
    assert.deepEqual(exitResult, { proposed: true, riskCheck: { approved: true } });
    assert.equal(closeCalls.length, 1);
    store2.close();
    store2 = null;
  } finally {
    store1?.close();
    store2?.close();
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // Windows file handle release on private-temp can lag briefly after SQLite close.
    }
  }
});

test('Spec calibration: computes confusion counts and ticker accuracy over items', async () => {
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
  });

  assert.equal(report.ticker.exactMatchCount, 2);
  assert.equal(report.ticker.accuracy, 1);
  assert.equal(report.confusion.contradicts.tp, 1);
  assert.equal(report.confusion.contradicts.tn, 1);
  assert.equal(report.confusion.contradicts.fp, 0);
  assert.equal(report.confusion.contradicts.fn, 0);
});
