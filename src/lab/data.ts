// The lab's daily equity history: one folder per dataset, in a plain CSV layout any vendor's export
// can be turned into, checked before any backtest reads it.
//
//   universe.csv          symbol,market,first_date,last_date,delisted
//   bars/<SYMBOL>.csv     date,open,high,low,close,volume   (split- and dividend-adjusted)
//   actions.csv           symbol,date,kind,value             (optional: split or dividend)
//   verified-moves.csv    symbol,date,note                   (optional: moves a person checked)
//
// The universe lists every stock that traded in the period, delisted ones included, with the dates
// it traded, so a backtest on any day sees the stocks that existed that day and not only today's
// survivors. Dates are UTC calendar dates of each session. `market` names a market of the venue's
// cost model, such as us or uk.
//
// Importing checks every bars file and writes lab-manifest.json beside them with each file's
// SHA-256. A file that fails a check is quarantined: it is named in the manifest with its reasons and
// no backtest reads it. Loading checks every accepted file against its digest, so a file edited by
// hand after the import stops the load.

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface DailyBar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface Security {
  symbol: string;
  market: string;
  firstDate: string;
  lastDate: string;
  delisted: boolean;
  bars: DailyBar[];
}

export interface Dataset {
  digest: string;
  securities: Security[];
}

export interface Quarantined {
  file: string;
  reasons: string[];
}

export interface Manifest {
  format: 1;
  digest: string;
  files: Record<string, string>;
  securities: { symbol: string; market: string; firstDate: string; lastDate: string; delisted: boolean; bars: number }[];
  quarantined: Quarantined[];
  // False when no accepted stock is delisted, whether the universe lists none or every one was
  // quarantined: backtests on it see only survivors.
  survivorshipFree: boolean;
  firstDate: string | null;
  lastDate: string | null;
}

export const MANIFEST = 'lab-manifest.json';
// The longest calendar gap between two sessions a file may have: a long weekend with a holiday is 4
// days, and the four-day US close after 11 September 2001 left 7 days between sessions.
export const MAX_GAP_DAYS = 7;
// A close-to-close move beyond this many standard deviations of the stock's earlier moves, on a day
// with no split or dividend, is taken as a bad print until a person lists it in verified-moves.csv.
export const JUMP_SIGMAS = 10;
// The earlier moves the deviation is measured over: up to a year, and at least 20 before any move is
// judged.
const JUMP_WINDOW = 252;
const JUMP_MIN = 20;

const BARS_HEADER = 'date,open,high,low,close,volume';
const SYMBOL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

