import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openJournal } from '../orders/journal.ts';
import { createEtoroBroker } from '../broker/adapters/etoro/broker.ts';
import { createTransport } from '../broker/adapters/etoro/transport.ts';
import { scriptedRequest } from '../broker/test-request.ts';
import { AAPL_BUY, account, engineFor, inputs } from '../risk/test-inputs.ts';

test('approved licensed-feed plan: a buy whose feed evidence changes while credentials are read is never written', async t => {
  const { engine, store, dir, keep } = engineFor(t);
  const journal = keep(openJournal(join(dir, 'journal.sqlite')));
  engine.markEquity(account());
  const { request, sent } = scriptedRequest(() => ({ status: 200, body: '{"orderId":13902598}' }));
  let fresh = true;
  const vault = {
    read: async () => ({ app: 'example-public-key', user: 'example-demo-read-key' }),
    write: async () => { fresh = false; return { app: 'example-public-key', user: 'example-demo-write-key' }; },
  };
  const broker = createEtoroBroker({ send: createTransport({ request }), vault });
  const placed = await engine.placeBuy(journal, broker, AAPL_BUY, inputs(), undefined, () => fresh);
  assert.equal(placed.verdict.approved, true);
  assert.equal(placed.intent?.state, 'refused');
  assert.equal(placed.intent?.detail, 'Licensed feed evidence changed before the order write');
  assert.equal(sent.length, 0);
  assert.equal(store.ordersApprovedOn('2026-12-04'), 0);
});
