// The eToro routes each engine may call. A Demo engine's transport refuses any request that does not
// match a Demo or market-data route, and a Real engine's any that does not match a Real or
// market-data route, so a mistake elsewhere can never reach the other account or an unknown route.

import { CANDLE_INTERVALS } from '../../adapter.ts';
import type { CandleInterval } from '../../adapter.ts';
import type { HttpMethod } from '../../budget.ts';
import type { Environment } from '../../../environment.ts';

export const ORIGIN = 'https://public-api.etoro.com';

export type Method = HttpMethod;
// trading: order writes and eligibility, which eToro limits to 20 a minute on the Bronze tier.
// data: portfolio, lookups, stop edits and market data, which eToro's guide puts at 60 a minute
// while its reference pages say 120; 60 holds until a live measurement says otherwise.
// costs: the what-if costs endpoint, which eToro limits to 20 a minute on a budget of its own.
export type Budget = 'trading' | 'data' | 'costs';
export type Query = Record<string, string>;

export interface Request {
  method: Method;
  path: string;
  query?: Query;
}

export { CANDLE_INTERVALS };
export type { CandleInterval };

const ID = '[1-9]\\d{0,18}';
const ID_LIST = /^[1-9]\d{0,18}(?:,[1-9]\d{0,18}){0,99}$/;
const SYMBOL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,19}$/;
const FIELDS = /^[A-Za-z][A-Za-z0-9]*(?:,[A-Za-z][A-Za-z0-9]*){0,29}$/;
const SMALL_COUNT = /^[1-9]\d{0,2}$/;
const DATE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;

type QueryRule = { required: Record<string, RegExp>; optional: Record<string, RegExp> };
const NO_QUERY: QueryRule = { required: {}, optional: {} };
const HISTORY_QUERY: QueryRule = { required: { minDate: DATE }, optional: { page: SMALL_COUNT, pageSize: SMALL_COUNT } };
const ORDER_ID_QUERY: QueryRule = { required: { orderId: new RegExp(`^${ID}$`) }, optional: {} };

interface Rule {
  method: Method;
  path: RegExp;
  budget: Budget;
  query: QueryRule;
  // A route that places, cancels, closes or edits an order on the account.
  write?: true;
}

const DEMO_RULES: readonly Rule[] = Object.freeze([
  { method: 'GET', path: /^\/api\/v1\/trading\/info\/demo\/pnl$/, budget: 'data', query: NO_QUERY },
  { method: 'POST', path: /^\/api\/v2\/trading\/info\/demo\/eligibility$/, budget: 'trading', query: NO_QUERY },
  { method: 'POST', path: /^\/api\/v2\/trading\/execution\/demo\/orders$/, budget: 'trading', query: NO_QUERY },
  // The live Demo lookup found a v2 order by its number but not by its request reference, so the
  // reference form is not allowed.
  { method: 'GET', path: /^\/api\/v2\/trading\/info\/demo\/orders:lookup$/, budget: 'data', query: ORDER_ID_QUERY },
  { method: 'DELETE', path: new RegExp(`^/api/v2/trading/execution/demo/orders/${ID}$`), budget: 'trading', query: NO_QUERY },
  { method: 'POST', path: new RegExp(`^/api/v1/trading/execution/demo/market-close-orders/positions/${ID}$`), budget: 'trading', query: NO_QUERY },
  { method: 'GET', path: new RegExp(`^/api/v1/trading/info/demo/close-orders/${ID}$`), budget: 'data', query: NO_QUERY },
  { method: 'PATCH', path: new RegExp(`^/api/v2/trading/demo/positions/${ID}$`), budget: 'data', query: NO_QUERY },
  // The Demo account's closed trades from minDate to now.
  { method: 'GET', path: /^\/api\/v1\/trading\/info\/trade\/demo\/history$/, budget: 'data', query: HISTORY_QUERY },
]);

