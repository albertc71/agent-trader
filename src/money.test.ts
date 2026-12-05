// Intent: the approved plan carries practice-desk's money rules over as is - integer cents and
// BigInt sizes, so float rounding never decides whether an order fits.
import test from 'node:test';
import assert from 'node:assert/strict';
import { decimalCents, limitSize } from './money.ts';

test('Plan money: dollars become exact cents, cut off or rounded up', () => {
  assert.equal(decimalCents(99930.14), 9993014);
  assert.equal(decimalCents(10.005), 1000);
  assert.equal(decimalCents(10.005, true), 1001);
  assert.equal(decimalCents(1.1e-7, true), 1);
  assert.throws(() => decimalCents(-1));
});

test('Plan money: a limit buy is sized from decimal text within the unit maximum', () => {
  assert.deepEqual(limitSize('0.25', '238.53', 5841), { units: 0.25, limitRate: 238.53, notionalCeilingCents: 7014, notionalFloorCents: 7013 });
  assert.deepEqual(limitSize('3', '68.1', 100000), { units: 3, limitRate: 68.1, notionalCeilingCents: 20430, notionalFloorCents: 20430 });
  assert.throws(() => limitSize('5842', '238.53', 5841), RangeError);
  assert.throws(() => limitSize('0.1234567', '238.53', 5841), TypeError);
});

test('Plan money: a notional too large for exact cents is refused, not rounded', () => {
  assert.throws(() => limitSize('9999999999', '9999999999', 9999999999), RangeError);
});
