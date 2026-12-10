import test from 'node:test';
import assert from 'node:assert/strict';
import { engineOrderSupport } from '../../adapter.ts';
import { NotSentError } from '../../errors.ts';
import { createDisabledIbkrBroker } from './disabled-broker.ts';

test('Approved offline paper plan: an unverified IBKR adapter refuses every broker operation', async () => {
  const broker = createDisabledIbkrBroker();
  let beforeWriteCalled = false;
  const beforeWrite = () => { beforeWriteCalled = true; };
  const order = { symbol: 'AAPL', instrument: broker.key(265598), units: 1, limitRate: 200, stopLossRate: 196, takeProfitRate: 208 };
  const operations = [
    () => broker.portfolio(),
    () => broker.eligibility(['AAPL']),
    () => broker.open(order, 'request', beforeWrite),
    () => broker.lookupOpen({ orderId: 1, instrument: order.instrument }),
    () => broker.close(1, order.instrument, 'request', beforeWrite),
    () => broker.lookupClose(1),
    () => broker.closedPositions('2026-01-01'),
    () => broker.cancel(1, 'request', beforeWrite),
    () => broker.editStops(1, { stopLossRate: 196 }, 'request'),
    () => broker.search('AAPL'),
    () => broker.instruments([265598]),
    () => broker.rates([265598]),
    () => broker.candles(265598, 'OneDay', 1),
  ];
  assert.notEqual(engineOrderSupport(broker.capabilities), null);
  for (const operation of operations) await assert.rejects(operation, NotSentError);
  assert.equal(beforeWriteCalled, false);
});
