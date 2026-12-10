import type { BrokerAdapter } from '../../adapter.ts';
import { NotSentError } from '../../errors.ts';
import { IBKR, IBKR_CAPABILITIES, IBKR_COSTS, ibkrContractId, ibkrKey } from './venue.ts';

async function unavailable(): Promise<never> {
  throw new NotSentError('IBKR offline adapter is not enabled');
}

export function createDisabledIbkrBroker(): BrokerAdapter {
  return Object.freeze({
    venue: IBKR,
    capabilities: IBKR_CAPABILITIES,
    costs: IBKR_COSTS,
    key: ibkrKey,
    native: ibkrContractId,
    portfolio: unavailable,
    eligibility: unavailable,
    open: unavailable,
    lookupOpen: unavailable,
    close: unavailable,
    lookupClose: unavailable,
    closedPositions: unavailable,
    cancel: unavailable,
    editStops: unavailable,
    search: unavailable,
    instruments: unavailable,
    rates: unavailable,
    candles: unavailable,
  });
}
