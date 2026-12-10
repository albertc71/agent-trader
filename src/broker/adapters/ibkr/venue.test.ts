import test from 'node:test';
import assert from 'node:assert/strict';
import { engineOrderSupport, roundTripCostBps } from '../../adapter.ts';
import { IBKR_CAPABILITIES, IBKR_COSTS, ibkrContractId, ibkrKey } from './venue.ts';

test('Approved offline paper plan: the engine refuses unverified IOC protection', () => {
  assert.equal(engineOrderSupport(IBKR_CAPABILITIES), 'The venue takes no immediate-or-cancel limit orders');
  assert.equal(IBKR_CAPABILITIES.attachedStops, false);
});

test('Approved offline paper plan: IBKR contract ids use venue-scoped instrument keys', () => {
  assert.equal(ibkrKey(265598), 'ibkr:265598');
  assert.equal(ibkrContractId('ibkr:265598'), 265598);
  for (const key of ['etoro:265598', 'ibkr:0', 'ibkr:01', 'ibkr:9007199254740992', 'ibkr:AAPL'] as const) {
    assert.equal(ibkrContractId(key), null);
  }
  for (const id of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => ibkrKey(id), TypeError);
});

test('Approved offline paper plan: unknown tiered charges never produce a known total', () => {
  assert.equal(IBKR_COSTS.markets.us.fxSpreadBps, 3);
  assert.equal(IBKR_COSTS.markets.uk.statutoryBuyTaxBps, 50);
  assert.equal(roundTripCostBps(IBKR_COSTS, 'us', { notionalCents: 10_000 }), null);
  assert.equal(roundTripCostBps(IBKR_COSTS, 'uk', { notionalCents: 10_000 }), null);
});
