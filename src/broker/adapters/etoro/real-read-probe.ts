import { BrokerStatusError } from '../../errors.ts';
import { WATCHLIST } from '../../../watchlist.ts';
import { parseCostQuote } from './broker.ts';
import { routesFor } from './routes.ts';
import { createTransport } from './transport.ts';
import type { Credentials } from './transport.ts';

const real = routesFor('real');
const costs = real.costs?.();
const amountUsd = 50;
const symbols = WATCHLIST.map(stock => stock.symbol);
const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : null;
const lower = (value: unknown) => typeof value === 'string' ? value.toLowerCase() : null;
const positive = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;

function portfolioCount(answer: unknown) {
  const positions = object(object(answer)?.clientPortfolio)?.positions;
  // The engine's portfolio parser discards positions it cannot identify. Count returned rows instead.
  if (!Array.isArray(positions) || !positions.every(object)) throw new TypeError('Incomplete portfolio');
  return { positionCount: positions.length };
}

function eligibilityRows(answer: unknown): unknown[] {
  const row = object(answer);
  if (lower(row?.currency) !== 'usd' || !Array.isArray(row?.eligibilities)) throw new TypeError('Incomplete eligibility');
  return row.eligibilities;
}

function eligibilityFor(rows: readonly unknown[], symbol: string) {
  const matches = rows.map(object).filter(row => lower(row?.symbol) === symbol.toLowerCase());
  const row = matches.length === 1 ? matches[0] : null;
  const instrumentId = row?.instrumentId;
  if (!row || typeof instrumentId !== 'number' || !Number.isSafeInteger(instrumentId) || instrumentId <= 0) return null;
  const units = lower(row.unitsQuantityType);
  const exposure = positive(row.minPositionExposure);
  const configurations = Array.isArray(row.leverageConfigs) ? row.leverageConfigs.map(object) : null;
  const settlement = (kind: 'real' | 'cfd') => {
    if (!configurations?.every(config => config && typeof config.settlementType === 'string' &&
      typeof config.direction === 'string' && Array.isArray(config.leverageValues))) return { status: 'not-reported', minimumUsd: null };
    const offers = configurations.filter(config => lower(config?.settlementType) === kind && lower(config?.direction) === 'long' &&
      Array.isArray(config?.leverageValues) && config.leverageValues.includes(1));
    if (offers.length === 0) return { status: 'not-listed', minimumUsd: null };
    const offer = offers.length === 1 ? offers[0] : null;
    const amount = positive(offer?.minPositionAmount);
    return {
      status: offer?.isPotential === false ? 'available' : offer?.isPotential === true ? 'may-require-questionnaire' : 'not-reported',
      minimumUsd: exposure !== null && amount !== null ? Math.max(exposure, amount) : null,
    };
  };
  return {
    instrumentId,
    openPermitted: typeof row.allowOpenPosition === 'boolean' ? row.allowOpenPosition : null,
    fractionalUnits: units === 'fractional' || units === 'fractionalunits' ? true : units === 'whole' || units === 'wholeunits' ? false : null,
    maxUnitsPerOrder: positive(row.maxUnitsPerOrder),
    w8Ben: row.requiresW8Ben === true ? 'required-for-instrument' : row.requiresW8Ben === false ? 'not-required'
      : row.requiresW8Ben === null ? 'not-applicable' : 'not-reported',
    realShares: settlement('real'),
    cfd: settlement('cfd'),
  };
}

function costQuote(answer: unknown, instrumentId: number, symbol: string) {
  const replySymbol = object(answer)?.symbol;
  if (replySymbol != null && lower(replySymbol) !== symbol.toLowerCase()) throw new TypeError('Incomplete costs');
  const { charges } = parseCostQuote(answer, instrumentId);
  if (charges.some(charge => lower(charge.currency) !== 'usd') || new Set(charges.map(charge => charge.kind)).size !== charges.length) {
    throw new TypeError('Incomplete costs');
  }
  return { status: charges.some(charge => charge.kind === 'marketSpread') ? 'quoted' : 'missing-market-spread',
    charges: charges.map(({ kind, amount }) => ({ kind, amountUsd: amount })) };
}

async function checked<T>(read: () => Promise<T>): Promise<{ value: T } | { error: { reason: 'http'; status: number } | { reason: 'unavailable-or-incomplete' } }> {
  try {
    return { value: await read() };
  } catch (error) {
    // Even an errorCode could echo a value. Never persist provider text or thrown messages.
    return { error: error instanceof BrokerStatusError ? { reason: 'http', status: error.status } : { reason: 'unavailable-or-incomplete' } };
  }
}

export async function probeRealAccount(credentials: Credentials) {
  // The one-time probe does not retry. Neither the route selection nor arming is a CLI option.
  const send = createTransport({ environment: 'real', retryGetOnRateLimit: false });
  const portfolio = await checked(async () => portfolioCount(await send({ ...real.portfolio(), credentials })));
  const eligibility = 'value' in portfolio
    ? await checked(async () => eligibilityRows(await send({ ...real.eligibility(), credentials, body: { symbols, currency: 'USD' } })))
    : { error: { reason: 'portfolio-unavailable' } };

  const stocks = [];
  let complete = 'value' in eligibility;
  for (const symbol of symbols) {
    const details = 'value' in eligibility ? eligibilityFor(eligibility.value, symbol) : null;
    const quote = details && costs ? await checked(async () => costQuote(await send({ ...costs, credentials, body: {
      action: 'open', transaction: 'buy', instrumentId: details.instrumentId, settlementType: 'real', orderType: 'mkt',
      leverage: 1, amount: amountUsd, orderCurrency: 'usd',
    } }), details.instrumentId, symbol)) : { error: { reason: 'eligibility-unavailable' } };
    if (!details || details.openPermitted === null || details.fractionalUnits === null || details.w8Ben === 'not-reported' ||
      [details.realShares, details.cfd].some(item => item.status !== 'not-listed' && (item.status === 'not-reported' || item.minimumUsd === null)) ||
      !('value' in quote) || quote.value.status !== 'quoted') complete = false;
    stocks.push({ symbol, eligibility: details, costs: 'value' in quote ? quote.value : quote });
  }
  return {
    account: 'real',
    keyScope: 'not-verified',
    portfolio: 'value' in portfolio ? portfolio.value : portfolio,
    eligibilityError: 'error' in eligibility ? eligibility.error : null,
    quoteBasis: { amountUsd, settlement: 'real', leverage: 1, orderType: 'market', separateConversionFee: 'not-reported-by-endpoint' },
    complete,
    stocks,
  };
}
