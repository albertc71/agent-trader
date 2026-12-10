import { test } from 'node:test';
import assert from 'node:assert/strict';
import { feedSession } from './feed-session.ts';
import type { TiingoPrice } from './tiingo.ts';

test('approved licensed-feed plan: session uses the US exchange calendar and fresh feed price', () => {
  const quote: TiingoPrice = { symbol: 'ACME', price: 100, at: '2026-12-07T15:00:00.000Z', source: 'tiingo' };
  assert.equal(feedSession('ACME', new Date('2026-12-07T15:00:30Z'), quote), 'open');
  assert.equal(feedSession('ACME', new Date('2026-12-07T15:01:00Z'), quote), 'unknown');
  assert.equal(feedSession('ACME', new Date('2026-12-07T14:59:59Z'), quote), 'unknown');
  assert.equal(feedSession('BETA', new Date('2026-12-07T15:00:30Z'), quote), 'unknown');
  assert.equal(feedSession('ACME', new Date('2026-12-07T15:00:30Z'), null), 'unknown');
  assert.equal(feedSession('ACME', new Date('2026-12-06T15:00:30Z'), quote), 'closed');
  assert.equal(feedSession('ACME', new Date('2026-12-25T15:00:30Z'), quote), 'closed');
});
