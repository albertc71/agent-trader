import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openFeedCopyRegistry } from './feed-copy-registry.ts';
import { openRegisteredFeedScreenStore } from './feed-screen-store.ts';
import type { NewsScreenResult, ChartScreenInput, ChartScreenResult } from '../jev/client.ts';

test('approved licensed-feed plan: forged in-process or persisted screen results are not trusted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'feed-screens-'));
  const registry = openFeedCopyRegistry(dir);
  const store = openRegisteredFeedScreenStore(registry);
  const at = '2026-12-07T14:35:00.000Z';
  const news: NewsScreenResult = { ticker: 'ACME', tickerForward: 'ACME', tickerReversed: 'ACME', tickerAgreed: true, material: 0.8, direction: 'negative', contradicts: 0.9, promo: 0, escalate: 0.2, model: 'generated', inputTokens: 10, outputTokens: 0, costMicros: 1 };
  const chart: ChartScreenResult = { entryMatch: 0.8, invalidated: 0.1, model: 'generated', inputTokens: 10, outputTokens: 0, costMicros: 1 };
  const chartInput: ChartScreenInput = { symbol: 'ACME', entry: 'breakout_above_prior_high', invalidation: 'Generated invalidation', buckets: { session: 'open', quote: 'fresh', priorHigh: 'above prior-day high', priorLow: 'above', average20: 'above', average50: 'above', trend: 'up', dayMove: 'up', gap: 'no gap', volume: 'normal', volatility: 'calm' } };
  try {
    assert.throws(() => store.saveNews('generation-a', 'plan-a', 1, 'ACME', 'generated-1', at, at, news), /verified origin/);
    assert.throws(() => store.saveChart('generation-a', 'plan-a', 1, 'ACME', at, at, chartInput, chart), /verified origin/);
    const fixture = new DatabaseSync(join(dir, 'feed-data', 'jev.sqlite'));
    try {
      fixture.prepare('INSERT INTO news_screens VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('generation-a', 'plan-a', 1, 'ACME', 'generated-1', at, at, JSON.stringify(news));
      fixture.prepare('INSERT INTO chart_screens VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('generation-a', 'plan-a', 1, 'ACME', at, at, JSON.stringify(chartInput), JSON.stringify(chart));
    } finally { fixture.close(); }
    assert.equal(store.news('generation-a', 'plan-a', 1, 'ACME', 'generated-1', at), null);
    assert.equal(store.chart('generation-a', 'plan-a', 1, 'ACME', at), null);
    assert.equal(store.news('generation-b', 'plan-a', 1, 'ACME', 'generated-1', at), null);
    assert.equal(store.news('generation-a', 'plan-a', 2, 'ACME', 'generated-1', at), null);
    assert.equal(store.news('generation-a', 'plan-a', 1, 'ACME', 'generated-1', '2026-12-07T14:36:00.000Z'), null);
    assert.equal(store.chart('generation-b', 'plan-a', 1, 'ACME', at), null);
    assert.equal(store.chart('generation-a', 'plan-a', 2, 'ACME', at), null);
    assert.equal(store.chart('generation-a', 'plan-a', 1, 'ACME', '2026-12-07T14:40:00.000Z'), null);
    assert.ok(registry.list().includes('jev.sqlite-wal'));
  } finally { store.close(); registry.purge(); rmSync(dir, { recursive: true, force: true }); }
});
