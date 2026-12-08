// Intent: the lab replays the bars the trading loop saw (the brief's backtest-versus-live parity).
// Exporting the market store writes only finished daily sessions, never the session still forming on
// the export day, and the folder it writes imports as a dataset that says it is not survivorship-free,
// since the watchlist holds only today's stocks. The store is the real market store in a temporary
// folder, holding the generated finished AAPL daily bars, 11 Sep to 3 Dec 2026, and a forming 4 Dec bar
// built from that day's generated five-minute bars, as the poller stores it while the session runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportMarket } from './market-export.ts';
import { importDataset, loadDataset } from './data.ts';
import { openMarketStore } from '../market/store.ts';
import type { Candle } from '../broker/adapter.ts';

const raw = JSON.parse(readFileSync(new URL('../fixtures/generated-candles.json', import.meta.url), 'utf8')) as
  { cases: Record<'AAPL', { now: string; daily: Candle[]; fiveMinute: Candle[] }> };
const { now, daily, fiveMinute } = raw.cases.AAPL;
const today = now.slice(0, 10);
const sessionSoFar = fiveMinute.filter(bar => bar.fromDate.slice(0, 10) === today);
const forming: Candle = {
  fromDate: `${today}T00:00:00.000Z`, open: sessionSoFar[0].open, close: sessionSoFar.at(-1)!.close,
  high: Math.max(...sessionSoFar.map(bar => bar.high)), low: Math.min(...sessionSoFar.map(bar => bar.low)),
  volume: sessionSoFar.reduce((sum, bar) => sum + (bar.volume ?? 0), 0),
};

test('Spec lab market export: the session forming on the export day is left out, and the folder imports as survivors only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lab-export-'));
  const store = openMarketStore(join(dir, 'market.sqlite'));
  try {
    store.putInstrument('AAPL', 1001, 'Apple', '2026-09-11T13:00:00.000Z');
    store.putCandles(1001, 'OneDay', daily, '2026-12-04T09:00:00.000Z');
    store.putCandles(1001, 'OneDay', [forming], now);
    assert.equal(store.candles(1001, 'OneDay', now, 1000).at(-1)!.fromDate.slice(0, 10), today);

    const folder = join(dir, 'dataset');
    assert.deepEqual(exportMarket(store, [{ symbol: 'AAPL', market: 'US' }], new Date(now), folder), [{ symbol: 'AAPL', bars: 60 }]);
    const manifest = importDataset(folder);
    assert.deepEqual(manifest.quarantined, []);
    assert.deepEqual(manifest.securities.map(s => [s.symbol, s.market, s.firstDate, s.lastDate, s.delisted]), [['AAPL', 'us', '2026-09-11', '2026-12-03', false]]);
    assert.equal(manifest.survivorshipFree, false);
    assert.equal(loadDataset(folder).securities[0].bars.at(-1)!.close, 236.4);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
