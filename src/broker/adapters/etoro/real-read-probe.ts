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
const positiveId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function portfolioCount(answer: unknown) {
  const portfolio = object(object(answer)?.clientPortfolio);
  if (!Array.isArray(portfolio?.positions) || !Array.isArray(portfolio.mirrors)) return null;
  const seen = new Set<number>();
  const list = (positions: unknown) => Array.isArray(positions) && positions.every(value => {
    const row = object(value);
    const id = row?.positionID ?? row?.positionId;
    if (!positiveId(id) || (row?.positionID != null && row.positionId != null && row.positionId !== id)) return false;
    seen.add(id);
    return true;
  });
  // The same position can appear in the main and copy lists. An unreadable ID prevents deduplication.
  if (!list(portfolio.positions) || !portfolio.mirrors.every(mirror => list(object(mirror)?.positions))) return null;
  return { positionCount: seen.size };
}

function eligibilityRows(answer: unknown): unknown[] {
  const row = object(answer);
  if (lower(row?.currency) !== 'usd' || !Array.isArray(row?.eligibilities)) throw new TypeError('Incomplete eligibility');
  return row.eligibilities;
}

function configuration(value: unknown) {
  const row = object(value);
  const settlement = lower(row?.settlementType)?.replaceAll('_', '');
  const direction = lower(row?.direction);
  const leverages = row?.leverageValues;
  if (!settlement || !['real', 'cfd', 'realfutures', 'margintrade'].includes(settlement)) return null;
  return {
    settlement, direction, leverages: Array.isArray(leverages) && leverages.every(positiveId) ? leverages : null,
    potential: row?.isPotential, amount: positive(row?.minPositionAmount),
  };
}

function eligibilityFor(rows: readonly unknown[], symbol: string) {
  const matches = rows.map(object).filter(row => lower(row?.symbol) === symbol.toLowerCase());
  const row = matches.length === 1 ? matches[0] : null;
  const instrumentId = row?.instrumentId;
  if (!row || !positiveId(instrumentId)) return null;
  const units = lower(row.unitsQuantityType);
  const exposure = positive(row.minPositionExposure);
  const configurations = Array.isArray(row.leverageConfigs) ? row.leverageConfigs.map(configuration) : null;
  const known = configurations?.every(config => config !== null) ? configurations : null;
  const settlement = (kind: 'real' | 'cfd') => {
    const unknown = { status: 'not-reported', minimumUsd: null };
    if (!known) return unknown;
    const relevant = known.filter(config => config.settlement === kind && config.direction !== 'short');
    if (relevant.some(config => config.direction !== 'long' || config.leverages === null)) return unknown;
    const offers = relevant.filter(config => config.leverages?.includes(1));
    if (offers.length === 0) return { status: 'not-listed', minimumUsd: null };
    if (offers.length !== 1) return unknown;
    const { potential, amount } = offers[0];
    if (typeof potential !== 'boolean') return unknown;
    return {
      status: potential ? 'may-require-questionnaire' : 'available',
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

function costQuote(answer: unknown, instrumentId: number, symbol: string, london: boolean) {
  const replySymbol = object(answer)?.symbol;
  if (replySymbol != null && lower(replySymbol) !== symbol.toLowerCase()) throw new TypeError('Incomplete costs');
  const { charges } = parseCostQuote(answer, instrumentId);
  const kinds = new Set(charges.map(charge => charge.kind));
  if (charges.some(charge => lower(charge.currency) !== 'usd') || kinds.size !== charges.length) throw new TypeError('Incomplete costs');
  const required = london ? ['marketSpread', 'markup', 'transactionFee', 'sdrt'] : ['marketSpread', 'markup', 'transactionFee'];
  const unreported = required.filter(kind => !kinds.has(kind));
  return { status: unreported.length === 0 ? 'quoted' : 'partial', unreported,
    charges: charges.map(({ kind, amount }) => ({ kind, amountUsd: amount })) };
}

const incomplete = { error: { reason: 'unavailable-or-incomplete' } } as const;
async function checked<T>(read: () => Promise<T>): Promise<{ value: T } | typeof incomplete | { error: { reason: 'http'; status: number } }> {
  try {
    return { value: await read() };
  } catch (error) {
    // Even an errorCode could echo a value. Never persist provider text or thrown messages.
    return error instanceof BrokerStatusError ? { error: { reason: 'http', status: error.status } } : incomplete;
  }
}

export async function probeRealAccount(credentials: Credentials, onProbeRequestStart?: () => Promise<void>, onProbeEnter?: () => Promise<void>) {
  if (onProbeEnter) await onProbeEnter();
  // The one-time probe does not retry. Neither the route selection nor arming is a CLI option.
  const send = createTransport({ environment: 'real', retryGetOnRateLimit: false, onProbeRequestStart });
  const response = await checked(() => send({ ...real.portfolio(), credentials }));
  const portfolio = 'value' in response ? portfolioCount(response.value) ?? incomplete : response;
  const eligibility = 'value' in response
    ? await checked(async () => eligibilityRows(await send({ ...real.eligibility(), credentials, body: { symbols, currency: 'USD' } })))
    : { error: { reason: 'portfolio-unavailable' } };
  const rows = 'value' in eligibility ? eligibility.value : [];
  const bySymbol = symbols.map(symbol => eligibilityFor(rows, symbol));
  const resolvedIds = rows.map(object).filter(row => symbols.some(symbol => lower(row?.symbol) === symbol.toLowerCase())).map(row => row?.instrumentId);

  const stocks = [];
  let complete = 'positionCount' in portfolio && 'value' in eligibility;
  for (const [i, { symbol, market }] of WATCHLIST.entries()) {
    const candidate = bySymbol[i];
    const details = candidate && resolvedIds.filter(id => id === candidate.instrumentId).length === 1 ? candidate : null;
    const quote = details && costs ? await checked(async () => costQuote(await send({ ...costs, credentials, body: {
      action: 'open', transaction: 'buy', instrumentId: details.instrumentId, settlementType: 'real', orderType: 'mkt',
      leverage: 1, amount: amountUsd, orderCurrency: 'usd',
    } }), details.instrumentId, symbol, market === 'UK')) : { error: { reason: 'eligibility-unavailable' } };
    if (!details || details.openPermitted === null || details.fractionalUnits === null || details.w8Ben === 'not-reported' ||
      [details.realShares, details.cfd].some(item => item.status !== 'not-listed' && (item.status === 'not-reported' || item.minimumUsd === null)) ||
      !('value' in quote) || quote.value.status !== 'quoted') complete = false;
    stocks.push({ symbol, eligibility: details, costs: 'value' in quote ? quote.value : quote });
  }
  return {
    account: 'real',
    keyScope: 'not-verified',
    portfolio,
    eligibilityError: 'error' in eligibility ? eligibility.error : null,
    quoteBasis: { amountUsd, settlement: 'real', leverage: 1, orderType: 'market', separateConversionFee: 'not-reported-by-endpoint' },
    complete,
    stocks,
  };
}
