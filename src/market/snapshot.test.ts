// Intent: the approved market data part - store everything in SQLite for replay, so a snapshot of what
// the trader knew at a moment can be rebuilt later from the file alone. Prices follow AAPL's eToro Demo
// daily bars read on 5 Dec 2026 (around 345 to 352, daily ranges of 4 to 8, volumes of 4 to 50 million).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMarketStore } from './store.ts';
import type { MarketStore } from './store.ts';
import { buildSnapshot } from './snapshot.ts';
import type { Candle } from '../broker/etoro.ts';

const AAPL = { symbol: 'AAPL', market: 'US' as const, cik: 320193 };
const ID = 1001;
const DAY_MS = 86_400_000;

function seeded(seed: number) {
  let state = seed >>> 0;
  return () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 2 ** 32; };
}

// Formal verification (property test, seed 20261205, 200 cases): a snapshot rebuilt at moment T from
// the finished store equals the snapshot built at T when the store held only what had been read by
// then, whatever was read afterwards. Each case varies 80 days of daily history, then 40 to 80 reads
// a few minutes apart in random order - an instrument id resolved at a random point, open flags
// (open, closed or missing), quotes, revisions of today's daily bar, 5-minute bars, news items (some
// repeated) and filings - and the moment T among them. The expected answer is the snapshot built at
// T itself; the rebuild must equal it.
test('Formal replay: a snapshot rebuilt at its moment equals the one built then, whatever was read later', () => {
  const random = seeded(20261205);
  const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)];
  const between = (low: number, high: number) => low + random() * (high - low);
  const cents = (value: number) => Math.round(value * 100) / 100;
  for (let n = 0; n < 200; n++) {
    const dir = mkdtempSync(join(tmpdir(), 'agent-trader-replay-'));
    const store = openMarketStore(join(dir, 'market.sqlite'));
    try {
      const start = Date.parse('2026-12-03T14:00:00Z');
      const history: Candle[] = [];
      let close = between(330, 360);
      for (let d = 80; d >= 1; d--) {
        const open = cents(close + between(-3, 3));
        const high = cents(Math.max(open, close) + between(0, 5));
        const low = cents(Math.min(open, close) - between(0, 5));
        close = cents(between(low, high));
        history.push({ fromDate: new Date(Date.parse('2026-12-03T00:00:00Z') - d * DAY_MS).toISOString(), open, high, low, close, volume: Math.round(between(4e6, 5e7)) });
      }
      const reads: ((store: MarketStore, at: string) => void)[] = [(s, at) => s.putCandles(ID, 'OneDay', history, at)];
      const count = 40 + Math.floor(random() * 41);
      const resolveAt = Math.floor(random() * count);
      const seen: { headline: string; minutesBefore: number }[] = [];
      for (let r = 0; r < count; r++) {
        if (r === resolveAt) { reads.push((s, at) => s.putInstrument('AAPL', ID, 'Apple', at)); continue; }
        const kind = pick(['flag', 'rate', 'rate', 'daily', 'five', 'news', 'filing'] as const);
        const price = cents(between(340, 356));
        if (kind === 'flag') { const open = pick([true, false, null]); reads.push((s, at) => s.putSessionFlag(ID, open, 'search', at)); }
        if (kind === 'rate') reads.push((s, at) => s.putRates([{ instrumentId: ID, ask: cents(price + 0.01), bid: price, lastExecution: random() < 0.8 ? price : null, date: at }], at));
        if (kind === 'daily') {
          const low = cents(price - between(0, 4)), high = cents(price + between(0, 4)), volume = Math.round(between(1e6, 3e7));
          reads.push((s, at) => s.putCandles(ID, 'OneDay', [{ fromDate: `${at.slice(0, 10)}T00:00:00Z`, open: cents(close + 0.5), high, low, close: price, volume }], at));
        }
        if (kind === 'five') {
          const volume = Math.round(between(5e4, 6e5));
          reads.push((s, at) => s.putCandles(ID, 'FiveMinutes', [{ fromDate: new Date(Math.floor(Date.parse(at) / 300_000) * 300_000).toISOString(), open: price, high: cents(price + 0.3), low: cents(price - 0.3), close: price, volume }], at));
        }
        if (kind === 'news') {
          const story = seen.length > 0 && random() < 0.3 ? pick(seen) : { headline: `Apple story ${n}-${r}`, minutesBefore: Math.floor(between(0, 600)) };
          seen.push(story);
          reads.push((s, at) => s.putNews({ source: 'finnhub', externalId: story.headline, headline: story.headline, summary: null, url: null, publisher: 'Reuters',
            publishedAt: new Date(Date.parse(at) - story.minutesBefore * 60_000).toISOString() }, 'AAPL', at));
        }
        if (kind === 'filing') {
          const accession = `0000320193-26-${String(n * 100 + r).padStart(6, '0')}`;
          reads.push((s, at) => s.putFiling({ accession, cik: 320193, symbol: 'AAPL', form: pick(['4', '8-K', '10-Q']), filedOn: at.slice(0, 10), acceptedAt: at, description: null,
            url: `https://www.sec.gov/Archives/edgar/data/320193/${accession.replace(/-/g, '')}/doc.htm` }, at));
        }
      }
      let time = start;
      const times = reads.map(() => (time += Math.floor(between(1, 8)) * 60_000));
      const moment = 1 + Math.floor(random() * (reads.length - 1));
      for (let r = 0; r < moment; r++) reads[r](store, new Date(times[r]).toISOString());
      const at = new Date(times[moment - 1] + Math.floor(between(0, 60)) * 1000);
      const then = JSON.parse(JSON.stringify(buildSnapshot(store, AAPL, at)));
      for (let r = moment; r < reads.length; r++) reads[r](store, new Date(times[r]).toISOString());
      const rebuilt = JSON.parse(JSON.stringify(buildSnapshot(store, AAPL, at)));
      assert.deepEqual(rebuilt, then, `case ${n}`);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  }
});
