import { SAXO_DISCLAIMER_TOKEN } from './disclaimer-review.ts';
// Saxo OpenAPI route allowlist. SIM is pinned to gateway.saxobank.com/sim/openapi/ and LIVE
// to gateway.saxobank.com/openapi/; any request outside these rules is refused before the network.
import { CANDLE_INTERVALS } from '../../adapter.ts';
import type { CandleInterval } from '../../adapter.ts';
import type { HttpMethod } from '../../budget.ts';
import { SAXO_ENVIRONMENTS, SAXO_HISTORY_BAR_CAP } from './venue.ts';
import type { SaxoEnvironment, SaxoServiceGroup } from './venue.ts';

export const SAXO_ORIGIN = 'https://gateway.saxobank.com';
export const SAXO_BASE_PATH: Readonly<Record<SaxoEnvironment, string>> = Object.freeze({
  sim: '/sim/openapi',
  live: '/openapi',
});

export type Method = HttpMethod;
export type Query = Record<string, string>;

export interface SaxoRequest {
  method: Method;
  path: string;
  query?: Query;
}

export interface RouteMatch {
  group: SaxoServiceGroup;
  orderWrite: boolean;
}

export const CANDLE_HORIZONS: Readonly<Record<CandleInterval, number>> = Object.freeze({
  OneMinute: 1,
  FiveMinutes: 5,
  TenMinutes: 10,
  FifteenMinutes: 15,
  ThirtyMinutes: 30,
  OneHour: 60,
  FourHours: 240,
  OneDay: 1440,
  OneWeek: 10080,
});

const ID = '[1-9]\\d{0,15}';
const ID_LIST = /^[1-9]\d{0,15}(?:,[1-9]\d{0,15}){0,99}$/;
const SAFE_KEY = /^[A-Za-z0-9_=+|/.-]{1,128}$/;
const EXCHANGE_ID = /^[A-Za-z0-9_-]{1,32}$/;
const KEYWORDS = /^[A-Za-z0-9._:/ -]{1,64}$/;
const ASSET_TYPE_STOCK = /^Stock$/;
const ASSET_TYPES_LIST = /^Stock(?:,[A-Za-z]+){0,5}$/;
const FIELD_GROUPS = /^[A-Za-z][A-Za-z0-9]*(?:,[A-Za-z][A-Za-z0-9]*){0,19}$/;
const COUNT_1200 = /^(?:[1-9]\d{0,2}|1[01]\d{2}|1200)$/;
const HORIZON = /^(?:1|5|10|15|30|60|240|1440|10080)$/;
const PAGE_NUM = /^(?:0|[1-9]\d{0,3})$/;
const TOP_COUNT = /^[1-9]\d{0,3}$/;
const EXT_REF = /^[A-Za-z0-9:._-]{1,50}$/;
const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const MODE = /^(?:UpTo|From)$/;
const TOKEN = /^[A-Za-z0-9._=-]{1,128}$/;
const TOKEN_LIST = /^[A-Za-z0-9_.+\/=-]{1,512}(?:,[A-Za-z0-9_.+\/=-]{1,512}){0,49}$/;
const BOOL_STR = /^(?:true|false)$/;
const STATUS_LIST = /^[A-Za-z0-9,]{1,64}$/;

type QueryRule = { required: Record<string, RegExp>; optional: Record<string, RegExp> };
const NO_QUERY: QueryRule = { required: {}, optional: {} };
const ACCOUNT_QUERY: QueryRule = { required: {}, optional: { AccountKey: SAFE_KEY, ClientKey: SAFE_KEY } };
const PORT_LIST_QUERY: QueryRule = {
  required: {},
  optional: { AccountKey: SAFE_KEY, ClientKey: SAFE_KEY, FieldGroups: FIELD_GROUPS, $top: TOP_COUNT, $skiptoken: TOKEN },
};
const ORDERS_QUERY: QueryRule = {
  required: {},
  optional: { AccountKey: SAFE_KEY, ClientKey: SAFE_KEY, OrderId: new RegExp(`^${ID}$`), FieldGroups: FIELD_GROUPS, Status: STATUS_LIST, $top: TOP_COUNT, $skiptoken: TOKEN },
};

interface Rule {
  method: Method;
  path: RegExp;
  group: SaxoServiceGroup;
  query: QueryRule;
  orderWrite?: true;
}

