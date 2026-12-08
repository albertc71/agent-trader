// Intent: lab and research runs cost trades with the cost model of the venue they name, refusing a
// venue with no model rather than costing it as another, and share one reading of --assume.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ETORO_COSTS } from '../broker/adapters/etoro/venue.ts';
import { costsFor, parseAssumptions } from './venues.ts';

test('Spec venues: a known venue gives its own cost model and any other venue is refused', () => {
  assert.equal(costsFor('etoro'), ETORO_COSTS);
  for (const venue of ['ibkr', 'toString', '']) assert.throws(() => costsFor(venue), /^Error: The lab knows no venue .*; it knows etoro$/);
});

test('Spec venues: --assume texts become per-market figures, and a malformed one is refused', () => {
  assert.deepEqual(parseAssumptions(['us.spreadBps=4', 'uk.spreadBps=12', 'uk.fxSpreadBps=1.5']), { us: { spreadBps: 4 }, uk: { spreadBps: 12, fxSpreadBps: 1.5 } });
  for (const text of ['us.spreadBps=-1', 'spreadBps=4', 'us.spreadBps=']) assert.throws(() => parseAssumptions([text]), /is not market\.field=number$/);
});
