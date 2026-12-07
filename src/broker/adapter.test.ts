// Intent: the broker-neutral contract - every venue's instruments are named by venue-scoped keys,
// so two venues' instruments never stand for each other; the cost model gives a round trip's cost
// only from measured figures; and the risk engine runs only on a venue that can take its orders.
import test from 'node:test';
import assert from 'node:assert/strict';
import { engineOrderSupport, instrumentKey, isInstrumentKey, parseInstrumentKey, roundTripCostBps } from './adapter.ts';
import type { VenueCapabilities, VenueCostModel } from './adapter.ts';
import { ETORO_CAPABILITIES, ETORO_COSTS } from './adapters/etoro/venue.ts';

// Venue names and instrument ids in the shapes venues use: eToro's numbers, Alpaca's tickers, a
// class share's dot, Interactive Brokers' contract ids, and the longest and shortest allowed.
const VENUES = ['etoro', 'alpaca', 'ibkr', 'a', 'e-toro', 'x'.repeat(32)];
const NATIVES = ['1', '1001', 'AAPL', 'BRK.B', 'VOD.L', '265598', 'a_b-c', '9'.repeat(64)];

test('Formal verification (bounded, 6 venues x 8 ids): distinct venue and id pairs give distinct keys, and each key reads back as its pair', () => {
  const seen = new Map<string, string>();
  for (const venue of VENUES) {
    for (const native of NATIVES) {
      const key = instrumentKey(venue, native);
      const pair = `${venue} ${native}`;
      assert.equal(seen.get(key), undefined, `${pair} shares ${key} with ${seen.get(key)}`);
      seen.set(key, pair);
      assert.deepEqual(parseInstrumentKey(key), { venue, native }, pair);
      assert.ok(isInstrumentKey(key), pair);
    }
  }
  assert.equal(seen.size, VENUES.length * NATIVES.length);
});

test('Spec keys: a number becomes its decimal id, and a venue or id that could split two ways is refused', () => {
  assert.equal(instrumentKey('etoro', 1001), 'etoro:1001');
  for (const [venue, native] of [['eToro', '1001'], ['', '1001'], ['etoro:x', '1001'], ['x'.repeat(33), '1'], ['etoro', 'a:b'], ['etoro', ''], ['etoro', '.L'], ['etoro', '9'.repeat(65)]] as const) {
    assert.throws(() => instrumentKey(venue, native), TypeError, `${venue} ${native}`);
  }
  for (const id of [0, -1, 1.5, Number.NaN]) assert.throws(() => instrumentKey('etoro', id), TypeError, String(id));
  for (const key of ['1001', 'etoro:', ':1001', 'etoro:a:b', 'ETORO:1001', 1001, null]) assert.equal(parseInstrumentKey(key), null, String(key));
});

// A London market with a 5 bps spread, the UK's 50 bps stamp duty reserve tax on buys, and no
// conversion fee, commission or financing.
const LONDON: VenueCostModel = { markets: { uk: { commissionCentsPerOrder: 0, spreadBps: 5, statutoryBuyTaxBps: 50, fxSpreadBps: 0, overnightFinancingBpsPerDay: 0, weekendMultiplier: 1 } } };

test('Spec costs: a round trip costs its spread, conversion and commission, stressed, plus the buy tax and financing', () => {
  assert.equal(roundTripCostBps(LONDON, 'uk', { notionalCents: 300_000 }), 55);
  assert.equal(roundTripCostBps(LONDON, 'uk', { notionalCents: 300_000, stress: 2 }), 60);
  // US$3.00 each way on a US$3,000 order is 2 x 10 bps.
  const commission = { markets: { us: { ...LONDON.markets.uk, commissionCentsPerOrder: 300, statutoryBuyTaxBps: 0 } } };
  assert.equal(roundTripCostBps(commission, 'us', { notionalCents: 300_000 }), 25);
  // Three nights, two of them weekend nights each charged three times, at 1 bps a night: 1 + 2 x 3
  // = 7 bps, plus the 5 bps spread.
  const financed = { markets: { us: { ...LONDON.markets.uk, statutoryBuyTaxBps: 0, overnightFinancingBpsPerDay: 1, weekendMultiplier: 3 } } };
  assert.equal(roundTripCostBps(financed, 'us', { notionalCents: 300_000, nights: 3, weekendNights: 2 }), 12);
});

test('Spec costs: a cost worked out from an unmeasured figure, an unknown market or no size is unknown', () => {
  // eToro's spreads have not been measured, so neither market's cost is known.
  assert.equal(roundTripCostBps(ETORO_COSTS, 'us', { notionalCents: 300_000 }), null);
  assert.equal(roundTripCostBps(ETORO_COSTS, 'uk', { notionalCents: 300_000 }), null);
  assert.equal(roundTripCostBps(LONDON, 'us', { notionalCents: 300_000 }), null);
  assert.equal(roundTripCostBps(LONDON, 'toString', { notionalCents: 300_000 }), null);
  assert.equal(roundTripCostBps(LONDON, 'uk', { notionalCents: 0 }), null);
  assert.equal(roundTripCostBps(LONDON, 'uk', { notionalCents: 300_000, stress: 0.5 }), null);
});

test('Spec capabilities: the risk engine runs only on a venue that takes stocks by immediate-or-cancel limit orders with stops attached', () => {
  assert.equal(engineOrderSupport(ETORO_CAPABILITIES), null);
  const venue = (change: Partial<VenueCapabilities>): VenueCapabilities => ({ ...ETORO_CAPABILITIES, ...change });
  assert.equal(engineOrderSupport(venue({ assetClasses: ['crypto'] })), 'The venue trades no stocks');
  assert.equal(engineOrderSupport(venue({ orderTypes: ['market', 'limit-day'] })), 'The venue takes no immediate-or-cancel limit orders');
  assert.equal(engineOrderSupport(venue({ attachedStops: false })), 'The venue cannot attach a stop and a target to a buy');
});