const RULES: readonly Rule[] = Object.freeze<Rule[]>([
  // trade group
  { method: 'POST', path: /^\/trade\/v2\/orders$/, group: 'trade', query: NO_QUERY, orderWrite: true },
  { method: 'PATCH', path: /^\/trade\/v2\/orders$/, group: 'trade', query: NO_QUERY, orderWrite: true },
  {
    method: 'DELETE',
    path: new RegExp(`^/trade/v2/orders/${ID}(?:,${ID}){0,19}$`),
    group: 'trade',
    query: { required: { AccountKey: SAFE_KEY }, optional: {} },
    orderWrite: true,
  },
  { method: 'POST', path: /^\/trade\/v2\/orders\/precheck$/, group: 'trade', query: NO_QUERY },
  {
    method: 'GET',
    path: /^\/trade\/v1\/infoprices\/list$/,
    group: 'trade',
    query: {
      required: { AssetType: ASSET_TYPE_STOCK, Uics: ID_LIST },
      optional: { AccountKey: SAFE_KEY, FieldGroups: FIELD_GROUPS, Amount: /^[1-9]\d{0,9}$/, AmountType: /^[A-Za-z]{1,32}$/ },
    },
  },
  // Allowlisted read-only FX spot quote for GBPUSD valuation only (no FX orders or charts).
  {
    method: 'GET',
    path: /^\/trade\/v1\/infoprices\/list$/,
    group: 'trade',
    query: {
      required: { AssetType: /^FxSpot$/, Uics: new RegExp(`^${ID}$`) },
      optional: { AccountKey: SAFE_KEY, FieldGroups: FIELD_GROUPS },
    },
  },

  // port group (/port/v1/* read-only endpoints)
  { method: 'GET', path: /^\/port\/v1\/clients\/me$/, group: 'port', query: NO_QUERY },
  { method: 'GET', path: /^\/port\/v1\/accounts\/me$/, group: 'port', query: NO_QUERY },
  { method: 'GET', path: /^\/port\/v1\/accounts\/[A-Za-z0-9_=+|.-]{1,128}$/, group: 'port', query: NO_QUERY },
  { method: 'GET', path: /^\/port\/v1\/balances\/me$/, group: 'port', query: ACCOUNT_QUERY },
  { method: 'GET', path: /^\/port\/v1\/balances$/, group: 'port', query: { required: { AccountKey: SAFE_KEY }, optional: { ClientKey: SAFE_KEY } } },
  { method: 'GET', path: /^\/port\/v1\/positions\/me$/, group: 'port', query: PORT_LIST_QUERY },
  { method: 'GET', path: /^\/port\/v1\/positions$/, group: 'port', query: PORT_LIST_QUERY },
  { method: 'GET', path: /^\/port\/v1\/netpositions\/me$/, group: 'port', query: PORT_LIST_QUERY },
  { method: 'GET', path: /^\/port\/v1\/netpositions$/, group: 'port', query: PORT_LIST_QUERY },
  { method: 'GET', path: /^\/port\/v1\/orders\/me$/, group: 'port', query: ORDERS_QUERY },
  { method: 'GET', path: /^\/port\/v1\/orders$/, group: 'port', query: ORDERS_QUERY },
  { method: 'GET', path: /^\/port\/v1\/closedpositions\/me$/, group: 'port', query: PORT_LIST_QUERY },
  { method: 'GET', path: /^\/port\/v1\/closedpositions$/, group: 'port', query: PORT_LIST_QUERY },

  // ref group (/ref/v1/* read-only endpoints)
  {
    method: 'GET',
    path: /^\/ref\/v1\/instruments$/,
    group: 'ref',
    query: {
      required: {},
      optional: { Keywords: KEYWORDS, AssetTypes: ASSET_TYPES_LIST, ExchangeId: EXCHANGE_ID, AccountKey: SAFE_KEY, IncludeNonTradable: BOOL_STR, $top: TOP_COUNT, $skip: PAGE_NUM },
    },
  },
  {
    method: 'GET',
    path: /^\/ref\/v1\/instruments$/,
    group: 'ref',
    query: {
      required: { Keywords: /^GBPUSD$/, AssetTypes: /^FxSpot$/ },
      optional: { AccountKey: SAFE_KEY },
    },
  },
  {
    method: 'GET',
    path: /^\/ref\/v1\/instruments\/details$/,
    group: 'ref',
    query: {
      required: { Uics: ID_LIST, AssetTypes: ASSET_TYPES_LIST },
      optional: { AccountKey: SAFE_KEY, FieldGroups: FIELD_GROUPS },
    },
  },
  {
    method: 'GET',
    path: new RegExp(`^/ref/v1/instruments/details/${ID}/Stock$`),
    group: 'ref',
    query: { required: {}, optional: { AccountKey: SAFE_KEY, FieldGroups: FIELD_GROUPS } },
  },
  { method: 'GET', path: /^\/ref\/v1\/exchanges$/, group: 'ref', query: { required: {}, optional: { $top: TOP_COUNT, $skip: PAGE_NUM } } },
  { method: 'GET', path: /^\/ref\/v1\/exchanges\/[A-Za-z0-9_-]{1,32}$/, group: 'ref', query: NO_QUERY },

  // chart group (/chart/v3/charts, cap 1200)
  {
    method: 'GET',
    path: /^\/chart\/v3\/charts$/,
    group: 'chart',
    query: {
      required: { AssetType: ASSET_TYPE_STOCK, Uic: new RegExp(`^${ID}$`), Horizon: HORIZON, Count: COUNT_1200 },
      optional: { Mode: MODE, Time: ISO_TS, FieldGroups: FIELD_GROUPS },
    },
  },

  // The unattended route table cannot submit disclaimer responses.
  {
    method: 'GET',
    path: /^\/dm\/v2\/disclaimers$/,
    group: 'dm',
    query: {
      required: {},
      optional: { DisclaimerTokens: TOKEN_LIST, Context: SAXO_DISCLAIMER_TOKEN, AssetType: ASSET_TYPE_STOCK, Uic: new RegExp(`^${ID}$`), AccountKey: SAFE_KEY, LanguageCode: /^[a-z]{2}(?:-[A-Z]{2})?$/ },
    },
  },

  // cs group (order activity audit)
  {
    method: 'GET',
    path: /^\/cs\/v1\/audit\/orderactivities$/,
    group: 'cs',
    query: {
      required: {},
      optional: {
        AccountKey: SAFE_KEY,
        ClientKey: SAFE_KEY,
        ExternalReference: EXT_REF,
        OrderId: new RegExp(`^${ID}$`),
        CorrelationKey: EXT_REF,
        FromDateTime: ISO_TS,
        ToDateTime: ISO_TS,
        Status: STATUS_LIST,
        EntryType: /^[A-Za-z0-9,_-]{1,64}$/,
        IncludeSubAccounts: BOOL_STR,
        $top: TOP_COUNT,
        $skiptoken: TOKEN,
      },
    },
  },
]);

