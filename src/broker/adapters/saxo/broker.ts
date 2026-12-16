// Saxo UK OpenAPI BrokerAdapter<number>: translates Saxo OpenAPI responses into adapter.ts
// shapes, enforces ManualOrder: false, single 3-order IOC brackets, tick rounding,
// PreTradeDisclaimers blocking (no auto-accept), DelayedByMinutes live buy rejection,
// safe closes (cancel related orders + confirm terminal/fills before Sell), and reconciliation
// via /port/v1/orders/me and /cs/v1/audit/orderactivities.
import { randomUUID } from 'node:crypto';
import type {
  BrokerAdapter,
  Candle,
  CandleInterval,
  CandleReply,
  ClosedPosition,
  CloseState,
  CostCharge,
  CostQuote,
  Eligibility,
  Fill,
  HeldOrder,
  Instrument,
  InstrumentKey,
  OpenOrder,
  OpenState,
  Portfolio,
  Rate,
  VenueExit,
} from '../../adapter.ts';
import { BrokerUnconfirmedError, NotSentError } from '../../errors.ts';
import { decimalCents, scaledDecimal, unscaled } from '../../../money.ts';
import { saxoRoutes } from './routes.ts';
import { extractPreTradeDisclaimers, SaxoStatusError } from './transport.ts';
import type { SaxoCredentials, SaxoSend } from './transport.ts';
import { saxoKey, saxoUic, saxoVenue } from './venue.ts';
import type { SaxoEnvironment } from './venue.ts';

export interface SaxoVault {
  read(): Promise<SaxoCredentials>;
  write(): Promise<SaxoCredentials>;
}

export interface SaxoTickSchemeElement {
  HighPrice: number;
  TickSize: number;
}

export interface SaxoInstrumentFormat {
  Decimals?: number;
  TickSize?: number;
  TickSizeScheme?: {
    DefaultTickSize?: number;
    Elements?: SaxoTickSchemeElement[];
  };
}

export interface SaxoBrokerOptions {
  send: SaxoSend;
  vault: SaxoVault;
  environment?: SaxoEnvironment;
  accountKey?: string;
  clientKey?: string;
  now?: () => number;
  // Called when LIVE returns a delayed quote, which the session treats as a lost market-data entitlement.
  onDelayedQuote?: (uic: number, delayedByMinutes: number | null) => void;
}

const PRICE_SCALE = 10;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const positiveNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;
const nonNegNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const record = (value: unknown): Record<string, any> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : null;
const isoTime = (value: unknown): string | null => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(Date.parse(value)).toISOString() : null;
const unconfirmed = (reason: string) => new BrokerUnconfirmedError(reason, 'Saxo');

// A list answer without its Data array is a failed lookup, never an empty list: an empty list would let
// reconciliation conclude that a position or order is gone.
// id: where absence from the list concludes something, a row that cannot be identified fails it too.
function listRows(answer: unknown, id?: 'OrderId' | 'PositionId'): any[] {
  const data = answer && typeof answer === 'object' ? (answer as { Data?: unknown }).Data : undefined;
  if (!Array.isArray(data)) throw new TypeError('Incomplete Saxo list answer');
  if (id && !data.every(row => parseSaxoIntId((row as Record<string, unknown> | null)?.[id]) !== null)) throw new TypeError(`Saxo list row without a usable ${id}`);
  return data;
}

// History rows come nested under ClosedPosition or flat.
function closedPositionId(row: Record<string, any>): number | null {
  const closed = record(row.ClosedPosition) ?? row;
  return parseSaxoIntId(closed.OpeningPositionId ?? row.PositionId ?? closed.PositionId ?? closed.ClosedPositionId);
}

// A row that names no position could be the one asked about, so it fails the read.
function historyRows(answer: unknown): Record<string, any>[] {
  const rows = listRows(answer).map(record);
  if (!rows.every((row): row is Record<string, any> => !!row && closedPositionId(row) !== null)) throw new TypeError('Saxo closed position without a usable identity');
  return rows;
}

