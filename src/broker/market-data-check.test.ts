// Intent: the approved adapter spec asks the read-only proof to settle whether UK stocks trade
// through the API and their price unit, so a missing, conflicting or unmatched market-data read
// must be marked incomplete rather than back that claim.
import test from 'node:test';
import assert from 'node:assert/strict';
import { marketDataGaps } from './market-data-check.ts';

// Shapes from eToro's search, instrument display data, rates and candles references.
const vod = { instrumentId: 2045, symbol: 'VOD.L', displayName: 'Vodafone Group', exchangeId: 7, isOpen: true, isExchangeOpen: true, currentRate: 67.75 };
const complete = {
  search: [vod],
  eligibilityId: 2045,
  instruments: [{ instrumentId: 2045, symbol: 'VOD.L', displayName: 'Vodafone Group', exchangeId: 7, instrumentTypeId: 5, priceSource: 'LSE' }],
  rates: [{ instrumentId: 2045, ask: 67.80, bid: 67.75, lastExecution: 67.75, date: '2026-12-05T11:59:58Z' }],
  candles: { bars: [{ fromDate: '2026-12-04T00:00:00Z', open: 69.45, high: 107, low: 69.25, close: 67.75, volume: 31250000 }], rejected: 0 },
};

test('Spec probe: matching search, metadata, quote and candles make a complete read', () => {
  assert.deepEqual(marketDataGaps('VOD.L', complete), []);
});

test('Spec probe: a missing, conflicting or unmatched read is incomplete', () => {
  assert.deepEqual(marketDataGaps('VOD.L', { ...complete, search: [] }), ['no exact search match']);
  assert.deepEqual(marketDataGaps('VOD.L', { ...complete, search: null, eligibilityId: null, instruments: null, rates: null, candles: null }), ['search failed', 'no instrument id']);
  assert.deepEqual(marketDataGaps('VOD.L', { ...complete, eligibilityId: 2046 }), ['search says 2045, eligibility says 2046']);
  assert.deepEqual(marketDataGaps('VOD.L', { ...complete, search: [vod, { ...vod, instrumentId: 9999 }] }), ['several search matches: 2045, 9999']);
  assert.deepEqual(marketDataGaps('VOD.L', { ...complete, instruments: [{ ...complete.instruments[0], symbol: 'VOD' }] }), ['metadata for 2045 names another symbol']);
  assert.deepEqual(marketDataGaps('VOD.L', { ...complete, instruments: [] }), ['no metadata for 2045']);
  assert.deepEqual(marketDataGaps('VOD.L', { ...complete, rates: [{ ...complete.rates[0], instrumentId: 1001 }] }), ['no quote for 2045']);
  assert.deepEqual(marketDataGaps('VOD.L', { ...complete, candles: { bars: [], rejected: 0 } }), ['no candles for 2045']);
  // A candles answer that dropped a bar with an unreadable date keeps its other bars but is incomplete.
  assert.deepEqual(marketDataGaps('VOD.L', { ...complete, candles: { ...complete.candles, rejected: 1 } }), ['1 unreadable candles for 2045']);
});
