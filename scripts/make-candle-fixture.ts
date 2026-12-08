// Writes src/fixtures/generated-candles.json: made-up daily and 5-minute bars for AAPL and VOD.L in the
// shape eToro's candle answers take, so the tests run on realistic bars that hold no broker's data.
//   node scripts/make-candle-fixture.ts [--seed <text>] [--out <file>]
// The same seed always writes the same bytes. The bars are a seeded random walk with fat-tailed days,
// overnight gaps and a U-shaped intraday volume profile; on each day that has 5-minute bars, the daily
// bar is those bars' regular session added up, as an exchange's official daily bar is.
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const DEFAULT_SEED = 'agent-trader-generated-bars-31';

export interface Bar { fromDate: string; open: number; high: number; low: number; close: number; volume: number }
export interface Case { now: string; daily: Bar[]; fiveMinute: Bar[] }

interface Stock {
  symbol: string;
  start: number;
  // Daily log-return volatility and drift.
  sigma: number;
  drift: number;
  // Price increment the venue quotes in: cents for AAPL, a twentieth of a penny for VOD.L.
  tick: number;
  dailyVolume: number;
  // UTC minutes of the regular session in December: New York 14:30-21:00, London 08:00-16:30.
  open: number;
  close: number;
  // Whether 5-minute bars run outside the regular session, as eToro's US bars do almost round the clock.
  extended: boolean;
  firstDay: string;
  lastDailyDay: string;
  // The case's moment, and the first 5-minute bar a 1,000-bar read reaches back to.
  now: string;
  firstFiveMinute: string;
}

const STOCKS: Stock[] = [
  { symbol: 'AAPL', start: 214.6, sigma: 0.0165, drift: 0.0004, tick: 0.01, dailyVolume: 48e6, open: 14 * 60 + 30, close: 21 * 60, extended: true,
    firstDay: '2026-09-11', lastDailyDay: '2026-12-03', now: '2026-12-04T17:00:00.000Z', firstFiveMinute: '2026-12-01T08:05:00.000Z' },
  { symbol: 'VOD.L', start: 74.3, sigma: 0.0145, drift: -0.0003, tick: 0.05, dailyVolume: 21e6, open: 8 * 60, close: 16 * 60 + 30, extended: false,
    firstDay: '2026-09-11', lastDailyDay: '2026-12-03', now: '2026-12-04T12:00:00.000Z', firstFiveMinute: '2026-11-23T09:40:00.000Z' },
];

// eToro's US 5-minute bars pause twice a night: no bars start at 00:50-01:00 or 08:55-09:00 UTC.
const US_PAUSES = [[50, 60], [8 * 60 + 55, 9 * 60]];

function generator(seed: string): () => number {
  // FNV-1a of the seed, then mulberry32.
  let state = 2166136261;
  for (const char of seed) state = Math.imul(state ^ char.charCodeAt(0), 16777619) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function weekdays(from: string, to: string): string[] {
  const days: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    const day = new Date(t).getUTCDay();
    if (day !== 0 && day !== 6) days.push(new Date(t).toISOString().slice(0, 10));
  }
  return days;
}

