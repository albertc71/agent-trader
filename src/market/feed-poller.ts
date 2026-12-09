import type { openTiingoStore } from './tiingo-store.ts';
import type { createTiingo, TiingoStock } from './tiingo.ts';

type Feed = ReturnType<typeof createTiingo>;
type FeedStore = ReturnType<typeof openTiingoStore>;
export type FeedRead = 'daily-bars' | 'five-minute-bars' | 'latest-price' | 'company-news';

export async function pollFeedStock(feed: Feed, store: FeedStore, stock: TiingoStock, now: () => Date = () => new Date(), only: readonly FeedRead[] = ['daily-bars', 'five-minute-bars', 'latest-price', 'company-news']): Promise<Record<FeedRead, boolean>> {
  if (stock.market !== 'US') throw new TypeError('Only US stocks can be polled');
  const end = now();
  if (!Number.isFinite(end.getTime())) throw new TypeError('Invalid poll time');
  const since = (days: number) => new Date(end.getTime() - days * 86_400_000);
  const results: Record<FeedRead, boolean> = { 'daily-bars': false, 'five-minute-bars': false, 'latest-price': false, 'company-news': false };
  const run = async (kind: FeedRead, action: () => Promise<void>) => {
    try {
      await action();
      store.markDatasetRead(stock.symbol, kind, now().toISOString(), true);
      results[kind] = true;
    } catch {
      store.markDatasetRead(stock.symbol, kind, now().toISOString(), false);
      results[kind] = false;
    }
  };
  if (only.includes('daily-bars')) await run('daily-bars', async () => {
    const bars = await feed.bars(stock, 'daily', since(500), end);
    store.putBars(bars, now().toISOString());
  });
  if (only.includes('five-minute-bars')) await run('five-minute-bars', async () => {
    const bars = await feed.bars(stock, '5min', since(50), end);
    store.putBars(bars, now().toISOString());
  });
  if (only.includes('latest-price')) await run('latest-price', async () => {
    const price = await feed.latestPrice(stock);
    store.putPrice(price, now().toISOString());
  });
  if (only.includes('company-news')) await run('company-news', async () => {
    const news = await feed.companyNews(stock, since(1), end);
    store.putNews(stock.symbol, news, now().toISOString());
  });
  return results;
}
