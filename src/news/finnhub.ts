import { createBudget, systemClock } from '../broker/transport.ts';
import type { Clock } from '../broker/transport.ts';
import type { GetJson } from './http.ts';
import type { NewsInput } from '../market/store.ts';

// Finnhub company-news, free tier, for North American companies only. The key goes in the
// X-Finnhub-Token header, never in the address, so it stays out of logs.

export const FINNHUB_HOST = 'finnhub.io';
// The free tier allows 60 calls a minute; half of that leaves room for a second process.
export const FINNHUB_PER_MINUTE = 30;

const day = (date: Date) => date.toISOString().slice(0, 10);

export function parseCompanyNews(answer: unknown): NewsInput[] {
  if (!Array.isArray(answer)) throw new TypeError('Finnhub answered without a news list');
  const items: NewsInput[] = [];
  for (const raw of answer) {
    const item = raw && typeof raw === 'object' ? raw as Record<string, unknown> : null;
    if (!item || !Number.isSafeInteger(item.id) || !Number.isSafeInteger(item.datetime) || (item.datetime as number) <= 0 ||
        typeof item.headline !== 'string' || item.headline.trim() === '') continue;
    items.push({
      source: 'finnhub',
      externalId: String(item.id),
      headline: item.headline.trim(),
      summary: typeof item.summary === 'string' && item.summary.trim() !== '' ? item.summary.trim() : null,
      url: typeof item.url === 'string' && item.url !== '' ? item.url : null,
      publisher: typeof item.source === 'string' && item.source !== '' ? item.source : null,
      publishedAt: new Date((item.datetime as number) * 1000).toISOString(),
    });
  }
  return items;
}

export function createFinnhub({ getJson, key, clock = systemClock }: { getJson: GetJson; key: string; clock?: Clock }) {
  const budget = createBudget(FINNHUB_PER_MINUTE, clock);
  return {
    async companyNews(symbol: string, from: Date, to: Date): Promise<NewsInput[]> {
      if (!/^[A-Z][A-Z0-9.]{0,9}$/.test(symbol)) throw new TypeError('Invalid symbol');
      const url = new URL(`https://${FINNHUB_HOST}/api/v1/company-news`);
      url.searchParams.set('symbol', symbol);
      url.searchParams.set('from', day(from));
      url.searchParams.set('to', day(to));
      await budget.acquire();
      return parseCompanyNews(await getJson(url, { 'x-finnhub-token': key }));
    },
  };
}

export type Finnhub = ReturnType<typeof createFinnhub>;