function stockCase(stock: Stock, random: () => number): Case {
  const normal = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  // One day in twenty-five moves three times as far, as earnings and news days do.
  const shock = () => normal() * (random() < 0.04 ? 3 : 1);
  const round = (price: number) => Math.round(Math.round(price / stock.tick) * stock.tick * 100) / 100;
  const bar = (fromDate: string, open: number, high: number, low: number, close: number, volume: number): Bar => {
    const [o, c] = [round(open), round(close)];
    return { fromDate, open: o, high: Math.max(round(high), o, c), low: Math.min(round(low), o, c), close: c, volume: Math.max(1, Math.round(volume)) };
  };

  const today = stock.now.slice(0, 10);
  const days = weekdays(stock.firstDay, today);
  const intradayFrom = stock.firstFiveMinute.slice(0, 10);
  const daily: Bar[] = [];
  const fiveMinute: Bar[] = [];
  let last = stock.start;
  for (const day of days) {
    const dayVolume = stock.dailyVolume * Math.exp(0.3 * normal());
    if (day < intradayFrom) {
      const open = last * Math.exp(0.25 * stock.sigma * normal());
      const close = open * Math.exp(stock.drift + 0.95 * stock.sigma * shock());
      const high = Math.max(open, close) * Math.exp(Math.abs(0.45 * stock.sigma * normal()));
      const low = Math.min(open, close) * Math.exp(-Math.abs(0.45 * stock.sigma * normal()));
      const made = bar(`${day}T00:00:00.000Z`, open, high, low, close, dayVolume * (1 + 0.4 * Math.abs(Math.log(close / last)) / stock.sigma));
      daily.push(made);
      last = made.close;
      continue;
    }
    // A whole day of 5-minute bars, then cut to what the read reached and to bars started by the case's moment.
    const session: Bar[] = [];
    const daySigma = stock.sigma * (random() < 0.04 ? 3 : 1);
    const slots = (stock.close - stock.open) / 5;
    let price = last;
    for (let minute = 0; minute < 24 * 60; minute += 5) {
      const regular = minute >= stock.open && minute < stock.close;
      if (!regular && !stock.extended) continue;
      if (!regular && US_PAUSES.some(([from, to]) => minute >= from && minute <= to)) continue;
      const fromDate = new Date(Date.parse(`${day}T00:00:00Z`) + minute * 60_000).toISOString();
      let open = price;
      if (minute === stock.open) open = price * Math.exp(0.25 * stock.sigma * normal());
      let sigma: number, volume: number;
      if (regular) {
        // Busier at the open and the close than at midday.
        const slot = (minute - stock.open) / 5;
        const u = 1 + 1.6 * (Math.exp(-slot / 5) + Math.exp(-(slots - 1 - slot) / 4));
        sigma = daySigma * Math.sqrt(u / (slots * 1.4));
        volume = dayVolume / slots / 1.35 * u * Math.exp(0.35 * normal());
      } else {
        sigma = daySigma * 0.012;
        volume = 1500 * Math.exp(1.1 * normal());
      }
      const close = open * Math.exp(stock.drift / slots + sigma * normal());
      const high = Math.max(open, close) * Math.exp(Math.abs(0.5 * sigma * normal()));
      const low = Math.min(open, close) * Math.exp(-Math.abs(0.5 * sigma * normal()));
      const made = bar(fromDate, open, high, low, close, volume);
      session.push(made);
      price = made.close;
    }
    const regular = session.filter(item => {
      const minute = (Date.parse(item.fromDate) - Date.parse(`${day}T00:00:00Z`)) / 60_000;
      return minute >= stock.open && minute < stock.close;
    });
    if (day <= stock.lastDailyDay) {
      daily.push({ fromDate: `${day}T00:00:00.000Z`, open: regular[0].open, high: Math.max(...regular.map(item => item.high)), low: Math.min(...regular.map(item => item.low)),
        close: regular.at(-1)!.close, volume: regular.reduce((sum, item) => sum + item.volume, 0) });
    }
    last = regular.at(-1)!.close;
    fiveMinute.push(...session.filter(item => item.fromDate >= stock.firstFiveMinute && item.fromDate < stock.now));
  }
  return { now: stock.now, daily: daily.filter(item => item.fromDate.slice(0, 10) <= stock.lastDailyDay), fiveMinute };
}

export function generateCandles(seed = DEFAULT_SEED): { source: string; seed: string; cases: Record<string, Case> } {
  const cases: Record<string, Case> = {};
  for (const stock of STOCKS) cases[stock.symbol] = stockCase(stock, generator(`${seed}:${stock.symbol}`));
  return { source: 'Made-up bars from scripts/make-candle-fixture.ts, not market data', seed, cases };
}

// One bar per line, so a change to the generator shows as a readable diff.
export function formatCandles(data: ReturnType<typeof generateCandles>): string {
  const cases = Object.entries(data.cases).map(([symbol, item]) => {
    const list = (bars: Bar[]) => `[\n${bars.map(bar => JSON.stringify(bar)).join(',\n')}\n]`;
    return `${JSON.stringify(symbol)}:{"now":${JSON.stringify(item.now)},\n"daily":${list(item.daily)},\n"fiveMinute":${list(item.fiveMinute)}}`;
  });
  return `{"source":${JSON.stringify(data.source)},"seed":${JSON.stringify(data.seed)},"cases":{\n${cases.join(',\n')}}}\n`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { seed: { type: 'string', default: DEFAULT_SEED }, out: { type: 'string' } } });
  const out = values.out ?? fileURLToPath(new URL('../src/fixtures/generated-candles.json', import.meta.url));
  writeFileSync(out, formatCandles(generateCandles(values.seed)));
  console.log(`wrote ${out}`);
}
