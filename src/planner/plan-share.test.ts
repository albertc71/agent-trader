import assert from 'node:assert/strict';
import test from 'node:test';
import { RATINGS } from '../risk/config.ts';
import { emptyUsage, parseSessionPlan, type PlanEnvelope } from './schema.ts';

const envelope: PlanEnvelope = {
  date: '2026-12-07', market: 'us', trigger: 'scheduled', mode: 'providers',
  generatedAt: '2026-12-07T14:15:00.000Z', symbols: ['F'], usage: emptyUsage(),
};

function draft(positionSharePct: unknown, rating: string) {
  return {
    marketView: 'Recorded US breakout', noTradeReasons: [],
    stocks: { F: { rating, conviction: 1, thesis: 'Breakout', entryCondition: 'breakout_above_prior_high', invalidation: 'Below 11', positionSharePct } },
    // Provider output must not opt a Demo plan into the Real limit.
    perStockPct: 25, liveCodexDraft: 'aac262c6-b2c1-400d-a972-afc8429c8cc1',
  };
}

// The plan sizing contract keeps Demo at 5% and gives Real only its own configured percentage, never a multiplier.
test('Plan shares: each basis point through 25.01% respects the engine limit and rating', () => {
  for (const capBps of [null, 1250, 2500]) {
    const live = capBps === null ? undefined : { perStockPct: capBps / 100 };
    for (const rating of RATINGS) {
      for (let bps = 0; bps <= 2501; bps++) {
        const share = bps / 100;
        const read = () => parseSessionPlan(draft(share, rating), envelope, live);
        if (bps > (capBps ?? 500)) assert.throws(read, /positionSharePct/);
        else assert.equal(read().stocks.F.positionSharePct, rating === 'Buy' || rating === 'Overweight' ? share : 0);
      }
    }
  }
});

// VISION.md: unreadable inputs cannot authorize a buy, even on a Real book with a larger allowance.
test('Plan shares: invalid allocations and invalid live caps fail closed', () => {
  for (const value of [-1, NaN, Infinity, '25', null, undefined]) {
    assert.throws(() => parseSessionPlan(draft(value, 'Buy'), envelope, { perStockPct: 25 }), /positionSharePct/);
  }
  for (const perStockPct of [-1, 0, NaN, Infinity, 25.01]) {
    assert.throws(() => parseSessionPlan(draft(5, 'Buy'), envelope, { perStockPct }), /perStockPct/);
  }
});
