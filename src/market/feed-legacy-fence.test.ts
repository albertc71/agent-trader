import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openJevStore } from '../jev/store.ts';
import { openLoopStore } from '../loop/store.ts';

test('approved reversible feed switch invalidates earlier chart evidence without deleting history', () => {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-screen-fence-'));
  const path = join(dir, 'screens.sqlite');
  const now = new Date('2026-12-08T14:35:00Z');
  let store: ReturnType<typeof openJevStore> | undefined;
  try {
    store = openJevStore(path, 'legacy-before');
    store.recordChartScreen({ symbol: 'AAPL', result: { entryMatch: 0.88, invalidated: 0.12, model: 'jev-latest', inputTokens: 400, outputTokens: 0, costMicros: 17 }, at: now });
    store.close(); store = undefined;
    store = openJevStore(path, 'legacy-after');
    assert.equal(store.latestChartScreen('AAPL', now), null);
    assert.equal(store.recentChartScreens(10).length, 0);
    store.recordChartScreen({ symbol: 'AAPL', result: { entryMatch: 0.7, invalidated: 0.2, model: 'jev-latest', inputTokens: 400, outputTokens: 0, costMicros: 17 }, at: now });
    store.close(); store = undefined;
    store = openJevStore(path, 'legacy-after');
    assert.equal(store.latestChartScreen('AAPL', now)?.entryMatch, 0.7);
    store.close(); store = undefined;
    store = openJevStore(path);
    assert.equal(store.recentChartScreens(10).length, 2);
  } finally { store?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('approved reversible switch rescreens legacy news and filings without losing pending exits', () => {
  const store = openLoopStore(':memory:');
  try {
    store.markNewsScreened(7, 'AAPL', '2026-12-08T14:30:00Z');
    store.markFilingScreened('0000320193-26-000001', 'AAPL', '2026-12-08T14:30:00Z');
    store.addPendingEarlyExit('2026-12-08', 'AAPL', 42, '2026-12-08T14:30:00Z');
    assert.equal(store.isNewsScreened(7, 'AAPL', 'new-generation'), false);
    assert.equal(store.isFilingScreened('0000320193-26-000001', 'AAPL', 'new-generation'), false);
    store.markNewsScreened(7, 'AAPL', '2026-12-08T14:35:00Z', 'new-generation');
    store.markFilingScreened('0000320193-26-000001', 'AAPL', '2026-12-08T14:35:00Z', 'new-generation');
    assert.equal(store.isNewsScreened(7, 'AAPL', 'new-generation'), true);
    assert.equal(store.isFilingScreened('0000320193-26-000001', 'AAPL', 'new-generation'), true);
    assert.equal(store.isNewsScreened(7, 'AAPL', 'later-generation'), false);
    assert.deepEqual(store.pendingEarlyExits(), [{ symbol: 'AAPL', positionId: 42 }]);
  } finally { store.close(); }
});
