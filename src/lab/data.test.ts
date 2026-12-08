// Intent: the brief's data ingestion with bad-print quarantine. A dataset keeps every listed stock,
// delisted ones included, for the dates it traded; a file with a jump beyond 10 standard deviations
// on a day with no split or dividend, a gap longer than a session break, a negative volume or dates
// that do not move forward is quarantined and named, and never reaches a backtest; a file changed
// after import stops the load. The fixture is the generated finished AAPL and VOD.L daily bars,
// 11 Sep to 3 Dec 2026, written in the lab's CSV layout.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importDataset, loadDataset } from './data.ts';
import type { Candle } from '../broker/adapter.ts';

const raw = JSON.parse(readFileSync(new URL('../fixtures/generated-candles.json', import.meta.url), 'utf8')) as
  { cases: Record<'AAPL' | 'VOD.L', { now: string; daily: Candle[] }> };
const rowsOf = (symbol: 'AAPL' | 'VOD.L') => raw.cases[symbol].daily.filter(bar => bar.fromDate.slice(0, 10) < raw.cases[symbol].now.slice(0, 10))
  .sort((a, b) => a.fromDate.localeCompare(b.fromDate))
  .map(bar => `${bar.fromDate.slice(0, 10)},${bar.open},${bar.high},${bar.low},${bar.close},${bar.volume ?? 0}`);
const HEADER = 'date,open,high,low,close,volume';

// AAPL whole, VOD.L whole, and VOD stood in as a stock delisted after 23 Oct (its first 31 days).
function dataset(edit: (lines: Record<string, string[]>) => void = () => {}, extra: Record<string, string> = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'lab-data-'));
  mkdirSync(join(folder, 'bars'));
  const lines: Record<string, string[]> = { AAPL: rowsOf('AAPL'), 'VOD.L': rowsOf('VOD.L'), VOD: rowsOf('VOD.L').slice(0, 31) };
  edit(lines);
  for (const [symbol, body] of Object.entries(lines)) writeFileSync(join(folder, 'bars', `${symbol}.csv`), `${[HEADER, ...body].join('\n')}\n`);
  const universe = ['symbol,market,first_date,last_date,delisted', 'AAPL,us,2026-09-11,2026-12-03,false', 'VOD.L,uk,2026-09-11,2026-12-03,false', 'VOD,uk,2026-09-11,2026-10-23,true'];
  writeFileSync(join(folder, 'universe.csv'), `${universe.join('\n')}\n`);
  for (const [file, text] of Object.entries(extra)) writeFileSync(join(folder, file), text);
  return folder;
}

// AAPL's close on 23 Oct, the 31st bar, written ten times too high: 2,716.50 after 22 Oct's 271.31.
const BAD_PRINT = (lines: Record<string, string[]>) => {
  const cells = lines.AAPL[30].split(',');
  lines.AAPL[30] = [cells[0], cells[1], String(Number(cells[4]) * 10), cells[3], String(Number(cells[4]) * 10), cells[5]].join(',');
};

test('Spec lab data: a clean dataset keeps every stock, delisted ones for the dates they traded', () => {
  const folder = dataset();
  try {
    const manifest = importDataset(folder);
    assert.deepEqual(manifest.quarantined, []);
    assert.deepEqual(manifest.securities.map(s => [s.symbol, s.bars, s.lastDate, s.delisted]),
      [['AAPL', 60, '2026-12-03', false], ['VOD.L', 60, '2026-12-03', false], ['VOD', 31, '2026-10-23', true]]);
    assert.equal(manifest.survivorshipFree, true);
    const loaded = loadDataset(folder);
    assert.equal(loaded.securities.find(s => s.symbol === 'VOD')!.bars.at(-1)!.close, 69.4);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('Spec lab data: a tenfold close with no split or dividend is quarantined and never loaded', () => {
  const folder = dataset(BAD_PRINT);
  try {
    const manifest = importDataset(folder);
    assert.equal(manifest.quarantined.length, 1);
    assert.equal(manifest.quarantined[0].file, 'bars/AAPL.csv');
    assert.match(manifest.quarantined[0].reasons.join('\n'), /^2026-10-23 moved 901\.25%, beyond 10 standard deviations/);
    assert.deepEqual(loadDataset(folder).securities.map(s => s.symbol), ['VOD.L', 'VOD']);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('Spec lab data: the same move is kept on a listed split day or a verified day', () => {
  const exemptions: Record<string, string>[] = [{ 'actions.csv': 'symbol,date,kind,value\nAAPL,2026-10-23,split,0.1\n' }, { 'verified-moves.csv': 'symbol,date,note\nAAPL,2026-10-23,checked against the exchange\n' }];
  for (const extra of exemptions) {
    const folder = dataset(BAD_PRINT, extra);
    try { assert.deepEqual(importDataset(folder).quarantined, []); } finally { rmSync(folder, { recursive: true, force: true }); }
  }
});

test('Spec lab data: a gap over 7 days, a negative volume and a date out of order are each named', () => {
  const folder = dataset(lines => {
    lines.AAPL.splice(20, 6);
    lines['VOD.L'][10] = lines['VOD.L'][10].replace(/,\d+$/, ',-5');
    [lines.VOD[4], lines.VOD[5]] = [lines.VOD[5], lines.VOD[4]];
  });
  try {
    const reasons = Object.fromEntries(importDataset(folder).quarantined.map(q => [q.file, q.reasons.join('\n')]));
    assert.match(reasons['bars/AAPL.csv'], /2026-10-08 to 2026-10-19 is a gap of more than 7 days/);
    assert.match(reasons['bars/VOD.L.csv'], /line 12 has a negative volume/);
    assert.match(reasons['bars/VOD.csv'], /2026-09-17 does not come after 2026-09-18/);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('Spec lab data: when the only delisted stock is quarantined, the dataset is survivors only', () => {
  const folder = dataset(lines => { lines.VOD[10] = lines.VOD[10].replace(/,\d+$/, ',-5'); });
  try {
    const manifest = importDataset(folder);
    assert.deepEqual(manifest.quarantined.map(q => q.file), ['bars/VOD.csv']);
    assert.equal(manifest.survivorshipFree, false);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('Spec lab data: a bars file changed after import stops the load', () => {
  const folder = dataset();
  try {
    importDataset(folder);
    appendFileSync(join(folder, 'bars', 'VOD.csv'), '2026-10-26,69,70,68,69.5,1000\n');
    assert.throws(() => loadDataset(folder), /bars\/VOD\.csv changed after the import/);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
