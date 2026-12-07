// Money stays in integer cents and order sizes in BigInt fixed point, so no float rounding
// decides whether an order fits a limit.

// A non-negative JSON number as a BigInt scaled by 10^places, exactly as written in decimal, with
// any further digits cut off or, with roundUp, rounded up. Whether digits were cut is returned too.
export function scaledDecimal(value: number, places: number, roundUp = false): { value: bigint; exact: boolean } {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new TypeError('Invalid number');
  const [mantissa, exponent = '0'] = String(value).toLowerCase().split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  const digits = BigInt(whole + fraction);
  const shift = Number(exponent) - fraction.length + places;
  if (shift >= 0) return { value: digits * 10n ** BigInt(shift), exact: true };
  const divisor = 10n ** BigInt(-shift);
  const exact = digits % divisor === 0n;
  return { value: digits / divisor + (roundUp && !exact ? 1n : 0n), exact };
}

// A positive JSON number with at most places decimal places, scaled by 10^places, or null.
export function exactDecimal(value: unknown, places: number): bigint | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const result = scaledDecimal(value, places);
  return result.exact && result.value > 0n ? result.value : null;
}

// Converts a non-negative JSON number of dollars to whole cents, exactly as written in decimal.
// roundUp rounds a fraction of a cent up, for minimums and costs; otherwise it is cut off.
export function decimalCents(value: number, roundUp = false): number {
  let result: bigint;
  try { result = scaledDecimal(value, 2, roundUp).value; } catch { throw new TypeError('Invalid amount'); }
  if (result > BigInt(Number.MAX_SAFE_INTEGER)) throw new TypeError('Invalid amount');
  return Number(result);
}

// Units carry 6 decimal places, prices 4, and quote-unit-to-dollar rates 10.
export const UNIT_PLACES = 6;
export const PRICE_PLACES = 4;
export const RATE_PLACES = 10;
// units x 10^6 times price x 10^4 times rate x 10^10 is US cents x 10^18.
const CENTS_SCALE = 10n ** BigInt(UNIT_PLACES + PRICE_PLACES + RATE_PLACES - 2);
const ONE_RATE = 10n ** BigInt(RATE_PLACES);

// What a quantity of units at a price costs in US cents, the price in the quote's own unit and
// rate the dollars one quote unit is worth, all scaled; rounded down, up and to the nearest cent
// (halves up).
export function quoteCostCents(units: bigint, priceTicks: bigint, rate: bigint = ONE_RATE): { floor: bigint; ceil: bigint; nearest: bigint } {
  const product = units * priceTicks * rate;
  return { floor: product / CENTS_SCALE, ceil: (product + CENTS_SCALE - 1n) / CENTS_SCALE, nearest: (product + CENTS_SCALE / 2n) / CENTS_SCALE };
}

// The most units, scaled, that cost no more than sizeCents at the price and rate.
export const unitsForCents = (sizeCents: number, priceTicks: bigint, rate: bigint = ONE_RATE) => BigInt(sizeCents) * CENTS_SCALE / (priceTicks * rate);

// A scaled value as a plain decimal number.
export const unscaled = (value: bigint, places: number) => {
  const text = value.toString().padStart(places + 1, '0');
  return Number(`${text.slice(0, -places)}.${text.slice(-places)}`);
};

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
  const cost = quoteCostCents(units, price);
  if (cost.ceil > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('Order exceeds a limit');
  return {
    units: Number(unitsText),
    limitRate: Number(priceText),
    notionalCeilingCents: Number(cost.ceil),
    notionalFloorCents: Number(cost.floor),
  };
}
