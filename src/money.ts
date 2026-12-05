// Money stays in integer cents and order sizes in BigInt fixed point, so no float rounding
// decides whether an order fits a limit.

// Converts a non-negative JSON number of dollars to whole cents, exactly as written in decimal.
// roundUp rounds a fraction of a cent up, for minimums and costs; otherwise it is cut off.
export function decimalCents(value: number, roundUp = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new TypeError('Invalid amount');
  const [mantissa, exponent = '0'] = String(value).toLowerCase().split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  const digits = BigInt(whole + fraction);
  const scale = Number(exponent) - fraction.length + 2;
  let result: bigint;
  if (scale >= 0) result = digits * 10n ** BigInt(scale);
  else {
    const divisor = 10n ** BigInt(-scale);
    result = digits / divisor + (roundUp && digits % divisor !== 0n ? 1n : 0n);
  }
  if (result > BigInt(Number.MAX_SAFE_INTEGER)) throw new TypeError('Invalid amount');
  return Number(result);
}

const UNIT_PLACES = 6;
const PRICE_PLACES = 4;

function decimalParts(value: string, places: number): bigint {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) throw new TypeError('Invalid number');
  const [whole, fraction = ''] = value.split('.');
  if (fraction.length > places || whole.length > 10) throw new TypeError('Invalid precision');
  return BigInt(whole) * 10n ** BigInt(places) + BigInt((fraction + '0'.repeat(places)).slice(0, places));
}

export interface LimitSize {
  units: number;
  limitRate: number;
  notionalCeilingCents: number;
  notionalFloorCents: number;
}

// Sizes a limit buy of unitsText at no more than priceText each, both decimal strings, within
// eToro's per-order unit maximum. The ceiling is what the buy can cost at most, before fees.
export function limitSize(unitsText: string, priceText: string, maxUnits: number): LimitSize {
  const units = decimalParts(unitsText, UNIT_PLACES);
  const price = decimalParts(priceText, PRICE_PLACES);
  if (!Number.isFinite(maxUnits) || maxUnits <= 0) throw new RangeError('Invalid unit maximum');
  const maximum = decimalParts(String(maxUnits), UNIT_PLACES);
  if (units <= 0n || price <= 0n || units > maximum) throw new RangeError('Order exceeds a limit');
  const scale = 10n ** BigInt(UNIT_PLACES + PRICE_PLACES - 2);
  const product = units * price;
  if ((product + scale - 1n) / scale > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('Order exceeds a limit');
  return {
    units: Number(unitsText),
    limitRate: Number(priceText),
    notionalCeilingCents: Number((product + scale - 1n) / scale),
    notionalFloorCents: Number(product / scale),
  };
}
