// Intent: a cached signed screen answers only its own question, apart from the plan-only screens,
// which share one key. Fixture rationale: scores in the shape the screener returns.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openJevStore } from './store.ts';

const at = new Date('2026-12-07T14:45:00.000Z');
const result = (entryMatch: number) => ({ entryMatch, invalidated: 0.05, model: 'jev-latest', inputTokens: 80, outputTokens: 5, costMicros: 4 });

function path(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'jev-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'jev.sqlite');
}

test('Chart screens: each of the eight subsets of three questions, written in one fixed order, leaves each answered only by its own screen', t => {
  const questions = [null, `breakout-20@1#${'a'.repeat(64)}`, `breakout-20@1#${'c'.repeat(64)}`];
  for (let mask = 0; mask < 8; mask++) {
    const store = openJevStore(path(t));
    const written = questions.filter((_, i) => mask & (1 << i));
    written.forEach(question => store.recordChartScreen({ symbol: 'AAPL', result: result((questions.indexOf(question) + 1) / 10), at, question }));
    questions.forEach((question, i) => {
      assert.equal(store.latestChartScreen('AAPL', at, undefined, question)?.entryMatch ?? null, written.includes(question) ? (i + 1) / 10 : null, `writes ${mask}, question ${i}`);
    });
    store.close();
  }
});

test('Chart screens: a file written before signed rules keeps its rows as plan screens and takes new ones', t => {
  const file = path(t);
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE chart_screens (id INTEGER PRIMARY KEY AUTOINCREMENT, screened_at TEXT NOT NULL, london_date TEXT NOT NULL, symbol TEXT NOT NULL,
    entry_match REAL NOT NULL, invalidated REAL NOT NULL, input_tokens INTEGER, cost_micros INTEGER NOT NULL);
    INSERT INTO chart_screens (screened_at, london_date, symbol, entry_match, invalidated, input_tokens, cost_micros) VALUES ('${at.toISOString()}', '2026-12-07', 'AAPL', 0.9, 0.05, 80, 4);`);
  old.close();
  const store = openJevStore(file);
  t.after(() => store.close());
  assert.equal(store.latestChartScreen('AAPL', at)?.entryMatch, 0.9);
  assert.equal(store.latestChartScreen('AAPL', at, undefined, 'breakout-20@1#aaa'), null);
  store.recordChartScreen({ symbol: 'AAPL', result: result(0.2), at, question: 'breakout-20@1#aaa' });
  assert.equal(store.latestChartScreen('AAPL', at, undefined, 'breakout-20@1#aaa')?.entryMatch, 0.2);
});
