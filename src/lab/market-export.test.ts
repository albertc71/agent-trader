// Intent: the lab replays the bars the trading loop saw (the brief's backtest-versus-live parity).
// Exporting the market store writes only finished daily sessions, never the session still forming on
// the export day, and the folder it writes imports as a dataset that says it is not survivorship-free,
// since the watchlist holds only today's stocks. The store is the real market store in a temporary
// folder, holding the generated finished AAPL daily bars, 11 Sep to 3 Dec 2026, and a forming 4 Dec bar
// built from that day's generated five-minute bars, as the poller stores it while the session runs.
// One of the 60 generated bars is dated Thanksgiving, 26 Nov, when NYSE was shut, so 59 are sessions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { exportMarket } from './market-export.ts';
import { importDataset, loadDataset } from './data.ts';
import { openMarketStore } from '../market/store.ts';
import { NYSE_HOLIDAYS, NYSE_HOLIDAYS_2022_TO_2025 } from '../market/test-nyse-days.ts';
import { LSE_HOLIDAYS, LSE_HOLIDAYS_2022_TO_2025 } from '../market/test-lse-days.ts';
import type { Candle } from '../broker/adapter.ts';
import type { WatchedStock } from '../watchlist.ts';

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
    assert.deepEqual(exportMarket(store, [{ symbol: 'AAPL', market: 'US' }], new Date(now), folder), [{ symbol: 'AAPL', bars: 59 }]);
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