function queryMatches(rule: QueryRule, query: Query | undefined): boolean {
  if (query !== undefined && (typeof query !== 'object' || query === null || Array.isArray(query))) return false;
  for (const [key, pattern] of Object.entries(rule.required)) {
    if (!query || typeof query[key] !== 'string' || !pattern.test(query[key])) return false;
  }
  for (const [key, value] of Object.entries(query ?? {})) {
    const pattern = Object.hasOwn(rule.required, key) ? rule.required[key] : Object.hasOwn(rule.optional, key) ? rule.optional[key] : null;
    if (!pattern || typeof value !== 'string' || !pattern.test(value)) return false;
  }
  return true;
}

export function matchRoute(request: SaxoRequest, environment: SaxoEnvironment = 'sim'): RouteMatch | null {
  if (!(SAXO_ENVIRONMENTS as readonly string[]).includes(environment)) return null;
  if (!request || typeof request.path !== 'string') return null;
  if (request.path.includes('..') || request.path.includes('?') || request.path.includes('#') || /%[0-9a-f]{2}/i.test(request.path)) return null;
  const rule = RULES.find(candidate =>
    candidate.method === request.method &&
    candidate.path.test(request.path) &&
    queryMatches(candidate.query, request.query),
  );
  if (!rule) return null;
  return { group: rule.group, orderWrite: rule.orderWrite === true };
}

export function isOrderWrite(request: SaxoRequest): boolean {
  return RULES.some(rule => rule.orderWrite === true && rule.method === request?.method && typeof request.path === 'string' && rule.path.test(request.path));
}

