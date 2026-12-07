// The eToro Demo routes this app may call. The transport refuses any request that does not match
// one of them, so a mistake elsewhere can never reach a Real-money route or an unknown one.

import { CANDLE_INTERVALS } from '../../adapter.ts';
import type { CandleInterval } from '../../adapter.ts';
import type { HttpMethod } from '../../budget.ts';

export const ORIGIN = 'https://public-api.etoro.com';

export type Method = HttpMethod;
// trading: order writes and eligibility, which eToro limits to 20 a minute on the Bronze tier.
// data: portfolio, lookups, stop edits and market data, which eToro's guide puts at 60 a minute
// while its reference pages say 120; 60 holds until a live measurement says otherwise.
export type Budget = 'trading' | 'data';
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

interface Rule {
  method: Method;
  path: RegExp;
  budget: Budget;
  query: QueryRule;
}

const rules: readonly Rule[] = Object.freeze([
  { method: 'GET', path: /^\/api\/v1\/trading\/info\/demo\/pnl$/, budget: 'data', query: NO_QUERY },
  { method: 'POST', path: /^\/api\/v2\/trading\/info\/demo\/eligibility$/, budget: 'trading', query: NO_QUERY },
  { method: 'POST', path: /^\/api\/v2\/trading\/execution\/demo\/orders$/, budget: 'trading', query: NO_QUERY },
  // The live Demo lookup found a v2 order by its number but not by its request reference, so the
  // reference form is not allowed.
  { method: 'GET', path: /^\/api\/v2\/trading\/info\/demo\/orders:lookup$/, budget: 'data', query: { required: { orderId: new RegExp(`^${ID}$`) }, optional: {} } },
  { method: 'DELETE', path: new RegExp(`^/api/v2/trading/execution/demo/orders/${ID}$`), budget: 'trading', query: NO_QUERY },
  { method: 'POST', path: new RegExp(`^/api/v1/trading/execution/demo/market-close-orders/positions/${ID}$`), budget: 'trading', query: NO_QUERY },
  { method: 'GET', path: new RegExp(`^/api/v1/trading/info/demo/close-orders/${ID}$`), budget: 'data', query: NO_QUERY },
  { method: 'PATCH', path: new RegExp(`^/api/v2/trading/demo/positions/${ID}$`), budget: 'data', query: NO_QUERY },
  // The Demo account's closed trades from minDate to now. eToro's reference also names the Real
  // account's history at /api/v1/trading/info/trade/history, which stays refused.
  { method: 'GET', path: /^\/api\/v1\/trading\/info\/trade\/demo\/history$/, budget: 'data',
    query: { required: { minDate: DATE }, optional: { page: SMALL_COUNT, pageSize: SMALL_COUNT } } },
  { method: 'GET', path: /^\/api\/v1\/market-data\/search$/, budget: 'data',
    query: { required: { fields: FIELDS }, optional: { internalSymbolFull: SYMBOL, pageSize: SMALL_COUNT, pageNumber: SMALL_COUNT } } },
  { method: 'GET', path: /^\/api\/v1\/market-data\/instruments$/, budget: 'data', query: { required: { instrumentIds: ID_LIST }, optional: {} } },
  { method: 'GET', path: /^\/api\/v1\/market-data\/instruments\/rates$/, budget: 'data', query: { required: { instrumentIds: ID_LIST }, optional: {} } },
  { method: 'GET', path: new RegExp(`^/api/v1/market-data/instruments/${ID}/history/candles/(?:asc|desc)/(?:${CANDLE_INTERVALS.join('|')})/(?:[1-9]\\d{0,2}|1000)$`),
    budget: 'data', query: NO_QUERY },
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

// Returns the rate budget a request counts against, or null when the request is not allowed.
export function budgetFor(request: Request): Budget | null {
  if (!request || typeof request.path !== 'string') return null;
  const rule = rules.find(candidate => candidate.method === request.method && candidate.path.test(request.path));
  return rule && queryMatches(rule.query, request.query) ? rule.budget : null;
}

function positiveId(value: number): string {
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError('Invalid identifier');
  return String(value);
}

function idList(ids: readonly number[]): string {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100) throw new TypeError('Between 1 and 100 instrument ids are required');
  return ids.map(positiveId).join(',');
}

export const routes = Object.freeze({
  portfolio: (): Request => ({ method: 'GET', path: '/api/v1/trading/info/demo/pnl' }),
  eligibility: (): Request => ({ method: 'POST', path: '/api/v2/trading/info/demo/eligibility' }),
  open: (): Request => ({ method: 'POST', path: '/api/v2/trading/execution/demo/orders' }),
  openLookup: (orderId: number): Request => ({ method: 'GET', path: '/api/v2/trading/info/demo/orders:lookup', query: { orderId: positiveId(orderId) } }),
  cancel: (orderId: number): Request => ({ method: 'DELETE', path: `/api/v2/trading/execution/demo/orders/${positiveId(orderId)}` }),
  close: (positionId: number): Request => ({ method: 'POST', path: `/api/v1/trading/execution/demo/market-close-orders/positions/${positiveId(positionId)}` }),
  closeLookup: (orderId: number): Request => ({ method: 'GET', path: `/api/v1/trading/info/demo/close-orders/${positiveId(orderId)}` }),
  editPosition: (positionId: number): Request => ({ method: 'PATCH', path: `/api/v2/trading/demo/positions/${positiveId(positionId)}` }),
  tradeHistory: (minDate: string, page: number, pageSize: number): Request => {
    if (typeof minDate !== 'string' || !DATE.test(minDate) || !Number.isSafeInteger(page) || page < 1 || page > 999 ||
        !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 999) throw new TypeError('Invalid history request');
    return { method: 'GET', path: '/api/v1/trading/info/trade/demo/history', query: { minDate, page: String(page), pageSize: String(pageSize) } };
  },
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
});