// The Real account's routes, as eToro's Trading - Real reference names them (read 8 Dec 2026). They
// are not the Demo paths minus one segment: the portfolio and the close-order lookup carry /real/,
// while orders, the order lookup, eligibility, costs, positions, closes and the trade history carry
// no account segment at all.
const REAL_RULES: readonly Rule[] = Object.freeze([
  { method: 'GET', path: /^\/api\/v1\/trading\/info\/real\/pnl$/, budget: 'data', query: NO_QUERY },
  { method: 'POST', path: /^\/api\/v2\/trading\/info\/eligibility$/, budget: 'trading', query: NO_QUERY },
  { method: 'POST', path: /^\/api\/v2\/trading\/info\/costs$/, budget: 'costs', query: NO_QUERY },
  { method: 'POST', path: /^\/api\/v2\/trading\/execution\/orders$/, budget: 'trading', query: NO_QUERY, write: true },
  { method: 'GET', path: /^\/api\/v2\/trading\/info\/orders:lookup$/, budget: 'data', query: ORDER_ID_QUERY },
  { method: 'DELETE', path: new RegExp(`^/api/v2/trading/execution/orders/${ID}$`), budget: 'trading', query: NO_QUERY, write: true },
  { method: 'POST', path: new RegExp(`^/api/v1/trading/execution/market-close-orders/positions/${ID}$`), budget: 'trading', query: NO_QUERY, write: true },
  { method: 'GET', path: new RegExp(`^/api/v1/trading/info/real/close-orders/${ID}$`), budget: 'data', query: NO_QUERY },
  { method: 'PATCH', path: new RegExp(`^/api/v2/trading/positions/${ID}$`), budget: 'data', query: NO_QUERY, write: true },
  { method: 'GET', path: /^\/api\/v1\/trading\/info\/trade\/history$/, budget: 'data', query: HISTORY_QUERY },
]);

// Market data names no account, so both engines may read it.
const MARKET_RULES: readonly Rule[] = Object.freeze([
  { method: 'GET', path: /^\/api\/v1\/market-data\/search$/, budget: 'data',
    query: { required: { fields: FIELDS }, optional: { internalSymbolFull: SYMBOL, pageSize: SMALL_COUNT, pageNumber: SMALL_COUNT } } },
  { method: 'GET', path: /^\/api\/v1\/market-data\/instruments$/, budget: 'data', query: { required: { instrumentIds: ID_LIST }, optional: {} } },
  { method: 'GET', path: /^\/api\/v1\/market-data\/instruments\/rates$/, budget: 'data', query: { required: { instrumentIds: ID_LIST }, optional: {} } },
  { method: 'GET', path: new RegExp(`^/api/v1/market-data/instruments/${ID}/history/candles/(?:asc|desc)/(?:${CANDLE_INTERVALS.join('|')})/(?:[1-9]\\d{0,2}|1000)$`),
    budget: 'data', query: NO_QUERY },
]);

const RULES: Readonly<Record<Environment, readonly Rule[]>> = Object.freeze({
  demo: Object.freeze([...DEMO_RULES, ...MARKET_RULES]),
  real: Object.freeze([...REAL_RULES, ...MARKET_RULES]),
});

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

// Returns the rate budget a request counts against, or null when the engine's environment does not
// allow the request.
export function budgetFor(request: Request, environment: Environment = 'demo'): Budget | null {
  if (!request || typeof request.path !== 'string' || !Object.hasOwn(RULES, environment)) return null;
  const rule = RULES[environment].find(candidate => candidate.method === request.method && candidate.path.test(request.path));
  return rule && queryMatches(rule.query, request.query) ? rule.budget : null;
}

// Whether an allowed request places, cancels, closes or edits an order on the Real account.
export function isRealOrderWrite(request: Request): boolean {
  return REAL_RULES.some(rule => rule.write === true && rule.method === request?.method && typeof request.path === 'string' && rule.path.test(request.path));
}

function positiveId(value: number): string {
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError('Invalid identifier');
  return String(value);
}

function idList(ids: readonly number[]): string {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100) throw new TypeError('Between 1 and 100 instrument ids are required');
  return ids.map(positiveId).join(',');
}

function historyQuery(minDate: string, page: number, pageSize: number): Query {
  if (typeof minDate !== 'string' || !DATE.test(minDate) || !Number.isSafeInteger(page) || page < 1 || page > 999 ||
      !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 999) throw new TypeError('Invalid history request');
  return { minDate, page: String(page), pageSize: String(pageSize) };
}

export interface AccountRoutes {
  portfolio(): Request;
  eligibility(): Request;
  // The Demo engine asks for no costs, so its route list has none.
  costs: (() => Request) | null;
  open(): Request;
  openLookup(orderId: number): Request;
  cancel(orderId: number): Request;
  close(positionId: number): Request;
  closeLookup(orderId: number): Request;
  editPosition(positionId: number): Request;
  tradeHistory(minDate: string, page: number, pageSize: number): Request;
  search(symbol: string, fields: readonly string[]): Request;
  instruments(ids: readonly number[]): Request;
  rates(ids: readonly number[]): Request;
  candles(instrumentId: number, interval: CandleInterval, count: number, direction?: 'asc' | 'desc'): Request;
}

