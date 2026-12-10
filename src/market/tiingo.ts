import type { Candle } from '../broker/adapter.ts';
import { createJsonGetter } from '../news/http.ts';
import type { GetJson } from '../news/http.ts';
import { copyKey, usable, SERVICE } from '../keystore.ts';
import type { EntryConstructor } from '../keystore.ts';

export const TIINGO_HOST = 'api.tiingo.com';
export const TIINGO_KEY_ENTRY = 'tiingo-api-key';

export function copyTiingoKey(Entry: EntryConstructor, raw: string | undefined) {
  return copyKey(Entry, raw, 'TIINGO_API_KEY', TIINGO_KEY_ENTRY, 'Tiingo');
}

export function readTiingoKey(Entry: EntryConstructor): string | null {
  const key = new Entry(SERVICE, TIINGO_KEY_ENTRY).getPassword();
  return usable(key) ? key : null;
}

export interface TiingoStock { symbol: string; market: 'US' | 'UK' }
export interface TiingoPrice { symbol: string; price: number; at: string; source: 'tiingo' }
export interface TiingoNews { id: string; headline: string; description: string | null; publishedAt: string; source: 'tiingo' }
export interface TiingoBars { symbol: string; interval: '5min' | 'daily'; bars: Candle[]; source: 'tiingo'; askedAt: string }

function symbolFor(stock: TiingoStock): string {
  if (stock.market !== 'US' || !/^[A-Z][A-Z0-9-]{0,9}$/.test(stock.symbol)) throw new TypeError('Only US stock symbols are supported');
  return stock.symbol;
}

function timestamp(value: unknown): string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw new TypeError('Unreadable Tiingo timestamp');
  return new Date(value).toISOString();
}

function number(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new TypeError('Unreadable Tiingo price');
  return value;
}

function records(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw new TypeError('Unreadable Tiingo response');
  return value as Record<string, unknown>[];
}

export function createTiingo({ getJson = createJsonGetter({ hosts: [TIINGO_HOST] }), key, now = () => new Date() }: { getJson?: GetJson; key: string; now?: () => Date }) {
  if (!usable(key) || /[\r\n]/.test(key)) throw new TypeError('Invalid Tiingo credential');
  async function get(url: URL): Promise<unknown> {
    try { return await getJson(url, { authorization: `Token ${key}` }); }
    catch { throw new Error('Tiingo request failed'); }
  }
  function range(url: URL, from: Date, to: Date): void {
    if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from > to) throw new TypeError('Invalid date range');
    url.searchParams.set('startDate', from.toISOString().slice(0, 10));
    url.searchParams.set('endDate', to.toISOString().slice(0, 10));
  }
  return {
    async bars(stock: TiingoStock, interval: '5min' | 'daily', from: Date, to: Date): Promise<TiingoBars> {
      const symbol = symbolFor(stock);
      if (interval !== '5min' && interval !== 'daily') throw new TypeError('Invalid bar interval');
      const path = interval === 'daily' ? `/tiingo/daily/${symbol}/prices` : `/tiingo/equity/intraday/${symbol}/prices`;
      const url = new URL(path, `https://${TIINGO_HOST}`);
      range(url, from, to);
      if (interval === '5min') {
        url.searchParams.set('resampleFreq', '5min');
        url.searchParams.set('columns', 'open,high,low,close,volume');
      }
      const askedAt = now().toISOString();
      const bars = records(await get(url)).map(row => {
        const open = number(row.open), high = number(row.high), low = number(row.low), close = number(row.close);
        if (high < Math.max(open, close, low) || low > Math.min(open, close, high)) throw new TypeError('Unreadable Tiingo bar');
        const volume = row.volume;
        if (typeof volume !== 'number' || !Number.isFinite(volume) || volume < 0) throw new TypeError('Unreadable Tiingo volume');
        return { fromDate: timestamp(row.date), open, high, low, close, volume };
      });
      if (bars.length === 0) throw new Error('Tiingo returned no bars');
      return { symbol, interval, bars, source: 'tiingo', askedAt };
    },
    async latestPrice(stock: TiingoStock): Promise<TiingoPrice> {
      const symbol = symbolFor(stock);
      const rows = records(await get(new URL(`/tiingo/equity/intraday/${symbol}`, `https://${TIINGO_HOST}`)));
      if (rows.length !== 1 || rows[0].ticker !== symbol) throw new TypeError('Unreadable Tiingo quote');
      return { symbol, price: number(rows[0].tngoLast), at: timestamp(rows[0].timestamp), source: 'tiingo' };
    },
    async companyNews(stock: TiingoStock, from: Date, to: Date): Promise<TiingoNews[]> {
      const symbol = symbolFor(stock);
      const url = new URL('/tiingo/news', `https://${TIINGO_HOST}`);
      url.searchParams.set('tickers', symbol);
      range(url, from, to);
      return records(await get(url)).map(row => {
        if ((typeof row.id !== 'number' && typeof row.id !== 'string') || typeof row.title !== 'string' || !row.title.trim()) throw new TypeError('Unreadable Tiingo news');
        return { id: String(row.id), headline: row.title.trim(), description: typeof row.description === 'string' ? row.description : null, publishedAt: timestamp(row.publishedDate), source: 'tiingo' };
      });
    },
  };
}
