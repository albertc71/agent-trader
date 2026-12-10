import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRegisteredTiingoStore } from './tiingo-store.ts';
import { openFeedCopyRegistry } from './feed-copy-registry.ts';
import type { TiingoPrice } from './tiingo.ts';

test('approved licensed-feed plan: generated feed data persists separately for a later snapshot', () => {
  const dir = mkdtempSync(join(tmpdir(), 'feed-test-'));
  try {
    const registry = openFeedCopyRegistry(dir);
    const first = openRegisteredTiingoStore(registry);
    const fetchedAt = '2026-01-02T15:05:00.000Z';
    first.putBars({ symbol: 'ACME', interval: '5min', source: 'tiingo', askedAt: fetchedAt, bars: [{ fromDate: '2026-01-02T15:00:00.000Z', open: 100, high: 102, low: 99, close: 101, volume: 500 }] }, fetchedAt);
    first.putBars({ symbol: 'ACME', interval: '5min', source: 'tiingo', askedAt: '2026-01-02T15:04:00.000Z', bars: [{ fromDate: '2026-01-02T15:00:00.000Z', open: 100, high: 102, low: 99, close: 100, volume: 400 }] }, '2026-01-02T15:06:00.000Z');
    first.putPrice({ symbol: 'ACME', source: 'tiingo', at: fetchedAt, price: 101 }, fetchedAt);
    assert.throws(() => first.putPrice({ symbol: 'ACME', source: 'etoro', at: fetchedAt, price: 202 } as unknown as TiingoPrice, fetchedAt), /Only Tiingo/);
    first.putNews('ACME', [
      { id: 'generated-1', source: 'tiingo', headline: 'Example news', description: null, publishedAt: fetchedAt },
      { id: 'generated-old', source: 'tiingo', headline: 'Old example', description: null, publishedAt: '2026-01-01T14:04:00.000Z' },
    ], fetchedAt);
    first.close();
    assert.ok(registry.list().includes('feed.sqlite-wal'));
    const second = openRegisteredTiingoStore(registry);
    assert.equal(second.bars('ACME', '5min')[0].close, 101);
    assert.equal(second.bars('ACME', '5min')[0].source, 'tiingo');
    assert.equal(second.bars('ACME', '5min')[0].asked_at, fetchedAt);
    assert.equal(second.snapshotBars('ACME', '5min', '2026-01-02T15:04:59.000Z').length, 0);
    assert.equal(second.snapshotBars('ACME', '5min', fetchedAt)[0].askedAt, fetchedAt);
    assert.equal(second.snapshotBars('ACME', '5min', '2026-01-02T15:06:00.000Z')[0].close, 101);
    assert.equal(second.latestPrice('ACME')?.price, 101);
    assert.equal(second.latestPrice('ACME')?.source, 'tiingo');
    assert.equal(second.news('ACME').length, 2);
    assert.deepEqual(second.newsAt('ACME', fetchedAt).map(item => item.headline), ['Example news']);
    second.putNews('ACME', [{ id: 'generated-1', source: 'tiingo', headline: 'Example news', description: null, publishedAt: fetchedAt }], '2026-01-02T15:05:30.000Z');
    assert.equal(second.newsAt('ACME', '2026-01-02T15:05:30.000Z')[0].observedAt, fetchedAt);
    second.putNews('ACME', [{ id: 'generated-1', source: 'tiingo', headline: 'Corrected example news', description: null, publishedAt: fetchedAt }], '2026-01-02T15:06:00.000Z');
    assert.deepEqual(second.newsAt('ACME', fetchedAt).map(item => item.headline), ['Example news']);
    assert.deepEqual(second.newsAt('ACME', '2026-01-02T15:06:00.000Z').map(item => item.headline), ['Corrected example news']);
    assert.equal(second.newsAt('ACME', '2026-01-02T15:06:00.000Z')[0].observedAt, '2026-01-02T15:06:00.000Z');
    assert.equal(second.latestNewsRead('ACME', fetchedAt), fetchedAt);
    assert.equal(second.latestNewsRead('BETA', fetchedAt), null);
    second.putNews('BETA', [], fetchedAt);
    assert.equal(second.latestNewsRead('BETA', fetchedAt), fetchedAt);
    assert.equal(second.bars('BETA', '5min').length, 0);
    second.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
