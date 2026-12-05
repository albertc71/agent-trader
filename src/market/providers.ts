import { systemClock } from '../broker/transport.ts';
import type { Clock } from '../broker/transport.ts';
import type { Edgar } from '../news/edgar.ts';
import type { Finnhub } from '../news/finnhub.ts';
import type { WatchedStock } from '../watchlist.ts';
import { createPoller } from './poller.ts';
import type { MarketBroker } from './poller.ts';
import type { MarketStore } from './store.ts';

// Which providers a market poll run opens, by its mode, and the run itself. Each provider is made
// only by its factory, so a mode that leaves one out never reads its key or sends it a request:
//   all          eToro, Finnhub (when its key can be read) and SEC, for the given minutes;
//   broker-only  eToro alone; the Finnhub key is never looked up;
//   sec-only     one round of SEC filings; no key is read and eToro is never called;
//   news-only    one round of Finnhub news; eToro and SEC are never called.

export type PollMode = 'all' | 'broker-only' | 'sec-only' | 'news-only';

export interface ProviderFactories {
  // The Finnhub key, or null when none is kept. It may throw when the key store fails.
  finnhubKey(): string | null;
  broker(): MarketBroker;
  finnhub(key: string): Finnhub;
  edgar(): Edgar;
}

export interface Providers {
  broker: MarketBroker | null;
  finnhub: Finnhub | null;
  edgar: Edgar | null;
}

// Fixed text only: a key store's error can name the entry it failed on.
export const FINNHUB_KEY_FAILED = 'The Finnhub key could not be read: US news is not polled this run.';
export const NO_FINNHUB_KEY = 'No Finnhub key: US news is not polled this run.';

export function chooseProviders(mode: PollMode, make: ProviderFactories, say: (line: string) => void): Providers {
  const wantsNews = mode === 'all' || mode === 'news-only';
  let finnhub: Finnhub | null = null;
  if (wantsNews) {
    let key: string | null | undefined;
    try { key = make.finnhubKey(); } catch { say(FINNHUB_KEY_FAILED); }
    if (key) finnhub = make.finnhub(key);
    else if (key !== undefined) say(NO_FINNHUB_KEY);
  }
  return {
    broker: mode === 'all' || mode === 'broker-only' ? make.broker() : null,
    finnhub,
    edgar: mode === 'all' || mode === 'sec-only' ? make.edgar() : null,
  };
}

// Stands in for eToro in a mode that reads no market data; the one-round modes never call it.
const NO_BROKER: MarketBroker = {
  search: () => Promise.reject(new Error('eToro is not read in this mode')),
  rates: () => Promise.reject(new Error('eToro is not read in this mode')),
  candles: () => Promise.reject(new Error('eToro is not read in this mode')),
};

export interface PollRun {
  mode: PollMode;
  minutes: number;
  make: ProviderFactories;
  store: MarketStore;
  stocks: readonly WatchedStock[];
  say: (line: string) => void;
  clock?: Clock;
}

export async function runMarketPoll({ mode, minutes, make, store, stocks, say, clock = systemClock }: PollRun): Promise<Providers> {
  const providers = chooseProviders(mode, make, say);
  const poller = createPoller({ broker: providers.broker ?? NO_BROKER, store, stocks, finnhub: providers.finnhub, edgar: providers.edgar, clock });
  if (mode === 'sec-only') await poller.pollFilings();
  else if (mode === 'news-only') await poller.pollNews();
  else await poller.runUntil(clock.now() + minutes * 60_000);
  return providers;
}