const MARKET_ROUTES = {
  search: (symbol: string, fields: readonly string[]): Request => {
    if (typeof symbol !== 'string' || !SYMBOL.test(symbol)) throw new TypeError('Invalid symbol');
    return { method: 'GET', path: '/api/v1/market-data/search', query: { fields: fields.join(','), internalSymbolFull: symbol } };
  },
  instruments: (ids: readonly number[]): Request => ({ method: 'GET', path: '/api/v1/market-data/instruments', query: { instrumentIds: idList(ids) } }),
  rates: (ids: readonly number[]): Request => ({ method: 'GET', path: '/api/v1/market-data/instruments/rates', query: { instrumentIds: idList(ids) } }),
  candles: (instrumentId: number, interval: CandleInterval, count: number, direction: 'asc' | 'desc' = 'desc'): Request => {
    if (!CANDLE_INTERVALS.includes(interval) || !Number.isSafeInteger(count) || count < 1 || count > 1000) throw new TypeError('Invalid candle request');
    return { method: 'GET', path: `/api/v1/market-data/instruments/${positiveId(instrumentId)}/history/candles/${direction}/${interval}/${count}` };
  },
};

const DEMO_ROUTES: AccountRoutes = Object.freeze({
  portfolio: (): Request => ({ method: 'GET', path: '/api/v1/trading/info/demo/pnl' }),
  eligibility: (): Request => ({ method: 'POST', path: '/api/v2/trading/info/demo/eligibility' }),
  costs: null,
  open: (): Request => ({ method: 'POST', path: '/api/v2/trading/execution/demo/orders' }),
  openLookup: (orderId: number): Request => ({ method: 'GET', path: '/api/v2/trading/info/demo/orders:lookup', query: { orderId: positiveId(orderId) } }),
  cancel: (orderId: number): Request => ({ method: 'DELETE', path: `/api/v2/trading/execution/demo/orders/${positiveId(orderId)}` }),
  close: (positionId: number): Request => ({ method: 'POST', path: `/api/v1/trading/execution/demo/market-close-orders/positions/${positiveId(positionId)}` }),
  closeLookup: (orderId: number): Request => ({ method: 'GET', path: `/api/v1/trading/info/demo/close-orders/${positiveId(orderId)}` }),
  editPosition: (positionId: number): Request => ({ method: 'PATCH', path: `/api/v2/trading/demo/positions/${positiveId(positionId)}` }),
  tradeHistory: (minDate: string, page: number, pageSize: number): Request => ({ method: 'GET', path: '/api/v1/trading/info/trade/demo/history', query: historyQuery(minDate, page, pageSize) }),
  ...MARKET_ROUTES,
});

const REAL_ROUTES: AccountRoutes = Object.freeze({
  portfolio: (): Request => ({ method: 'GET', path: '/api/v1/trading/info/real/pnl' }),
  eligibility: (): Request => ({ method: 'POST', path: '/api/v2/trading/info/eligibility' }),
  costs: (): Request => ({ method: 'POST', path: '/api/v2/trading/info/costs' }),
  open: (): Request => ({ method: 'POST', path: '/api/v2/trading/execution/orders' }),
  openLookup: (orderId: number): Request => ({ method: 'GET', path: '/api/v2/trading/info/orders:lookup', query: { orderId: positiveId(orderId) } }),
  cancel: (orderId: number): Request => ({ method: 'DELETE', path: `/api/v2/trading/execution/orders/${positiveId(orderId)}` }),
  close: (positionId: number): Request => ({ method: 'POST', path: `/api/v1/trading/execution/market-close-orders/positions/${positiveId(positionId)}` }),
  closeLookup: (orderId: number): Request => ({ method: 'GET', path: `/api/v1/trading/info/real/close-orders/${positiveId(orderId)}` }),
  editPosition: (positionId: number): Request => ({ method: 'PATCH', path: `/api/v2/trading/positions/${positiveId(positionId)}` }),
  tradeHistory: (minDate: string, page: number, pageSize: number): Request => ({ method: 'GET', path: '/api/v1/trading/info/trade/history', query: historyQuery(minDate, page, pageSize) }),
  ...MARKET_ROUTES,
});

export function routesFor(environment: Environment): AccountRoutes {
  if (environment === 'real') return REAL_ROUTES;
  if (environment === 'demo') return DEMO_ROUTES;
  throw new TypeError('Unknown environment');
}

// The Demo engine's routes, as every Demo caller has used them.
export const routes = DEMO_ROUTES;