// Rejects fractional, zero, negative, or non-numeric Saxo order/position ids.
export function parseSaxoIntId(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value)) {
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

export function tickSizeForPrice(price: number, format: SaxoInstrumentFormat): { tick: number; decimals: number } {
  if (!positiveNumber(price)) throw new NotSentError('Invalid Saxo price');
  const decimals = Number.isInteger(format.Decimals) && format.Decimals! >= 0 && format.Decimals! <= 8
    ? format.Decimals!
    : null;
  let tick: number | null = null;
  const scheme = format.TickSizeScheme;
  if (scheme && Array.isArray(scheme.Elements) && scheme.Elements.length > 0) {
    const sorted = [...scheme.Elements]
      .filter(el => el && positiveNumber(el.HighPrice) && positiveNumber(el.TickSize))
      .sort((a, b) => a.HighPrice - b.HighPrice);
    const hit = sorted.find(el => price <= el.HighPrice);
    if (hit) tick = hit.TickSize;
    else if (positiveNumber(scheme.DefaultTickSize)) tick = scheme.DefaultTickSize;
  }
  if (tick === null && positiveNumber(format.TickSize)) tick = format.TickSize;
  if (tick === null && decimals !== null) tick = Number((10 ** -decimals).toFixed(decimals));
  if (tick === null || !positiveNumber(tick)) throw new NotSentError('No readable Saxo tick size for instrument');

  const inferredDecimals = decimals ?? Math.min(8, (String(tick).split('.')[1] ?? '').length);
  return { tick, decimals: inferredDecimals };
}

export function roundSaxoPrice(price: number, format: SaxoInstrumentFormat, mode: 'down' | 'up'): number {
  const { tick, decimals } = tickSizeForPrice(price, format);
  const priceScaled = scaledDecimal(price, PRICE_SCALE, false);
  const tickScaled = scaledDecimal(tick, PRICE_SCALE, false);
  if (!tickScaled.exact || tickScaled.value <= 0n) throw new NotSentError('Invalid Saxo tick precision');

  let units = priceScaled.value / tickScaled.value;
  if (mode === 'up' && (!priceScaled.exact || priceScaled.value % tickScaled.value !== 0n)) units += 1n;
  let roundedScaled = units * tickScaled.value;

  // Rounding across a TickSizeScheme threshold can land in a different tick band; re-align if needed.
  let rounded = unscaled(roundedScaled, PRICE_SCALE);
  if (rounded > 0) {
    const band = tickSizeForPrice(rounded, format);
    if (band.tick !== tick) {
      const bandTickScaled = scaledDecimal(band.tick, PRICE_SCALE, false).value;
      const bandUnits = roundedScaled / bandTickScaled + (mode === 'up' && roundedScaled % bandTickScaled !== 0n ? 1n : 0n);
      roundedScaled = bandUnits * bandTickScaled;
      rounded = unscaled(roundedScaled, PRICE_SCALE);
    }
  }

  const decimalStep = 10n ** BigInt(PRICE_SCALE - decimals);
  if (roundedScaled <= 0n || roundedScaled % decimalStep !== 0n) {
    throw new NotSentError(`Rounded price ${rounded} violates Decimals=${decimals}`);
  }
  return Number(rounded.toFixed(decimals));
}

export interface SaxoOrderLeg {
  AccountKey: string;
  Uic: number;
  AssetType: 'Stock';
  BuySell: 'Buy' | 'Sell';
  OrderType: 'Limit' | 'Stop' | 'Market';
  Amount: number;
  OrderPrice?: number;
  OrderDuration: { DurationType: 'ImmediateOrCancel' | 'GoodTillCancel' | 'DayOrder' };
  ManualOrder: false;
  ExternalReference: string;
  PositionId?: number;
  Orders?: SaxoOrderLeg[];
}

export function buildSaxoBuyOrder(params: {
  accountKey: string;
  uic: number;
  units: number;
  limitRate: number;
  stopLossRate: number;
  takeProfitRate: number;
  format: SaxoInstrumentFormat;
  externalReference: string;
}): SaxoOrderLeg {
  const { accountKey, uic, units, limitRate, stopLossRate, takeProfitRate, format, externalReference } = params;
  if (!Number.isSafeInteger(uic) || uic <= 0) throw new NotSentError('Invalid Saxo Uic');
  if (!Number.isSafeInteger(units) || units < 1) throw new NotSentError('Saxo stocks require whole-share Amount >= 1');
  if (!UUID.test(externalReference) || externalReference.length > 50) throw new NotSentError('Invalid ExternalReference UUID');

  const roundedLimit = roundSaxoPrice(limitRate, format, 'down');
  const roundedStop = roundSaxoPrice(stopLossRate, format, 'down');
  const roundedTarget = roundSaxoPrice(takeProfitRate, format, 'up');
  if (!(roundedStop > 0 && roundedStop < roundedLimit && roundedLimit < roundedTarget)) {
    throw new NotSentError('Rounded Saxo stop, limit and target are out of order');
  }

  const stopRef = `${externalReference}:sl`;
  const targetRef = `${externalReference}:tp`;
  if (stopRef.length > 50 || targetRef.length > 50) throw new NotSentError('Related ExternalReference exceeds 50 chars');

  return {
    AccountKey: accountKey,
    Uic: uic,
    AssetType: 'Stock',
    BuySell: 'Buy',
    OrderType: 'Limit',
    Amount: units,
    OrderPrice: roundedLimit,
    OrderDuration: { DurationType: 'ImmediateOrCancel' },
    ManualOrder: false,
    ExternalReference: externalReference,
    Orders: [
      {
        AccountKey: accountKey,
        Uic: uic,
        AssetType: 'Stock',
        BuySell: 'Sell',
        OrderType: 'Stop',
        Amount: units,
        OrderPrice: roundedStop,
        OrderDuration: { DurationType: 'GoodTillCancel' },
        ManualOrder: false,
        ExternalReference: stopRef,
      },
      {
        AccountKey: accountKey,
        Uic: uic,
        AssetType: 'Stock',
        BuySell: 'Sell',
        OrderType: 'Limit',
        Amount: units,
        OrderPrice: roundedTarget,
        OrderDuration: { DurationType: 'GoodTillCancel' },
        ManualOrder: false,
        ExternalReference: targetRef,
      },
    ],
  };
}

function normalizeSymbolForSearch(symbol: string): string {
  const upper = symbol.trim().toUpperCase();
  return upper.endsWith('.L') ? upper.slice(0, -2) : upper;
}

function matchesSaxoSymbol(saxoSymbol: unknown, targetSymbol: string): boolean {
  if (typeof saxoSymbol !== 'string') return false;
  const target = targetSymbol.trim().toUpperCase();
  const actual = saxoSymbol.trim().toUpperCase();
  if (actual === target) return true;
  if (target.endsWith('.L')) {
    const base = target.slice(0, -2);
    return actual === `${base}:XLON` || actual === `${base}.XLON` || actual === `${base}:LSE` || actual === base;
  }
  const colon = actual.indexOf(':');
  return colon > 0 && actual.slice(0, colon) === target && !actual.endsWith(':XLON') && !actual.endsWith(':LSE');
}

function extractFormat(detail: Record<string, any> | null): SaxoInstrumentFormat {
  if (!detail) return {};
  const fmt = record(detail.Format);
  const orderSetting = record(detail.OrderSetting);
  const scheme = record(fmt?.TickSizeScheme ?? detail.TickSizeScheme);
  return {
    Decimals: typeof fmt?.Decimals === 'number' ? fmt.Decimals : typeof detail.Decimals === 'number' ? detail.Decimals : undefined,
    TickSize: typeof orderSetting?.TickSize === 'number' ? orderSetting.TickSize
      : typeof fmt?.TickSize === 'number' ? fmt.TickSize
      : typeof detail.TickSize === 'number' ? detail.TickSize : undefined,
    TickSizeScheme: scheme ? {
      DefaultTickSize: typeof scheme.DefaultTickSize === 'number' ? scheme.DefaultTickSize : undefined,
      Elements: Array.isArray(scheme.Elements) ? scheme.Elements : undefined,
    } : undefined,
  };
}

const WORKING_STATUSES = new Set(['working', 'placed', 'pending', 'inprogress', 'parked', 'unplaced']);
const CANCELLED_STATUSES = new Set(['cancelled', 'expired', 'doneforday']);
const REJECTED_STATUSES = new Set(['rejected', 'failed']);
const FILLED_STATUSES = new Set(['filled', 'finalfill']);

function lowerStr(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function venueExitFrom(closeRate: number, stopLossRate: number | null, takeProfitRate: number | null): VenueExit {
  if (stopLossRate !== null && closeRate <= stopLossRate) return 'stop-loss';
  if (takeProfitRate !== null && closeRate >= takeProfitRate) return 'take-profit';
  return 'other';
}

export function createSaxoBroker({
  send,
  vault,
  environment = 'sim',
  accountKey: initialAccountKey,
  clientKey: initialClientKey,
  now = Date.now,
  onDelayedQuote,
}: SaxoBrokerOptions) {
  let cachedAccountKey: string | null = initialAccountKey ?? null;
  let cachedClientKey: string | null = initialClientKey ?? null;
  const formatCache = new Map<number, SaxoInstrumentFormat>();
  const blockedByDisclaimer = new Set<number>();

  async function writeCredentials(): Promise<SaxoCredentials> {
    try { return await vault.write(); } catch (error) {
      // A session refusal names its own state (paused, unconfirmed) so the journal shows why.
      throw error instanceof NotSentError ? error : new NotSentError('Saxo write credentials unavailable');
    }
  }

  // Every failure before the first order write is guaranteed not sent, so the journal records refused rather than stuck unknown.
  async function preWriteStep<T>(label: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof NotSentError) throw error;
      throw new NotSentError(`Saxo ${label} failed before order write: ${error instanceof Error ? error.message : 'failed'}`);
    }
  }

  function ownUic(key: InstrumentKey): number {
    const uic = saxoUic(key);
    if (uic === null) throw new NotSentError(`${String(key)} is not a Saxo instrument`);
    return uic;
  }

  async function ensureAccount(creds: SaxoCredentials): Promise<{ accountKey: string; clientKey: string }> {
    if (cachedAccountKey && cachedClientKey) return { accountKey: cachedAccountKey, clientKey: cachedClientKey };
    if (!cachedClientKey) {
      const client = record(await send({ ...saxoRoutes.clientsMe(), credentials: creds }));
      if (!client || typeof client.ClientKey !== 'string' || !client.ClientKey) throw new NotSentError('Saxo ClientKey unavailable');
      cachedClientKey = client.ClientKey;
    }
    if (!cachedAccountKey) {
      const accounts = record(await send({ ...saxoRoutes.accountsMe(), credentials: creds }));
      const list = Array.isArray(accounts?.Data) ? accounts.Data.map(record).filter((a): a is Record<string, any> => !!a) : [];
      const active = list.filter(a => a.Active !== false && typeof a.AccountKey === 'string' && a.AccountKey.length > 0);
      const defaults = active.filter(a => a.IsDefault === true);
      if (defaults.length > 1) throw new NotSentError('Multiple default Saxo accounts returned; configure accountKey');
      const chosen = defaults.length === 1 ? defaults[0] : active.length === 1 ? active[0] : null;
      if (!chosen || typeof chosen.AccountKey !== 'string') {
        throw new NotSentError(active.length > 1
          ? 'Multiple active Saxo accounts and none marked default; configure accountKey'
          : 'Saxo AccountKey unavailable');
      }
      cachedAccountKey = chosen.AccountKey;
    }
    return { accountKey: cachedAccountKey, clientKey: cachedClientKey };
  }

  async function fetchFormat(uic: number, accountKey: string, creds: SaxoCredentials): Promise<SaxoInstrumentFormat> {
    const cached = formatCache.get(uic);
    if (cached) return cached;
    const detail = record(await send({ ...saxoRoutes.instrumentDetail(uic, accountKey), credentials: creds }));
    const fmt = extractFormat(detail);
    if (fmt.Decimals === undefined && fmt.TickSize === undefined && !fmt.TickSizeScheme) {
      throw new NotSentError(`Saxo instrument ${uic} lacks tick/decimal format`);
    }
    formatCache.set(uic, fmt);
    return fmt;
  }

  async function handleDisclaimers(
    uic: number,
    accountKey: string,
    disc: { context: string | null; tokens: readonly string[] },
    creds: SaxoCredentials,
  ): Promise<never> {
    blockedByDisclaimer.add(uic);
    const label = disc.tokens.length > 0
      ? disc.tokens.join(', ')
      : disc.context ?? 'unspecified';
    try {
      await send({
        ...saxoRoutes.disclaimers({
          ...(disc.tokens.length > 0 ? { disclaimerTokens: disc.tokens } : {}),
          ...(disc.context ? { context: disc.context } : {}),
          uic,
          accountKey,
        }),
        credentials: creds,
      });
    } catch (fetchError) {
      const why = fetchError instanceof Error ? fetchError.message : 'lookup failed';
      throw new NotSentError(`Blocked by Saxo PreTradeDisclaimers (${label}); disclaimer fetch failed: ${why}`);
    }
    throw new NotSentError(`Blocked by Saxo PreTradeDisclaimers (${label}); never auto-accepted`);
  }

  async function fetchLivePriceCheck(uic: number, accountKey: string, creds: SaxoCredentials): Promise<void> {
    if (environment !== 'live') return;
    const response = record(await send({ ...saxoRoutes.infoPrices([uic], accountKey), credentials: creds }));
    const list = Array.isArray(response?.Data) ? response.Data.map(record).filter((r): r is Record<string, any> => !!r) : [];
    const match = list.find(item => parseSaxoIntId(item.Uic) === uic);
    if (!match) throw new NotSentError(`Live buy rejected: no infoprice for saxo:${uic}`);
    const quote = record(match.Quote);
    const delayed = quote?.DelayedByMinutes ?? match.DelayedByMinutes;
    if (typeof delayed !== 'number' || !Number.isFinite(delayed) || delayed > 0) {
      onDelayedQuote?.(uic, typeof delayed === 'number' && Number.isFinite(delayed) ? delayed : null);
      throw new NotSentError(`Live buy rejected: Saxo quote for saxo:${uic} is delayed (${String(delayed)} min)`);
    }
  }

  async function portfolio(): Promise<Portfolio> {
    const creds = await vault.read();
    const { accountKey } = await ensureAccount(creds);
    const [balancesRaw, positionsRaw, ordersRaw] = await Promise.all([
      send({ ...saxoRoutes.balancesMe(accountKey), credentials: creds }),
      send({ ...saxoRoutes.positionsMe(accountKey), credentials: creds }),
      send({ ...saxoRoutes.ordersMe({ accountKey }), credentials: creds }),
    ]);
    const balances = record(balancesRaw);
    const available = balances?.CashAvailableForTrading ?? balances?.CashBalance;
    if (typeof available !== 'number' || !Number.isFinite(available)) throw new TypeError('Incomplete Saxo balances');
    const cashCents = decimalCents(Math.max(0, available));

    const posRows = listRows(positionsRaw);
    const positions: Portfolio['positions'] = [];
    const seenPosIds = new Set<number>();
    for (const raw of posRows) {
      const row = record(raw);
      if (!row) throw new TypeError('Incomplete Saxo position');
      const positionId = parseSaxoIntId(row.PositionId);
      if (positionId === null) throw new TypeError('Non-integer Saxo position id');
      if (seenPosIds.has(positionId)) throw new TypeError('Duplicate Saxo position id');
      seenPosIds.add(positionId);
      const base = record(row.PositionBase) ?? row;
      const view = record(row.PositionView);
      const uic = parseSaxoIntId(base.Uic);
      const related = Array.isArray(base.RelatedOpenOrders) ? base.RelatedOpenOrders.map(record).filter((r): r is Record<string, any> => !!r) : [];
      const stopOrder = related.find(o => lowerStr(o.OpenOrderType ?? o.OrderType).includes('stop'));
      const limitOrder = related.find(o => lowerStr(o.OpenOrderType ?? o.OrderType) === 'limit');
      positions.push({
        positionId,
        instrument: uic !== null ? saxoKey(uic) : null,
        units: typeof base.Amount === 'number' && Number.isFinite(base.Amount) ? base.Amount : null,
        openRate: positiveNumber(base.OpenPrice) ? base.OpenPrice : null,
        stopLossRate: positiveNumber(stopOrder?.Price ?? stopOrder?.OrderPrice) ? (stopOrder!.Price ?? stopOrder!.OrderPrice) : positiveNumber(view?.StopLossPrice) ? view!.StopLossPrice : null,
        takeProfitRate: positiveNumber(limitOrder?.Price ?? limitOrder?.OrderPrice) ? (limitOrder!.Price ?? limitOrder!.OrderPrice) : positiveNumber(view?.TakeProfitPrice) ? view!.TakeProfitPrice : null,
      });
    }

    const orderRows = listRows(ordersRaw);
    const heldOrders: HeldOrder[] = [];
    for (const raw of orderRows) {
      const row = record(raw);
      if (!row) throw new TypeError('Incomplete Saxo order');
      const orderId = parseSaxoIntId(row.OrderId);
      if (orderId === null) throw new TypeError('Non-integer Saxo order id');
      if (lowerStr(row.BuySell) === 'buy' && positiveNumber(row.Amount) && positiveNumber(row.Price ?? row.OrderPrice)) {
        const price = (row.Price ?? row.OrderPrice) as number;
        heldOrders.push({ orderId, cents: decimalCents(row.Amount * price, true) });
      }
    }

    return { cashCents, heldOrders, positions };
  }

  async function eligibility(symbols: readonly string[]): Promise<Eligibility[]> {
    if (!Array.isArray(symbols) || symbols.length === 0) throw new TypeError('Symbols required');
    const creds = await vault.read();
    const { accountKey } = await ensureAccount(creds);
    const out: Eligibility[] = [];

    for (const symbol of symbols) {
      const found = await search(symbol);
      const match = found.length === 1 ? found[0] : found.find(item => matchesSaxoSymbol(item.symbol, symbol)) ?? null;
      if (!match) {
        out.push({
          symbol,
          instrument: null,
          canOpen: false,
          canClose: false,
          allowOpenPosition: false,
          allowEntryOrders: false,
          fractionalUnits: false,
          maxUnits: null,
          minimumCents: null,
          allowedOrderQuantityType: 'Units',
          unitsQuantityType: 'WholeUnits',
        });
        continue;
      }
      const detail = record(await send({ ...saxoRoutes.instrumentDetail(match.instrumentId, accountKey), credentials: creds }));
      if (!detail) {
        out.push({
          symbol,
          instrument: saxoKey(match.instrumentId),
          canOpen: false,
          canClose: false,
          allowOpenPosition: false,
          allowEntryOrders: false,
          fractionalUnits: false,
          maxUnits: null,
          minimumCents: null,
          allowedOrderQuantityType: 'Units',
          unitsQuantityType: 'WholeUnits',
        });
        continue;
      }
      formatCache.set(match.instrumentId, extractFormat(detail));
      const tradableAs = Array.isArray(detail.TradableAs) ? detail.TradableAs.map((v: unknown) => lowerStr(v)) : ['stock'];
      const isStock = tradableAs.includes('stock') || lowerStr(detail.AssetType) === 'stock';
      const isTradable = detail.IsTradable !== false && match.isCurrentlyTradable !== false;
      const orderSetting = record(detail.OrderSetting);
      const maxOrderSize = positiveNumber(orderSetting?.MaxOrderSize) ? Math.floor(orderSetting!.MaxOrderSize) : 10_000;
      const minOrderSize = nonNegNumber(orderSetting?.MinOrderSize) ? orderSetting!.MinOrderSize : 1;
      const minCents = minOrderSize > 1 && positiveNumber(match.currentRate) ? decimalCents(minOrderSize * match.currentRate, true) : 1;
      const disclaimerBlocked = blockedByDisclaimer.has(match.instrumentId);

      out.push({
        symbol,
        instrument: saxoKey(match.instrumentId),
        canOpen: isStock && isTradable && !disclaimerBlocked,
        canClose: isStock && isTradable,
        allowOpenPosition: isStock && isTradable && !disclaimerBlocked,
        allowEntryOrders: isStock && isTradable,
        fractionalUnits: false,
        maxUnits: maxOrderSize,
        minimumCents: minCents,
        allowedOrderQuantityType: 'Units',
        unitsQuantityType: 'WholeUnits',
      });
    }
    return out;
  }

  async function precheckBuy(order: OpenOrder, uic: number, accountKey: string, format: SaxoInstrumentFormat, creds: SaxoCredentials): Promise<{ response: Record<string, any>; roundedOrder: SaxoOrderLeg }> {
    const roundedOrder = buildSaxoBuyOrder({
      accountKey,
      uic,
      units: order.units,
      limitRate: order.limitRate,
      stopLossRate: order.stopLossRate,
      takeProfitRate: order.takeProfitRate,
      format,
      externalReference: '00000000-0000-4000-8000-000000000000',
    });
    const precheckBody = {
      AccountKey: accountKey,
      Uic: uic,
      AssetType: 'Stock',
      BuySell: 'Buy',
      OrderType: 'Limit',
      Amount: roundedOrder.Amount,
      OrderPrice: roundedOrder.OrderPrice,
      OrderDuration: { DurationType: 'ImmediateOrCancel' },
      ManualOrder: false,
      FieldGroups: ['Costs'],
    };
    let raw: Record<string, any> | null;
    try {
      raw = record(await send({ ...saxoRoutes.precheckOrder(), credentials: creds, body: precheckBody }));
    } catch (error) {
      if (error instanceof SaxoStatusError && (lowerStr(error.code) === 'pretradedisclaimers' || error.disclaimerTokens.length > 0 || error.disclaimerContext !== null)) {
        await handleDisclaimers(uic, accountKey, { context: error.disclaimerContext, tokens: error.disclaimerTokens }, creds);
      }
      throw error;
    }
    if (!raw) throw new NotSentError('Saxo precheck returned no readable response');
    const disc = extractPreTradeDisclaimers(raw);
    const errorCode = lowerStr(record(raw.ErrorInfo)?.ErrorCode);
    if (disc.hasDisclaimers || errorCode === 'pretradedisclaimers') {
      await handleDisclaimers(uic, accountKey, { context: disc.context, tokens: disc.tokens }, creds);
    }
    if (raw.ErrorInfo && lowerStr(raw.ErrorInfo.ErrorCode)) {
      throw new NotSentError(`Saxo precheck refused order: ${String(raw.ErrorInfo.ErrorCode)}`);
    }
    return { response: raw, roundedOrder };
  }

  async function quoteCosts(order: OpenOrder): Promise<CostQuote> {
    if (!order || !Number.isSafeInteger(order.units) || order.units < 1 || !positiveNumber(order.limitRate) ||
        !positiveNumber(order.stopLossRate) || !positiveNumber(order.takeProfitRate)) {
      throw new NotSentError('Invalid Saxo costs request');
    }
    const uic = ownUic(order.instrument);
    const creds = await vault.read();
    const { accountKey } = await ensureAccount(creds);
    const format = await fetchFormat(uic, accountKey, creds);
    const { response } = await precheckBuy(order, uic, accountKey, format, creds);
    const charges: CostCharge[] = [];
    const currency = typeof response.EstimatedCashRequiredCurrency === 'string' && response.EstimatedCashRequiredCurrency
      ? response.EstimatedCashRequiredCurrency
      : typeof response.Currency === 'string' && response.Currency ? response.Currency : 'USD';
    const costObj = record(response.Cost);
    const commissions = record(response.Commissions);
    const addCharge = (kind: string, amount: unknown, cur: unknown) => {
      if (nonNegNumber(amount)) charges.push({ kind, amount, currency: typeof cur === 'string' && cur ? cur : currency });
    };
    if (commissions) {
      addCharge('commission', commissions.Commission ?? commissions.Total, commissions.Currency);
      addCharge('fx', commissions.CurrencyConversionFee ?? commissions.ConversionFee, commissions.Currency);
      addCharge('stampDuty', commissions.StampDuty ?? commissions.Tax, commissions.Currency);
    }
    if (costObj) {
      addCharge('spread', costObj.SpreadCost ?? costObj.MarketSpread, costObj.Currency);
      addCharge('commission', costObj.Commission, costObj.Currency);
      addCharge('fx', costObj.ConversionCost, costObj.Currency);
      addCharge('stampDuty', costObj.Tax, costObj.Currency);
    }
    if (charges.length === 0 && nonNegNumber(response.EstimatedCommission)) {
      addCharge('commission', response.EstimatedCommission, currency);
    }
    return { charges };
  }

  async function open(order: OpenOrder, requestId: string, beforeWrite?: () => void): Promise<{ orderId: number }> {
    if (!order || typeof order.symbol !== 'string' || !Number.isSafeInteger(order.units) || order.units < 1 ||
        !positiveNumber(order.limitRate) || !positiveNumber(order.stopLossRate) || !positiveNumber(order.takeProfitRate) ||
        !(order.stopLossRate < order.limitRate && order.limitRate < order.takeProfitRate)) {
      throw new NotSentError('Invalid Saxo open order');
    }
    if (typeof requestId !== 'string' || !UUID.test(requestId) || requestId.length > 50) {
      throw new NotSentError('Invalid ExternalReference UUID');
    }
    const uic = ownUic(order.instrument);
    if (blockedByDisclaimer.has(uic)) {
      throw new NotSentError(`Unattended buys blocked for saxo:${uic} after PreTradeDisclaimers`);
    }
    const creds = await writeCredentials();
    const { accountKey } = await preWriteStep('account lookup', () => ensureAccount(creds));
    await preWriteStep('quote freshness check', () => fetchLivePriceCheck(uic, accountKey, creds));
    const format = await preWriteStep('instrument format lookup', () => fetchFormat(uic, accountKey, creds));

    // Precheck before buy placement; any PreTradeDisclaimers blocks before POST /trade/v2/orders.
    await preWriteStep('precheck', () => precheckBuy(order, uic, accountKey, format, creds));

    const body = buildSaxoBuyOrder({
      accountKey,
      uic,
      units: order.units,
      limitRate: order.limitRate,
      stopLossRate: order.stopLossRate,
      takeProfitRate: order.takeProfitRate,
      format,
      externalReference: requestId,
    });

    try {
      const response = record(await send({
        ...saxoRoutes.placeOrder(),
        credentials: creds,
        requestId,
        beforeWrite,
        body,
      }));
      const orderId = parseSaxoIntId(response?.OrderId);
      if (orderId === null) throw unconfirmed('accepted without an integer OrderId');
      if (Array.isArray(response?.Orders)) {
        for (const child of response.Orders) {
          if (parseSaxoIntId(record(child)?.OrderId) === null) throw unconfirmed('related order missing integer OrderId');
        }
      }
      return { orderId };
    } catch (error) {
      if (error instanceof SaxoStatusError && (lowerStr(error.code) === 'pretradedisclaimers' || error.disclaimerTokens.length > 0 || error.disclaimerContext !== null)) {
        await handleDisclaimers(uic, accountKey, { context: error.disclaimerContext, tokens: error.disclaimerTokens }, creds);
      }
      throw error;
    }
  }

  function extractOrderFill(activities: Record<string, any>[], fallbackPrice?: number): Fill | undefined {
    const fills = activities.filter(a => {
      const status = lowerStr(a.Status);
      return (status === 'fill' || status === 'finalfill' || status === 'partialfill' || status === 'filled') &&
        positiveNumber(a.FilledAmount ?? a.Amount) && positiveNumber(a.ExecutionPrice ?? a.AveragePrice ?? a.Price ?? fallbackPrice);
    });
    if (fills.length === 0) return undefined;
    let totalUnits = 0;
    let notional = 0;
    let fees = 0;
    let latestAt: string | null = null;
    for (const f of fills) {
      const units = (f.FilledAmount ?? f.Amount) as number;
      const price = (f.ExecutionPrice ?? f.AveragePrice ?? f.Price ?? fallbackPrice) as number;
      const at = isoTime(f.ActivityTime ?? f.ExecutionTime ?? f.DateTime) ?? new Date(now()).toISOString();
      const fee = nonNegNumber(f.Commission ?? f.Fee ?? f.FeesUsd) ? (f.Commission ?? f.Fee ?? f.FeesUsd) as number : 0;
      totalUnits += units;
      notional += units * price;
      fees += fee;
      if (latestAt === null || at > latestAt) latestAt = at;
    }
    if (!(totalUnits > 0) || !latestAt) return undefined;
    const conv = positiveNumber(fills[0].ConversionRate) ? fills[0].ConversionRate as number : 1;
    return { price: notional / totalUnits, units: totalUnits, at: latestAt, conversionRate: conv, feesUsd: fees };
  }

  async function lookupOrderStatus(
    query: { orderId?: number; externalReference?: string; expectedUic: number },
    creds: SaxoCredentials,
    accountKey: string,
  ): Promise<OpenState> {
    const ordersRaw = record(await send({
      ...saxoRoutes.ordersMe({ accountKey, ...(query.orderId !== undefined ? { orderId: query.orderId } : {}) }),
      credentials: creds,
    }));
    const openOrders = listRows(ordersRaw, 'OrderId').map(record).filter((r): r is Record<string, any> => !!r);
    const working = openOrders.find(row =>
      (query.orderId !== undefined && parseSaxoIntId(row.OrderId) === query.orderId) ||
      (query.externalReference !== undefined && row.ExternalReference === query.externalReference)
    );
    if (working) {
      const workingId = parseSaxoIntId(working.OrderId);
      if (workingId === null) return { state: 'unknown' };
      const uic = parseSaxoIntId(working.Uic);
      if (uic !== null && uic !== query.expectedUic) return { state: 'unknown' };
      const filled = nonNegNumber(working.FilledAmount) ? working.FilledAmount as number : 0;
      return filled > 0 ? { state: 'partial' } : { state: 'pending', waitingForMarket: false };
    }

    const auditRaw = record(await send({
      ...saxoRoutes.orderActivities({
        accountKey,
        ...(query.orderId !== undefined ? { orderId: query.orderId } : {}),
        ...(query.externalReference !== undefined ? { externalReference: query.externalReference } : {}),
      }),
      credentials: creds,
    }));
    const activities = (listRows(auditRaw, 'OrderId').map(record).filter((r): r is Record<string, any> => !!r))
      .filter(a =>
        (query.orderId !== undefined && parseSaxoIntId(a.OrderId) === query.orderId) ||
        (query.externalReference !== undefined && a.ExternalReference === query.externalReference)
      );
    if (activities.length === 0) return { state: 'unknown' };

    const activityOrderId = query.orderId ?? parseSaxoIntId(activities[0].OrderId);
    if (activityOrderId === null) return { state: 'unknown' };
    for (const a of activities) {
      const uic = parseSaxoIntId(a.Uic);
      if (uic !== null && uic !== query.expectedUic) return { state: 'unknown' };
    }

    const statuses = activities.map(a => lowerStr(a.Status));
    const fill = extractOrderFill(activities);
    const hasFill = fill !== undefined && fill.units > 0;
    if (!hasFill && statuses.some(s => REJECTED_STATUSES.has(s))) return { state: 'rejected', executed: false };
    if (!hasFill && statuses.some(s => CANCELLED_STATUSES.has(s))) return { state: 'cancelled', executed: false };
    if (!hasFill && statuses.some(s => WORKING_STATUSES.has(s))) return { state: 'pending', waitingForMarket: false };

    const isFinalFill = statuses.some(s => FILLED_STATUSES.has(s));
    const isTerminalPartial = !isFinalFill && hasFill && statuses.some(s => CANCELLED_STATUSES.has(s) || REJECTED_STATUSES.has(s));
    if (!isFinalFill && !isTerminalPartial) {
      return hasFill ? { state: 'partial' } : { state: 'unknown' };
    }

    const positionsRaw = record(await send({ ...saxoRoutes.positionsMe(accountKey), credentials: creds }));
    const openPositions = listRows(positionsRaw, 'PositionId').map(record).filter((r): r is Record<string, any> => !!r);
    const matchedOpenPos = openPositions.find(pos => {
      const base = record(pos.PositionBase) ?? pos;
      return parseSaxoIntId(base.SourceOrderId) === activityOrderId ||
        parseSaxoIntId(pos.PositionId) === parseSaxoIntId(activities.find(a => parseSaxoIntId(a.PositionId ?? a.RelatedPositionId) !== null)?.PositionId ?? activities.find(a => parseSaxoIntId(a.RelatedPositionId) !== null)?.RelatedPositionId);
    });
    if (matchedOpenPos) {
      const positionId = parseSaxoIntId(matchedOpenPos.PositionId);
      if (positionId === null) return { state: 'unknown' };
      return {
        state: isTerminalPartial ? 'partial-terminal' : 'filled',
        orderId: activityOrderId,
        positionId,
        ...(fill ? { fill } : {}),
      };
    }

    const closedPosId = activities.map(a => parseSaxoIntId(a.PositionId ?? a.RelatedPositionId)).find((id): id is number => id !== null) ?? null;
    if (closedPosId !== null) {
      const closedRaw = record(await send({ ...saxoRoutes.closedPositionsMe(accountKey), credentials: creds }));
      const closedList = historyRows(closedRaw);
      if (closedList.some(c => {
        const cc = record(c.ClosedPosition) ?? c;
        return parseSaxoIntId(cc.ClosedPositionId ?? cc.PositionId ?? c.PositionId ?? cc.OpeningPositionId) === closedPosId ||
          parseSaxoIntId(cc.SourceOrderId ?? c.SourceOrderId) === activityOrderId;
      })) {
        return { state: 'filled-closed', orderId: activityOrderId, positionId: closedPosId, ...(fill ? { fill } : {}) };
      }
      return {
        state: isTerminalPartial ? 'partial-terminal' : 'filled',
        orderId: activityOrderId,
        positionId: closedPosId,
        ...(fill ? { fill } : {}),
      };
    }
    return { state: 'unknown' };
  }

  async function lookupOpen(expected: { orderId: number; instrument: InstrumentKey; symbol?: string }): Promise<OpenState> {
    const uic = saxoUic(expected.instrument);
    const orderId = parseSaxoIntId(expected.orderId);
    if (uic === null || orderId === null) return { state: 'unknown' };
    const creds = await vault.read();
    const { accountKey } = await ensureAccount(creds);
    return lookupOrderStatus({ orderId, expectedUic: uic }, creds, accountKey);
  }

  async function reconcileByExternalReference(externalReference: string, expected: { instrument: InstrumentKey }): Promise<OpenState> {
    const uic = saxoUic(expected.instrument);
    if (uic === null || typeof externalReference !== 'string' || !externalReference || externalReference.length > 50) {
      return { state: 'unknown' };
    }
    const creds = await vault.read();
    const { accountKey } = await ensureAccount(creds);
    return lookupOrderStatus({ externalReference, expectedUic: uic }, creds, accountKey);
  }

  async function close(positionId: number, instrument: InstrumentKey, requestId: string, beforeWrite?: () => void): Promise<{ orderId: number }> {
    const posId = parseSaxoIntId(positionId);
    if (posId === null) throw new NotSentError('Invalid Saxo position id');
    const uic = ownUic(instrument);
    if (typeof requestId !== 'string' || !UUID.test(requestId) || requestId.length > 50) {
      throw new NotSentError('Invalid ExternalReference UUID');
    }
    const creds = await writeCredentials();
    const { accountKey } = await preWriteStep('account lookup', () => ensureAccount(creds));

    const readPosition = async () => {
      const positionsRaw = record(await send({ ...saxoRoutes.positionsMe(accountKey), credentials: creds }));
      const list = listRows(positionsRaw, 'PositionId').map(record).filter((r): r is Record<string, any> => !!r);
      return list.find(p => parseSaxoIntId(p.PositionId) === posId) ?? null;
    };

    const initialPos = await preWriteStep('position lookup', readPosition);
    if (!initialPos) throw new NotSentError(`Saxo position ${posId} is not open`);
    const initialBase = record(initialPos.PositionBase) ?? initialPos;
    if (parseSaxoIntId(initialBase.Uic) !== uic) throw new NotSentError(`Saxo position ${posId} is not saxo:${uic}`);
    const sourceOrderId = parseSaxoIntId(initialBase.SourceOrderId);
    const positionRelatedIds = new Set<number>(
      (Array.isArray(initialBase.RelatedOpenOrders) ? initialBase.RelatedOpenOrders : [])
        .map(o => parseSaxoIntId(record(o)?.OrderId))
        .filter((id): id is number => id !== null),
    );

    const readRelatedWorking = async (): Promise<number[]> => {
      const ordersRaw = record(await send({ ...saxoRoutes.ordersMe({ accountKey }), credentials: creds }));
      const orders = listRows(ordersRaw, 'OrderId').map(record).filter((r): r is Record<string, any> => !!r);
      const relatedIds: number[] = [];
      for (const ord of orders) {
        const oid = parseSaxoIntId(ord.OrderId);
        if (oid === null) throw new NotSentError('Non-integer Saxo order id in working orders');
        const status = lowerStr(ord.Status);
        if (status && !WORKING_STATUSES.has(status)) continue;
        const relatedPos = parseSaxoIntId(ord.RelatedPositionId ?? ord.PositionId);
        const parentOrd = parseSaxoIntId(ord.ParentOrderId);
        // Cancel only orders explicitly tied to this position or its opening order; never touch foreign orders.
        const matchesPos = relatedPos === posId ||
          (sourceOrderId !== null && parentOrd === sourceOrderId) ||
          positionRelatedIds.has(oid);
        if (matchesPos) relatedIds.push(oid);
      }
      return relatedIds;
    };

    // Guard both the related-order cancel and the close Sell with beforeWrite so HALT/kill stops cancel too.
    const toCancel = await preWriteStep('working orders lookup', readRelatedWorking);
    let protectionCancelled = false;
    if (toCancel.length > 0) {
      let deleteSent = false;
      try {
        await send({
          ...saxoRoutes.cancelOrders(toCancel, accountKey),
          credentials: creds,
          requestId: randomUUID(),
          beforeWrite: () => {
            beforeWrite?.();
            deleteSent = true;
          },
        });
        protectionCancelled = true;
      } catch (error) {
        if (!deleteSent) throw error;
        throw unconfirmed(`protection cancel failed after dispatch (${toCancel.join(', ')}): ${error instanceof Error ? error.message : 'failed'}`);
      }
    }

    let sellAmount: number;
    try {
      if (toCancel.length > 0) {
        const stillWorking = await readRelatedWorking();
        const remainingToCancel = toCancel.filter(id => stillWorking.includes(id));
        if (remainingToCancel.length > 0) {
          throw new Error(`related Saxo orders still working: ${remainingToCancel.join(', ')}`);
        }
        for (const oid of toCancel) {
          const auditRaw = record(await send({ ...saxoRoutes.orderActivities({ accountKey, orderId: oid }), credentials: creds }));
          const acts = (listRows(auditRaw, 'OrderId').map(record).filter((r): r is Record<string, any> => !!r))
            .filter(a => parseSaxoIntId(a.OrderId) === oid);
          const terminal = acts.some(a => {
            const s = lowerStr(a.Status);
            return CANCELLED_STATUSES.has(s) || FILLED_STATUSES.has(s) || REJECTED_STATUSES.has(s);
          });
          if (!terminal) throw new Error(`related Saxo order ${oid} not confirmed terminal after cancel`);
        }
      }

      // Re-read position after confirming related orders are terminal so partial/full protective fills are accounted for.
      const confirmedPos = await readPosition();
      if (!confirmedPos) throw new NotSentError(`Saxo position ${posId} already closed by related order`);
      const confirmedBase = record(confirmedPos.PositionBase) ?? confirmedPos;
      const parsedAmount = parseSaxoIntId(confirmedBase.Amount);
      if (parsedAmount === null) throw new Error(`Saxo position ${posId} has non-integer Amount`);
      sellAmount = parsedAmount;
    } catch (error) {
      if (error instanceof NotSentError && error.message.includes('already closed by related order')) throw error;
      if (protectionCancelled) {
        throw unconfirmed(`protection cancelled (${toCancel.join(', ')}) before close Sell: ${error instanceof Error ? error.message : 'failed'}`);
      }
      if (error instanceof NotSentError) throw error;
      throw new NotSentError(`Saxo close precheck failed before order write: ${error instanceof Error ? error.message : 'failed'}`);
    }

    try {
      const response = record(await send({
        ...saxoRoutes.placeOrder(),
        credentials: creds,
        requestId,
        beforeWrite,
        body: {
          AccountKey: accountKey,
          Uic: uic,
          AssetType: 'Stock',
          BuySell: 'Sell',
          OrderType: 'Market',
          Amount: sellAmount,
          OrderDuration: { DurationType: 'DayOrder' },
          ManualOrder: false,
          PositionId: posId,
          ExternalReference: requestId,
        },
      }));
      const orderId = parseSaxoIntId(response?.OrderId);
      if (orderId === null) throw unconfirmed('close accepted without an integer OrderId');
      return { orderId };
    } catch (error) {
      if (protectionCancelled && !(error instanceof BrokerUnconfirmedError)) {
        throw unconfirmed(`protection cancelled (${toCancel.join(', ')}) and Sell refused (${error instanceof Error ? error.message : 'failed'})`);
      }
      throw error;
    }
  }

  async function lookupClose(orderId: number): Promise<CloseState> {
    const id = parseSaxoIntId(orderId);
    if (id === null) return { state: 'unknown' };
    const creds = await vault.read();
    const { accountKey } = await ensureAccount(creds);
    const ordersRaw = record(await send({ ...saxoRoutes.ordersMe({ accountKey, orderId: id }), credentials: creds }));
    const openOrders = listRows(ordersRaw, 'OrderId').map(record).filter((r): r is Record<string, any> => !!r);
    const working = openOrders.find(o => parseSaxoIntId(o.OrderId) === id);
    if (working) {
      const filled = nonNegNumber(working.FilledAmount) ? working.FilledAmount as number : 0;
      return filled > 0 ? { state: 'partial' } : { state: 'pending' };
    }

    const auditRaw = record(await send({ ...saxoRoutes.orderActivities({ accountKey, orderId: id }), credentials: creds }));
    const activities = (listRows(auditRaw, 'OrderId').map(record).filter((r): r is Record<string, any> => !!r))
      .filter(a => parseSaxoIntId(a.OrderId) === id);
    if (activities.length === 0) return { state: 'unknown' };

    const statuses = activities.map(a => lowerStr(a.Status));
    const fill = extractOrderFill(activities);
    const hasFill = fill !== undefined && fill.units > 0;
    if (!hasFill && statuses.some(s => REJECTED_STATUSES.has(s))) return { state: 'rejected', executed: false };
    if (!hasFill && statuses.some(s => CANCELLED_STATUSES.has(s))) return { state: 'cancelled', executed: false };
    if (!hasFill && statuses.some(s => WORKING_STATUSES.has(s))) return { state: 'pending' };

    const isFinalFill = statuses.some(s => FILLED_STATUSES.has(s));
    const isTerminalPartial = !isFinalFill && hasFill && statuses.some(s => CANCELLED_STATUSES.has(s) || REJECTED_STATUSES.has(s));
    if (isTerminalPartial) return fill ? { state: 'terminal-partial', fill } : { state: 'terminal-partial' };
    if (!isFinalFill) return hasFill ? { state: 'partial' } : { state: 'unknown' };

    const positionId = activities.map(a => parseSaxoIntId(a.PositionId ?? a.RelatedPositionId)).find((pid): pid is number => pid !== null) ?? null;
    if (positionId === null) return { state: 'unknown' };
    const positionsRaw = record(await send({ ...saxoRoutes.positionsMe(accountKey), credentials: creds }));
    const openPositions = listRows(positionsRaw, 'PositionId').map(record).filter((r): r is Record<string, any> => !!r);
    const remains = openPositions.some(p => parseSaxoIntId(p.PositionId) === positionId);
    return {
      state: 'filled',
      positionId,
      remainingUnits: remains ? 1 : 0,
      ...(fill ? { fill } : {}),
    };
  }

  async function closedPositions(since: string): Promise<ClosedPosition[]> {
    const sinceMs = Date.parse(`${since}T00:00:00.000Z`);
    const creds = await vault.read();
    const { accountKey } = await ensureAccount(creds);
    const raw = record(await send({ ...saxoRoutes.closedPositionsMe(accountKey), credentials: creds }));
    const out: ClosedPosition[] = [];
    for (const row of historyRows(raw)) {
      const closed = record(row.ClosedPosition) ?? row;
      const positionId = closedPositionId(row);
      const uic = parseSaxoIntId(closed.Uic);
      const units = positiveNumber(closed.Amount) ? closed.Amount : null;
      const closeRate = positiveNumber(closed.ClosingPrice ?? closed.ClosePrice) ? (closed.ClosingPrice ?? closed.ClosePrice) as number : null;
      const closedAt = isoTime(closed.ExecutionTimeClose ?? closed.ClosedAt ?? closed.ClosingDate);
      const pnl = typeof closed.ClosedProfitLossInBaseCurrency === 'number' && Number.isFinite(closed.ClosedProfitLossInBaseCurrency)
        ? closed.ClosedProfitLossInBaseCurrency
        : typeof closed.ProfitLossOnTrade === 'number' && Number.isFinite(closed.ProfitLossOnTrade) ? closed.ProfitLossOnTrade : null;
      if (positionId === null || uic === null || units === null || closeRate === null || closedAt === null || pnl === null) continue;
      if (Number.isFinite(sinceMs) && Date.parse(closedAt) < sinceMs) continue;
      const stopLossRate = positiveNumber(closed.StopLossPrice) ? closed.StopLossPrice as number : null;
      const takeProfitRate = positiveNumber(closed.TakeProfitPrice) ? closed.TakeProfitPrice as number : null;
      const feesUsd = nonNegNumber(closed.CostClosingInBaseCurrency) ? closed.CostClosingInBaseCurrency as number : 0;
      out.push({
        positionId,
        instrument: saxoKey(uic),
        units,
        closeRate,
        closedAt,
        stopLossRate,
        takeProfitRate,
        exit: venueExitFrom(closeRate, stopLossRate, takeProfitRate),
        netProfitUsd: pnl,
        feesUsd,
      });
    }
    return out;
  }

  async function cancel(orderId: number, requestId: string, beforeWrite?: () => void): Promise<{ accepted: true }> {
    const id = parseSaxoIntId(orderId);
    if (id === null) throw new NotSentError('Invalid Saxo order id for cancel');
    if (typeof requestId !== 'string' || !UUID.test(requestId) || requestId.length > 50) {
      throw new NotSentError('Invalid Saxo request id');
    }
    const creds = await writeCredentials();
    const { accountKey } = await preWriteStep('account lookup', () => ensureAccount(creds));
    await send({ ...saxoRoutes.cancelOrders([id], accountKey), credentials: creds, requestId, beforeWrite });
    return { accepted: true };
  }

  async function editStops(positionId: number, stops: { stopLossRate?: number; takeProfitRate?: number }, requestId: string): Promise<{ accepted: true }> {
    const posId = parseSaxoIntId(positionId);
    if (posId === null) throw new NotSentError('Invalid Saxo position id for stop edit');
    if (stops.stopLossRate !== undefined && !positiveNumber(stops.stopLossRate)) throw new NotSentError('Invalid stop rate');
    if (stops.takeProfitRate !== undefined && !positiveNumber(stops.takeProfitRate)) throw new NotSentError('Invalid target rate');
    if (stops.stopLossRate === undefined && stops.takeProfitRate === undefined) throw new NotSentError('Invalid stop edit');
    if (typeof requestId !== 'string' || !UUID.test(requestId) || requestId.length > 50) {
      throw new NotSentError('Invalid Saxo request id');
    }

    const creds = await writeCredentials();
    const { accountKey } = await preWriteStep('account lookup', () => ensureAccount(creds));
    const orders = await preWriteStep('working orders lookup', async () =>
      listRows(await send({ ...saxoRoutes.ordersMe({ accountKey }), credentials: creds }), 'OrderId').map(record).filter((r): r is Record<string, any> => !!r));
    const related = orders.filter(o => parseSaxoIntId(o.RelatedPositionId ?? o.PositionId) === posId);

    const buildPatchBody = async (ord: Record<string, any> | undefined, newPrice: number, roundDir: 'up' | 'down', kindLabel: string) => {
      const orderId = parseSaxoIntId(ord?.OrderId);
      const uic = parseSaxoIntId(ord?.Uic);
      const amount = parseSaxoIntId(ord?.Amount);
      const buySell = typeof ord?.BuySell === 'string' && ord.BuySell ? ord.BuySell : null;
      const orderType = typeof ord?.OpenOrderType === 'string' && ord.OpenOrderType
        ? ord.OpenOrderType
        : typeof ord?.OrderType === 'string' && ord.OrderType ? ord.OrderType : null;
      const duration = record(ord?.Duration ?? ord?.OrderDuration);
      if (orderId === null || uic === null || amount === null || !buySell || !orderType || !duration || typeof duration.DurationType !== 'string') {
        throw new NotSentError(`No complete working Saxo ${kindLabel} order for position ${posId}`);
      }
      const fmt = await preWriteStep('instrument format lookup', () => fetchFormat(uic, accountKey, creds));
      return {
        AccountKey: accountKey,
        OrderId: orderId,
        AssetType: 'Stock' as const,
        Uic: uic,
        Amount: amount,
        BuySell: buySell,
        OrderType: orderType,
        OrderPrice: roundSaxoPrice(newPrice, fmt, roundDir),
        OrderDuration: duration,
        ManualOrder: false as const,
      };
    };

    const patches: Record<string, unknown>[] = [];
    if (stops.stopLossRate !== undefined) {
      const stopOrder = related.find(o => lowerStr(o.OpenOrderType ?? o.OrderType).includes('stop'));
      patches.push(await buildPatchBody(stopOrder, stops.stopLossRate, 'down', 'stop'));
    }
    if (stops.takeProfitRate !== undefined) {
      const limitOrder = related.find(o => lowerStr(o.OpenOrderType ?? o.OrderType) === 'limit');
      patches.push(await buildPatchBody(limitOrder, stops.takeProfitRate, 'up', 'target'));
    }

    for (let i = 0; i < patches.length; i++) {
      try {
        await send({
          ...saxoRoutes.editOrder(),
          credentials: creds,
          requestId: i === 0 ? requestId : randomUUID(),
          body: patches[i],
        });
      } catch (error) {
        // Once one PATCH was accepted the edit is half done, so a refusal of the next leg must not read as
        // "nothing sent": the journal settles it against the working orders instead.
        if (i > 0 && !(error instanceof BrokerUnconfirmedError)) throw unconfirmed(`stop edit partly applied: ${error instanceof Error ? error.message : 'failed'}`);
        throw error;
      }
    }
    return { accepted: true };
  }

  async function search(symbol: string): Promise<Instrument<number>[]> {
    const creds = await vault.read();
    const { accountKey } = await ensureAccount(creds);
    const keyword = normalizeSymbolForSearch(symbol);
    const raw = record(await send({
      ...saxoRoutes.searchInstruments(keyword, { accountKey }),
      credentials: creds,
    }));
    if (!raw || !Array.isArray(raw.Data)) throw new TypeError('Incomplete Saxo instrument search');
    return raw.Data
      .map(record)
      .filter((item): item is Record<string, any> => !!item && parseSaxoIntId(item.Identifier ?? item.Uic) !== null && matchesSaxoSymbol(item.Symbol, symbol))
      .map(item => ({
        instrumentId: parseSaxoIntId(item.Identifier ?? item.Uic)!,
        symbol,
        displayName: typeof item.Description === 'string' ? item.Description : null,
        exchangeId: null,
        isCurrentlyTradable: typeof item.IsTradable === 'boolean' ? item.IsTradable : true,
        currentRate: positiveNumber(item.CurrentRate) ? item.CurrentRate as number : null,
      }));
  }

  async function instruments(ids: readonly number[]): Promise<Record<string, unknown>[]> {
    const creds = await vault.read();
    const { accountKey } = await ensureAccount(creds);
    const raw = record(await send({ ...saxoRoutes.instrumentDetails(ids, accountKey), credentials: creds }));
    if (!raw || !Array.isArray(raw.Data)) throw new TypeError('Incomplete Saxo instrument details');
    return raw.Data.map(record).filter((item): item is Record<string, any> => !!item && parseSaxoIntId(item.Uic) !== null).map(item => {
      const uic = parseSaxoIntId(item.Uic)!;
      formatCache.set(uic, extractFormat(item));
      return {
        instrumentId: uic,
        symbol: item.Symbol ?? null,
        displayName: item.Description ?? null,
        exchangeId: item.ExchangeId ?? null,
        currency: item.CurrencyCode ?? null,
        format: extractFormat(item),
      };
    });
  }

  async function rates(ids: readonly number[]): Promise<Rate<number>[]> {
    const creds = await vault.read();
    const { accountKey } = await ensureAccount(creds);
    const raw = record(await send({ ...saxoRoutes.infoPrices(ids, accountKey), credentials: creds }));
    if (!raw || !Array.isArray(raw.Data)) throw new TypeError('Incomplete Saxo infoprices');
    const out: Rate<number>[] = [];
    for (const itemRaw of raw.Data) {
      const item = record(itemRaw);
      const uic = item ? parseSaxoIntId(item.Uic) : null;
      const quote = item ? record(item.Quote) : null;
      const priceDetails = item ? record(item.PriceInfoDetails) : null;
      if (!item || uic === null) continue;

      // Reject delayed quotes on LIVE buys/quotes so delayed prices never enter live decisions. A stated
      // delay is reported whatever else the item lacks, so it is read before the quote and its prices.
      const delayed = quote?.DelayedByMinutes ?? item.DelayedByMinutes;
      const known = typeof delayed === 'number' && Number.isFinite(delayed);
      if (environment === 'live' && (known ? delayed > 0 : !!quote)) {
        onDelayedQuote?.(uic, known ? delayed : null);
        continue;
      }
      if (!quote || !positiveNumber(quote.Ask) || !positiveNumber(quote.Bid)) continue;

      const rawTime = item.LastUpdated ?? quote.PriceTime ?? quote.Time;
      const date = rawTime === undefined || rawTime === null ? null : typeof rawTime === 'string' ? rawTime : '';
      const lastExecution = positiveNumber(priceDetails?.LastTraded) ? priceDetails!.LastTraded as number
        : positiveNumber(quote.Mid) ? quote.Mid as number : null;
      out.push({
        instrumentId: uic,
        ask: quote.Ask,
        bid: quote.Bid,
        lastExecution,
        date,
      });
    }
    return out;
  }

  async function candles(id: number, interval: CandleInterval, count: number): Promise<CandleReply> {
    const creds = await vault.read();
    const raw = record(await send({ ...saxoRoutes.charts(id, interval, count), credentials: creds }));
    if (!raw || !Array.isArray(raw.Data)) throw new TypeError('Incomplete Saxo chart data');
    const bars: Candle[] = [];
    for (const rowRaw of raw.Data) {
      const row = record(rowRaw);
      if (!row || typeof row.Time !== 'string' || !Number.isFinite(Date.parse(row.Time))) continue;
      const open = positiveNumber(row.Open) ? row.Open
        : positiveNumber(row.OpenBid) && positiveNumber(row.OpenAsk) ? (row.OpenBid + row.OpenAsk) / 2 : null;
      const high = positiveNumber(row.High) ? row.High
        : positiveNumber(row.HighBid) && positiveNumber(row.HighAsk) ? (row.HighBid + row.HighAsk) / 2 : null;
      const low = positiveNumber(row.Low) ? row.Low
        : positiveNumber(row.LowBid) && positiveNumber(row.LowAsk) ? (row.LowBid + row.LowAsk) / 2 : null;
      const close = positiveNumber(row.Close) ? row.Close
        : positiveNumber(row.CloseBid) && positiveNumber(row.CloseAsk) ? (row.CloseBid + row.CloseAsk) / 2 : null;
      if (open === null || high === null || low === null || close === null) continue;
      bars.push({
        fromDate: row.Time,
        open,
        high,
        low,
        close,
        volume: nonNegNumber(row.Volume) ? row.Volume : null,
      });
    }
    return { bars, rejected: raw.Data.length - bars.length };
  }

  return Object.freeze({
    ...saxoVenue(environment),
    portfolio,
    eligibility,
    open,
    lookupOpen,
    close,
    lookupClose,
    closedPositions,
    cancel,
    editStops,
    search,
    instruments,
    rates,
    candles,
    quoteCosts,
    lookupOpenByRequestId: reconcileByExternalReference,
    reconcileByExternalReference,
  });
}

export type SaxoBroker = ReturnType<typeof createSaxoBroker>;
