import { pollFeedStock } from './feed-poller.ts';
import type { FeedRead } from './feed-poller.ts';
import type { createTiingo, TiingoStock } from './tiingo.ts';
import type { openTiingoStore } from './tiingo-store.ts';

const intervals: Readonly<Record<FeedRead, number>> = {
  'latest-price': 30_000,
  'five-minute-bars': 5 * 60_000,
  'company-news': 5 * 60_000,
  'daily-bars': 6 * 60 * 60_000,
};
const order: readonly FeedRead[] = ['latest-price', 'five-minute-bars', 'company-news', 'daily-bars'];

export function createFeedScheduler(options: { feed: ReturnType<typeof createTiingo>; store: ReturnType<typeof openTiingoStore>; stocks: readonly TiingoStock[]; now?: () => Date }) {
  const now = options.now ?? (() => new Date());
  const attempts = new Map<string, number>();
  let running: Promise<void> | null = null;

  function runDue(): Promise<void> {
    if (running) return running;
    running = (async () => {
      const at = now().getTime();
      if (!Number.isFinite(at)) throw new TypeError('Invalid feed scheduler time');
      const jobs: { stock: TiingoStock; dataset: FeedRead }[] = [];
      for (const dataset of order) for (const stock of options.stocks) {
        if (stock.market !== 'US') continue;
        const key = `${stock.symbol}:${dataset}`;
        const previous = attempts.get(key);
        if (previous !== undefined && at >= previous && at - previous < intervals[dataset]) continue;
        attempts.set(key, at);
        jobs.push({ stock, dataset });
      }
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, async () => {
        while (next < jobs.length) {
          const job = jobs[next++];
          await pollFeedStock(options.feed, options.store, job.stock, now, [job.dataset]);
        }
      }));
    })().finally(() => { running = null; });
    return running;
  }

  async function drain(): Promise<void> { await running; }
  return { runDue, drain };
}
