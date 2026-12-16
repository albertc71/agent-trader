import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { openJournal } from '../orders/journal.ts';
import { createRiskEngine } from './engine.ts';
import type { SignedBuy } from './engine.ts';
import { AAPL_BUY, NOW, engineFor, inputs } from './test-inputs.ts';

// AGT-257 part 5: the signed decision is mandatory, from today, and bound to saved attribution.
test('signed buy admission rejects missing, expired, unverified and unshapeable decisions', t => {
  const { config, store, haltFile } = engineFor(t);
  const engine = createRiskEngine({ config, store, haltFile, now: () => NOW, allowedLiveBuySources: ['signed-strategy'] });
  const signed: SignedBuy = { kind: 'signed-strategy', strategyId: 'aapl-breakout@1#' + 'a'.repeat(64), day: '2026-12-04', verify: () => true, stopDistance: 1.5, targetDistance: 3 };
  const cases = [
    [undefined, /no permitted decision source/],
    [{ ...signed, day: '2026-12-03' }, /signal has expired/],
    [{ ...signed, verify: () => false }, /not verified/],
    [{ ...signed, stopDistance: 0 }, /no usable stop or target/],
    [{ ...signed, targetDistance: Infinity }, /no usable stop or target/],
  ] as const;
  for (const [liveBuySource, reason] of cases) {
    const verdict = engine.check(AAPL_BUY, { ...inputs(), liveBuySource });
    assert.equal(verdict.approved, false);
    if (!verdict.approved) assert.match(verdict.reason, reason);
  }
  const accepted = engine.check(AAPL_BUY, { ...inputs(), plan: null, liveBuySource: signed });
  assert.ok(accepted.approved);
  assert.deepEqual([accepted.order.stopLossRate, accepted.order.takeProfitRate], [237, 241.5]);
});

test('signed buy dispatch cannot save a missing or different strategy ID', async t => {
  const { dir, config, store, haltFile, keep } = engineFor(t);
  const engine = createRiskEngine({ config, store, haltFile, now: () => NOW, allowedLiveBuySources: ['signed-strategy'] });
  const journal = keep(openJournal(join(dir, 'orders.sqlite'), () => NOW));
  let writes = 0;
  const broker = { async open() { writes++; return { orderId: 123 }; } };
  const id = 'aapl-breakout@1#' + 'a'.repeat(64);
  const liveBuySource: SignedBuy = { kind: 'signed-strategy', strategyId: id, day: '2026-12-04', verify: () => true, stopDistance: 1.5, targetDistance: 3 };
  for (const strategyId of [undefined, 'aapl-breakout@1#' + 'b'.repeat(64)]) {
    const { verdict, intent } = await engine.placeBuy(journal, broker, AAPL_BUY, { ...inputs(), plan: null, liveBuySource }, undefined, undefined, { attribution: { strategyId } });
    assert.equal(verdict.approved, false);
    assert.equal(intent, null);
  }
  assert.deepEqual(journal.recent(), []);
  assert.equal(writes, 0);
});