export function buildSaxoUrl(environment: SaxoEnvironment, path: string, query?: Query, standInOrigin?: string): URL {
  if (!(SAXO_ENVIRONMENTS as readonly string[]).includes(environment)) throw new TypeError('Invalid Saxo environment');
  const baseOrigin = standInOrigin ?? SAXO_ORIGIN;
  const parsedOrigin = new URL(baseOrigin);
  if (standInOrigin !== undefined) {
    if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') throw new TypeError('Invalid Saxo stand-in origin');
    if (parsedOrigin.hostname !== '127.0.0.1' && parsedOrigin.hostname !== 'localhost') throw new TypeError('Custom Saxo origin must be loopback');
  } else if (parsedOrigin.href !== `${SAXO_ORIGIN}/`) {
    throw new TypeError('Pinned Saxo origin mismatch');
  }
  const normalized = path.startsWith('/') ? path : `/${path}`;
  const url = new URL(`${parsedOrigin.origin}${SAXO_BASE_PATH[environment]}${normalized}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  }
  return url;
}

function positiveUic(value: number): string {
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError('Invalid Saxo Uic');
  return String(value);
}

function positiveOrderId(value: number): string {
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError('Invalid Saxo order id');
  return String(value);
}

function uicList(uics: readonly number[]): string {
  if (!Array.isArray(uics) || uics.length === 0 || uics.length > 100) throw new TypeError('Between 1 and 100 Uics are required');
  return uics.map(positiveUic).join(',');
}

function safeKey(value: string): string {
  if (typeof value !== 'string' || !SAFE_KEY.test(value)) throw new TypeError('Invalid Saxo key');
  return value;
}

export const saxoRoutes = Object.freeze({
  clientsMe: (): SaxoRequest => ({ method: 'GET', path: '/port/v1/clients/me' }),
  accountsMe: (): SaxoRequest => ({ method: 'GET', path: '/port/v1/accounts/me' }),
  balancesMe: (accountKey?: string): SaxoRequest => ({
    method: 'GET',
    path: '/port/v1/balances/me',
    ...(accountKey ? { query: { AccountKey: safeKey(accountKey) } } : {}),
  }),
  positionsMe: (accountKey?: string): SaxoRequest => ({
    method: 'GET',
    path: '/port/v1/positions/me',
    ...(accountKey ? { query: { AccountKey: safeKey(accountKey) } } : {}),
  }),
  ordersMe: (opts: { accountKey?: string; orderId?: number; status?: string } = {}): SaxoRequest => {
    const query: Query = {};
    if (opts.accountKey !== undefined) query.AccountKey = safeKey(opts.accountKey);
    if (opts.orderId !== undefined) query.OrderId = positiveOrderId(opts.orderId);
    if (opts.status !== undefined) query.Status = opts.status;
    return { method: 'GET', path: '/port/v1/orders/me', ...(Object.keys(query).length ? { query } : {}) };
  },
  closedPositionsMe: (accountKey?: string): SaxoRequest => ({
    method: 'GET',
    path: '/port/v1/closedpositions/me',
    ...(accountKey ? { query: { AccountKey: safeKey(accountKey) } } : {}),
  }),
  orderActivities: (opts: { accountKey?: string; orderId?: number; externalReference?: string; fromDateTime?: string } = {}): SaxoRequest => {
    const query: Query = {};
    if (opts.accountKey !== undefined) query.AccountKey = safeKey(opts.accountKey);
    if (opts.orderId !== undefined) query.OrderId = positiveOrderId(opts.orderId);
    if (opts.externalReference !== undefined) query.ExternalReference = opts.externalReference;
    if (opts.fromDateTime !== undefined) query.FromDateTime = opts.fromDateTime;
    return { method: 'GET', path: '/cs/v1/audit/orderactivities', ...(Object.keys(query).length ? { query } : {}) };
  },
  placeOrder: (): SaxoRequest => ({ method: 'POST', path: '/trade/v2/orders' }),
  editOrder: (): SaxoRequest => ({ method: 'PATCH', path: '/trade/v2/orders' }),
  cancelOrders: (orderIds: readonly number[], accountKey: string): SaxoRequest => {
    if (!Array.isArray(orderIds) || orderIds.length === 0 || orderIds.length > 20) throw new TypeError('Between 1 and 20 order ids are required');
    return { method: 'DELETE', path: `/trade/v2/orders/${orderIds.map(positiveOrderId).join(',')}`, query: { AccountKey: safeKey(accountKey) } };
  },
  precheckOrder: (): SaxoRequest => ({ method: 'POST', path: '/trade/v2/orders/precheck' }),
  disclaimers: (opts: { disclaimerTokens?: readonly string[]; context?: string; uic?: number; accountKey?: string } = {}): SaxoRequest => {
    const query: Query = {};
    if (opts.disclaimerTokens && opts.disclaimerTokens.length > 0) {
      if (opts.disclaimerTokens.length > 50 || opts.disclaimerTokens.some(t => typeof t !== 'string' || !SAXO_DISCLAIMER_TOKEN.test(t))) {
        throw new TypeError('Invalid Saxo DisclaimerTokens');
      }
      query.DisclaimerTokens = opts.disclaimerTokens.join(',');
    }
    if (opts.context !== undefined) query.Context = opts.context;
    if (opts.uic !== undefined) { query.AssetType = 'Stock'; query.Uic = positiveUic(opts.uic); }
    if (opts.accountKey !== undefined) query.AccountKey = safeKey(opts.accountKey);
    return { method: 'GET', path: '/dm/v2/disclaimers', ...(Object.keys(query).length ? { query } : {}) };
  },
  searchInstruments: (keywords: string, opts: { accountKey?: string; exchangeId?: string } = {}): SaxoRequest => {
    if (typeof keywords !== 'string' || !KEYWORDS.test(keywords)) throw new TypeError('Invalid search keywords');
    const query: Query = { Keywords: keywords, AssetTypes: 'Stock' };
    if (opts.accountKey !== undefined) query.AccountKey = safeKey(opts.accountKey);
    if (opts.exchangeId !== undefined) query.ExchangeId = opts.exchangeId;
    return { method: 'GET', path: '/ref/v1/instruments', query };
  },
  searchFxSpot: (pair: 'GBPUSD', accountKey?: string): SaxoRequest => ({
    method: 'GET',
    path: '/ref/v1/instruments',
    query: {
      Keywords: pair,
      AssetTypes: 'FxSpot',
      ...(accountKey ? { AccountKey: safeKey(accountKey) } : {}),
    },
  }),
  fxInfoPrice: (uic: number, accountKey?: string): SaxoRequest => ({
    method: 'GET',
    path: '/trade/v1/infoprices/list',
    query: {
      AssetType: 'FxSpot',
      Uics: positiveUic(uic),
      FieldGroups: 'Quote,PriceInfo,PriceInfoDetails,DisplayAndFormat',
      ...(accountKey ? { AccountKey: safeKey(accountKey) } : {}),
    },
  }),
  instrumentDetails: (uics: readonly number[], accountKey?: string): SaxoRequest => ({
    method: 'GET',
    path: '/ref/v1/instruments/details',
    query: {
      Uics: uicList(uics),
      AssetTypes: 'Stock',
      FieldGroups: 'OrderSetting,Format,SupportedOrderTypeSettings',
      ...(accountKey ? { AccountKey: safeKey(accountKey) } : {}),
    },
  }),
  instrumentDetail: (uic: number, accountKey?: string): SaxoRequest => ({
    method: 'GET',
    path: `/ref/v1/instruments/details/${positiveUic(uic)}/Stock`,
    query: {
      FieldGroups: 'OrderSetting,Format,SupportedOrderTypeSettings',
      ...(accountKey ? { AccountKey: safeKey(accountKey) } : {}),
    },
  }),
  infoPrices: (uics: readonly number[], accountKey?: string): SaxoRequest => ({
    method: 'GET',
    path: '/trade/v1/infoprices/list',
    query: {
      AssetType: 'Stock',
      Uics: uicList(uics),
      FieldGroups: 'Quote,PriceInfo,PriceInfoDetails,DisplayAndFormat',
      ...(accountKey ? { AccountKey: safeKey(accountKey) } : {}),
    },
  }),
  charts: (uic: number, interval: CandleInterval, count: number): SaxoRequest => {
    if (!CANDLE_INTERVALS.includes(interval) || !Number.isSafeInteger(count) || count < 1 || count > SAXO_HISTORY_BAR_CAP) {
      throw new TypeError(`Invalid Saxo chart request: count must be 1..${SAXO_HISTORY_BAR_CAP}`);
    }
    return {
      method: 'GET',
      path: '/chart/v3/charts',
      query: {
        AssetType: 'Stock',
        Uic: positiveUic(uic),
        Horizon: String(CANDLE_HORIZONS[interval]),
        Count: String(count),
      },
    };
  },
});