// Operator reference, market data: a daily close needs a request sent once the whole interval ended.
// On Monday, check both Friday starts against a noon read and the three milliseconds around the end.
// The latter replies all arrive after the boundary, even the one requested just before it.
test('Formal lab market export: a past session last requested while forming is not a close', t => {
  const dir = mkdtempSync(join(tmpdir(), 'lab-export-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const monday = new Date('2026-12-07T14:00:00Z');
  for (const start of ['00:00', '14:30']) {
    const friday = { ...forming, fromDate: `2026-12-04T${start}:00.000Z` };
    const end = Date.parse(`2026-12-05T${start}:00.000Z`);
    const reply = new Date(end + 2).toISOString();
    for (const [asked, fetched, finished] of [
      [now, now, false],
      [new Date(end - 1).toISOString(), reply, false],
      [new Date(end).toISOString(), reply, true],
      [new Date(end + 1).toISOString(), reply, true],
    ] as const) {
      const store = openMarketStore(':memory:');
      try {
        store.putInstrument('AAPL', 1001, 'Apple', now);
        store.putCandles(1001, 'OneDay', daily.slice(-1), now);
        store.putCandles(1001, 'OneDay', [friday], fetched, asked);
        const folder = mkdtempSync(join(dir, 'case-'));
        exportMarket(store, [{ symbol: 'AAPL', market: 'US' }], monday, folder);
        const rows = readFileSync(join(folder, 'bars', 'AAPL.csv'), 'utf8').trimEnd().split('\n').slice(1);
        const expected = finished ? ['2026-12-03', '2026-12-04'] : ['2026-12-03'];
        assert.deepEqual(rows.map(row => row.split(',')[0]), expected, `${start}, requested ${asked}`);
      } finally { store.close(); }
    }
  }
});

// Files that predate request timestamps record only the answer. Only a new, timed read can confirm
// one of those closes, even when the prices and volume are unchanged.
test('Spec lab market export: an old file needs a recorded post-end request before a bar qualifies', t => {
  const dir = mkdtempSync(join(tmpdir(), 'lab-export-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'market.sqlite');
  const old = new DatabaseSync(file);
  try {
    old.exec('BEGIN');
    old.exec(readFileSync(new URL('../fixtures/market-before-rule-versions.sql', import.meta.url), 'utf8'));
    old.exec('COMMIT');
  } finally { old.close(); }
  const store = openMarketStore(file);
  try {
    const at = new Date('2026-12-07T14:00:00Z');
    const stocks: WatchedStock[] = [{ symbol: 'AAPL', market: 'US' }];
    assert.deepEqual(exportMarket(store, stocks, at, dir), []);
    assert.equal(existsSync(join(dir, 'bars', 'AAPL.csv')), false);
    store.putCandles(1001, 'OneDay', daily.slice(-1), at.toISOString(), '2026-12-07T13:59:59Z');
    assert.deepEqual(exportMarket(store, stocks, at, dir), [{ symbol: 'AAPL', bars: 1 }]);
    assert.equal(importDataset(dir).firstDate, '2026-12-03');
  } finally { store.close(); }
});

// Intent (the decision to reject exports holding bars before 2022): the exchange calendar knows which days
// NYSE and LSE opened only from 1 Jan 2022, so an export that reads a watched stock's finished daily bar dated
// earlier is refused, with nothing written, rather than classified by rules that do not hold then. In 2020 London's early May
// bank holiday moved from Monday 4 May to Friday 8 May, so the recurring rules take the 4 May session for a
// holiday: the store holds a VOD.L bar for 4 May 2020 beside the generated AAPL bars of 2026, and the export is
// refused though the rules would leave that bar out. MSFT's bars for 31 Dec 2021, the last day before the
// calendar's range, and 3 Jan 2022 are refused too, though the newer one is inside it.
test('Spec lab market export: a watched stock\'s finished daily bar dated before 2022 stops the export, and nothing is written', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lab-export-'));
  const store = openMarketStore(join(dir, 'market.sqlite'));
  try {
    store.putInstrument('AAPL', 1001, 'Apple', '2026-09-11T13:00:00.000Z');
    store.putCandles(1001, 'OneDay', daily, '2026-12-04T09:00:00.000Z');
    store.putInstrument('VOD.L', 1002, 'Vodafone Group PLC', '2020-05-01T07:00:00.000Z');
    store.putCandles(1002, 'OneDay', [{ fromDate: '2020-05-04T00:00:00.000Z', open: 1.1186, high: 1.129, low: 1.095, close: 1.11, volume: 85_000_000 }], '2020-05-05T07:00:00.000Z');
    const stocks: WatchedStock[] = [{ symbol: 'AAPL', market: 'US' }, { symbol: 'VOD.L', market: 'UK' }];
    const folder = join(dir, 'dataset');
    assert.throws(() => exportMarket(store, stocks, new Date(now), folder), /^Error: VOD\.L has a daily bar dated 2020-05-04, before 2022-01-01\b/);
    assert.equal(existsSync(folder), false);

    store.putInstrument('MSFT', 1003, 'Microsoft', '2021-12-30T14:00:00.000Z');
    store.putCandles(1003, 'OneDay', [
      { fromDate: '2021-12-31T00:00:00.000Z', open: 341.91, high: 344.3, low: 336.27, close: 336.32, volume: 18_000_000 },
      { fromDate: '2022-01-03T00:00:00.000Z', open: 335.35, high: 338, low: 329.78, close: 334.75, volume: 28_865_100 },
    ], '2022-01-04T14:00:00.000Z');
    assert.throws(() => exportMarket(store, [{ symbol: 'AAPL', market: 'US' }, { symbol: 'MSFT', market: 'US' }], new Date(now), folder), /^Error: MSFT has a daily bar dated 2021-12-31, before 2022-01-01\b/);
    assert.equal(existsSync(folder), false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// Rule (the ask that the export leave out daily bars dated a weekend or an NYSE or LSE holiday, so a
// backtest of exported eToro bars never trades on a day the exchange was shut): an exported dataset holds,
// for each stock, exactly the finished daily bars dated days its own exchange opened, NYSE for a US stock
// and LSE for a London one. No bar dated a weekend or a holiday of that exchange is written, and no bar
// dated one of its sessions is left out, early closes and half days included.
//
// Formal verification (bounded check, every day of 2022 to 2028): the store holds a daily bar for every
// calendar day from 1 Jan 2022 to 31 Dec 2028 for AAPL and VOD.L, weekends and holidays included, each with
// its own prices. From 2022 on, as far back as a store's daily history reaches, so closures no recurring
// rule gives are covered: NYSE's on 9 Jan 2025 and London's moved and extra bank holidays of 2022 and 2023.
// The export at the start of 1 Jan 2029 is compared with files worked out here from the typed NYSE and LSE
// holiday lists and the weekdays, which never consult the exchange calendar's own rules.
test('Formal lab market export: on every day of 2022 to 2028 a daily bar dated a weekend or a holiday of the stock\'s own exchange is left out, and every session is kept', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lab-export-'));
  const store = openMarketStore(join(dir, 'market.sqlite'));
  const stocks: { stock: WatchedStock; id: number; holidays: Set<string> }[] = [
    { stock: { symbol: 'AAPL', market: 'US' }, id: 1001, holidays: new Set([...NYSE_HOLIDAYS_2022_TO_2025, ...NYSE_HOLIDAYS]) },
    { stock: { symbol: 'VOD.L', market: 'UK' }, id: 1002, holidays: new Set([...LSE_HOLIDAYS_2022_TO_2025, ...LSE_HOLIDAYS]) },
  ];
  const opens = (holidays: Set<string>, date: string) => {
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    return weekday !== 0 && weekday !== 6 && !holidays.has(date);
  };
  try {
    for (const { stock, id } of stocks) store.putInstrument(stock.symbol, id, stock.symbol, '2021-12-31T14:00:00.000Z');
    const expected = new Map<string, string[]>(stocks.map(({ stock }) => [stock.symbol, []]));
    let days = 0;
    for (let at = Date.parse('2022-01-01T00:00:00Z'), k = 0; at <= Date.parse('2028-12-31T00:00:00Z'); at += 86_400_000, k++) {
      const date = new Date(at).toISOString().slice(0, 10);
      stocks.forEach(({ stock, id, holidays }, s) => {
        const close = 100 + s * 50 + (k % 37) * 0.5 + (k % 11) * 0.25;
        const bar: Candle = { fromDate: `${date}T00:00:00.000Z`, open: close - 0.25, high: close + 1 + (k % 5), low: close - 1 - (k % 3), close, volume: 1000 + k };
        store.putCandles(id, 'OneDay', [bar], new Date(at + 86_400_000).toISOString());
        if (opens(holidays, date)) expected.get(stock.symbol)!.push(`${date},${bar.open},${bar.high},${bar.low},${bar.close},${bar.volume}`);
      });
      days++;
    }
    const folder = join(dir, 'dataset');
    const written = exportMarket(store, stocks.map(({ stock }) => stock), new Date('2029-01-01T00:00:00.000Z'), folder);
    // 2022 to 2025 hold 260, 260, 262 and 261 weekdays, less NYSE's 9, 10, 10 and 11 holidays on weekdays and
    // LSE's 10, 9, 8 and 8; 2026 to 2028 hold 261, 261 and 260, less NYSE's 10, 10 and 9 and LSE's 8 a year.
    assert.deepEqual([days, ...written.map(item => [item.symbol, item.bars])], [2557, ['AAPL', 1003 + 753], ['VOD.L', 1008 + 758]]);
    for (const { stock } of stocks) {
      const rows = readFileSync(join(folder, 'bars', `${stock.symbol}.csv`), 'utf8').trimEnd().split('\n').slice(1);
      const want = expected.get(stock.symbol)!;
      const extra = rows.filter(row => !want.includes(row)).slice(0, 10);
      const missing = want.filter(row => !rows.includes(row)).slice(0, 10);
      assert.deepEqual({ extra, missing, inOrder: JSON.stringify(rows) === JSON.stringify(want) }, { extra: [], missing: [], inOrder: true }, stock.symbol);
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
