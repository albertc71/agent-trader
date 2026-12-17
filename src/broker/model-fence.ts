// Model data fence: keeps Saxo market, account, position and order values off all AI models.
import { containsSerializedCodeOnlySnapshot, isCodeOnlySnapshot } from '../market/snapshot.ts';

export class SaxoModelFenceError extends Error {
  constructor(message = 'Saxo data is code-only and cannot be sent to any AI model') {
    super(message);
    this.name = 'SaxoModelFenceError';
  }
}

const SAXO_KEY_PATTERN = /\bsaxo:[1-9]\d*\b/i;
const SAXO_WIRE_KEYS = new Set([
  'AccountKey',
  'ClientKey',
  'AccountSubType',
  'CashAvailableForTrading',
  'EstimatedCashRequired',
  'PreTradeDisclaimers',
  'DelayedByMinutes',
  'TickSizeScheme',
  'ManualOrder',
  'RelatedOpenOrders',
  'MarginCollateralNotAvailable',
  'UseCashPositionsAsMarginCollateral',
  'IsMarginTradingAllowed',
]);
const SAXO_TEXT_MARKERS = [
  '"venue":"saxo"',
  '"source":"saxo"',
  '"venue": "saxo"',
  '"source": "saxo"',
  '"owner":"saxo-sim"',
  '"owner": "saxo-sim"',
  '"owner":"saxo-sim-recorded"',
  '"owner": "saxo-sim-recorded"',
  '"owner":"saxo-live"',
  '"owner": "saxo-live"',
  '"owner":"saxo-live-recorded"',
  '"owner": "saxo-live-recorded"',
  '"AccountKey"',
  '"ClientKey"',
  '"AccountSubType"',
  '"CashAvailableForTrading"',
  '"EstimatedCashRequired"',
  '"PreTradeDisclaimers"',
  '"ManualOrder"',
];

export function containsSaxoData(value: unknown, seen = new Set<unknown>()): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') {
    if (SAXO_KEY_PATTERN.test(value)) return true;
    if (containsSerializedCodeOnlySnapshot(value)) return true;
    return SAXO_TEXT_MARKERS.some(marker => value.includes(marker));
  }
  if (typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (isCodeOnlySnapshot(value)) return true;
  if (Array.isArray(value)) return value.some(item => containsSaxoData(item, seen));

  const record = value as Record<string, unknown>;
  if (record.venue === 'saxo' || record.source === 'saxo' || record.owner === 'saxo-sim' || record.owner === 'saxo-sim-recorded' || record.owner === 'saxo-live' || record.owner === 'saxo-live-recorded') return true;
  for (const [k, v] of Object.entries(record)) {
    if (SAXO_WIRE_KEYS.has(k)) return true;
    if (containsSaxoData(v, seen)) return true;
  }
  return false;
}

export function assertNoSaxoDataForModel(value: unknown, context = 'model request'): void {
  if (containsSaxoData(value)) {
    throw new SaxoModelFenceError(`Blocked ${context}: Saxo market, account, position or order data cannot reach any AI model`);
  }
}