function isDate(value: string): boolean {
  if (!DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

const daysBetween = (from: string, to: string) => (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS;
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

function rows(text: string): string[][] {
  return text.split(/\r?\n/).filter(line => line.trim() !== '').map(line => line.split(',').map(cell => cell.trim()));
}

// A plain decimal, as an export writes it; no blanks, words or exponents.
function decimal(cell: string | undefined): number | null {
  if (cell === undefined || !/^-?\d+(\.\d+)?$/.test(cell)) return null;
  return Number(cell);
}

interface UniverseRow {
  symbol: string;
  market: string;
  firstDate: string;
  lastDate: string;
  delisted: boolean;
}

function readUniverse(folder: string): UniverseRow[] {
  const path = join(folder, 'universe.csv');
  if (!existsSync(path)) throw new Error('The dataset has no universe.csv');
  const [header, ...body] = rows(readFileSync(path, 'utf8'));
  if (header?.join(',') !== 'symbol,market,first_date,last_date,delisted') throw new Error('universe.csv must start with symbol,market,first_date,last_date,delisted');
  const seen = new Set<string>();
  return body.map((cells, i) => {
    const [symbol, market, firstDate, lastDate, delisted] = cells;
    const line = `universe.csv line ${i + 2}`;
    if (cells.length !== 5 || !SYMBOL.test(symbol) || !/^[a-z][a-z0-9-]{0,31}$/.test(market)) throw new Error(`${line} is not a symbol, market and dates`);
    if (!isDate(firstDate) || !isDate(lastDate) || lastDate < firstDate) throw new Error(`${line} has dates that are not a first and last date`);
    if (delisted !== 'true' && delisted !== 'false') throw new Error(`${line} must say true or false for delisted`);
    if (seen.has(symbol)) throw new Error(`${line} lists ${symbol} twice`);
    seen.add(symbol);
    return { symbol, market, firstDate, lastDate, delisted: delisted === 'true' };
  });
}

// symbol -> set of dates.
function readDated(folder: string, file: string, header: string, kinds?: readonly string[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const path = join(folder, file);
  if (!existsSync(path)) return out;
  const [first, ...body] = rows(readFileSync(path, 'utf8'));
  if (first?.join(',') !== header) throw new Error(`${file} must start with ${header}`);
  body.forEach((cells, i) => {
    const [symbol, date, kind] = cells;
    if (!SYMBOL.test(symbol ?? '') || !isDate(date ?? '') || (kinds && !kinds.includes(kind))) throw new Error(`${file} line ${i + 2} is not readable`);
    if (!out.has(symbol)) out.set(symbol, new Set());
    out.get(symbol)!.add(date);
  });
  return out;
}

// Every reason the file's bars cannot be trusted; none means it passes.
export function checkBars(text: string, listing: UniverseRow, events: ReadonlySet<string>, verified: ReadonlySet<string>): { bars: DailyBar[]; reasons: string[] } {
  const reasons: string[] = [];
  const [header, ...body] = rows(text);
  if (header?.join(',') !== BARS_HEADER) return { bars: [], reasons: [`the header is not ${BARS_HEADER}`] };
  const bars: DailyBar[] = [];
  body.forEach((cells, i) => {
    const line = i + 2;
    const [date, ...rest] = cells;
    const [open, high, low, close, volume] = rest.map(decimal);
    if (cells.length !== 6 || !isDate(date) || [open, high, low, close, volume].some(value => value === null)) {
      reasons.push(`line ${line} is not a date and five numbers`);
      return;
    }
    if (volume! < 0) reasons.push(`line ${line} has a negative volume`);
    if (!(open! > 0 && high! > 0 && low! > 0 && close! > 0)) reasons.push(`line ${line} has a price that is not above zero`);
    else if (high! < Math.max(open!, close!, low!) || low! > Math.min(open!, close!)) reasons.push(`line ${line} has a high or low outside its open and close`);
    bars.push({ date, open: open!, high: high!, low: low!, close: close!, volume: volume! });
  });
  for (let i = 1; i < bars.length; i++) {
    if (bars[i].date <= bars[i - 1].date) reasons.push(`${bars[i].date} does not come after ${bars[i - 1].date}`);
    else if (daysBetween(bars[i - 1].date, bars[i].date) > MAX_GAP_DAYS) reasons.push(`${bars[i - 1].date} to ${bars[i].date} is a gap of more than ${MAX_GAP_DAYS} days`);
  }
  if (bars.length === 0) reasons.push('the file has no bars');
  else if (bars[0].date !== listing.firstDate || bars[bars.length - 1].date !== listing.lastDate) {
    reasons.push(`the bars run ${bars[0].date} to ${bars[bars.length - 1].date}, not the universe's ${listing.firstDate} to ${listing.lastDate}`);
  }
  if (reasons.length > 0) return { bars, reasons };
  const moves = bars.slice(1).map((bar, i) => Math.log(bar.close / bars[i].close));
  moves.forEach((move, i) => {
    const earlier = moves.slice(Math.max(0, i - JUMP_WINDOW), i);
    if (earlier.length < JUMP_MIN) return;
    const mean = earlier.reduce((a, b) => a + b, 0) / earlier.length;
    const sd = Math.sqrt(earlier.reduce((a, b) => a + (b - mean) ** 2, 0) / (earlier.length - 1));
    const date = bars[i + 1].date;
    if (sd > 0 && Math.abs(move - mean) > JUMP_SIGMAS * sd && !events.has(date) && !verified.has(date)) {
      reasons.push(`${date} moved ${(Math.expm1(move) * 100).toFixed(2)}%, beyond ${JUMP_SIGMAS} standard deviations, with no split or dividend`);
    }
  });
  return { bars, reasons };
}

function digestOf(files: Record<string, string>): string {
  return sha256(Object.keys(files).sort().map(file => `${file}\t${files[file]}\n`).join(''));
}

// Checks every file of the dataset and writes its manifest. Throws only when the universe or an
// optional list cannot be read at all; a bad bars file is quarantined instead.
export function importDataset(folder: string): Manifest {
  const universe = readUniverse(folder);
  const events = readDated(folder, 'actions.csv', 'symbol,date,kind,value', ['split', 'dividend']);
  const verified = readDated(folder, 'verified-moves.csv', 'symbol,date,note');
  const files: Record<string, string> = {};
  for (const name of ['universe.csv', 'actions.csv', 'verified-moves.csv']) {
    if (existsSync(join(folder, name))) files[name] = sha256(readFileSync(join(folder, name)));
  }
  const quarantined: Quarantined[] = [];
  const securities: Manifest['securities'] = [];
  const barsFolder = join(folder, 'bars');
  const present = existsSync(barsFolder) ? readdirSync(barsFolder).filter(name => name.endsWith('.csv')) : [];
  for (const name of present) {
    if (!universe.some(row => `${row.symbol}.csv` === name)) quarantined.push({ file: `bars/${name}`, reasons: ['the universe does not list this stock'] });
  }
  for (const listing of universe) {
    const file = `bars/${listing.symbol}.csv`;
    if (!present.includes(`${listing.symbol}.csv`)) {
      quarantined.push({ file, reasons: ['the universe lists this stock but its bars file is missing'] });
      continue;
    }
    const bytes = readFileSync(join(folder, file));
    const { bars, reasons } = checkBars(bytes.toString('utf8'), listing, events.get(listing.symbol) ?? new Set(), verified.get(listing.symbol) ?? new Set());
    if (reasons.length > 0) {
      quarantined.push({ file, reasons });
      continue;
    }
    files[file] = sha256(bytes);
    securities.push({ ...listing, bars: bars.length });
  }
  const dates = securities.flatMap(security => [security.firstDate, security.lastDate]).sort();
  const manifest: Manifest = {
    format: 1,
    digest: digestOf(files),
    files,
    securities,
    quarantined,
    survivorshipFree: securities.some(security => security.delisted),
    firstDate: dates[0] ?? null,
    lastDate: dates[dates.length - 1] ?? null,
  };
  writeFileSync(join(folder, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

// The accepted securities of an imported dataset, after checking that no file changed since import.
export function loadDataset(folder: string): Dataset & { manifest: Manifest } {
  const path = join(folder, MANIFEST);
  if (!existsSync(path)) throw new Error('The dataset has not been imported: run the lab import first');
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as Manifest;
  if (manifest.format !== 1 || digestOf(manifest.files) !== manifest.digest) throw new Error('The dataset manifest does not match its own digest');
  for (const [file, digest] of Object.entries(manifest.files)) {
    if (!existsSync(join(folder, file)) || sha256(readFileSync(join(folder, file))) !== digest) {
      throw new Error(`${file} changed after the import; import the dataset again`);
    }
  }
  const securities = manifest.securities.map(listing => {
    const [, ...body] = rows(readFileSync(join(folder, `bars/${listing.symbol}.csv`), 'utf8'));
    const bars = body.map(([date, open, high, low, close, volume]) => ({ date, open: Number(open), high: Number(high), low: Number(low), close: Number(close), volume: Number(volume) }));
    return { symbol: listing.symbol, market: listing.market, firstDate: listing.firstDate, lastDate: listing.lastDate, delisted: listing.delisted, bars };
  });
  return { digest: manifest.digest, securities, manifest };
}
