// Intent: the approved Phase 3 scope - an expanded 50 to 200 stock US universe, with venue
// eligibility verified first. The eligibility answers have the shape eToro Demo returned for AAPL;
// the ticker rows are SEC company_tickers.json rows for the watchlist's US stocks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUniverse, parseUniverse, tickerMap } from './universe.ts';
import type { Eligibility } from '../broker/adapter.ts';

const answer = (symbol: string, canOpen: boolean): Eligibility => ({ symbol, instrument: canOpen ? 'etoro:1001' : null, canOpen, canClose: canOpen, allowOpenPosition: canOpen, allowEntryOrders: canOpen,
  fractionalUnits: true, maxUnits: 5841, minimumCents: 1000, allowedOrderQuantityType: 'all', unitsQuantityType: 'fractional' });
const SEC_ROWS = {
  0: { cik_str: 1045810, ticker: 'NVDA', title: 'NVIDIA CORP' },
  1: { cik_str: 789019, ticker: 'MSFT', title: 'MICROSOFT CORP' },
  2: { cik_str: 320193, ticker: 'AAPL', title: 'Apple Inc.' },
  3: { cik_str: 1018724, ticker: 'AMZN', title: 'AMAZON COM INC' },
  4: { cik_str: 1652044, ticker: 'GOOGL', title: 'Alphabet Inc.' },
};

test('Spec research universe: a candidate stays only when the venue can open it and the SEC lists it', () => {
  const { stocks, dropped } = buildUniverse(['AAPL', 'MSFT', 'NVDA', 'AMZN', 'GOOGL', 'BRK.B', 'AAPL'],
    [answer('AAPL', true), answer('MSFT', true), answer('NVDA', false), answer('AMZN', true), answer('BRK.B', true)], tickerMap(SEC_ROWS));
  assert.deepEqual(stocks, [{ symbol: 'AAPL', cik: 320193, name: 'Apple Inc.' }, { symbol: 'MSFT', cik: 789019, name: 'MICROSOFT CORP' }, { symbol: 'AMZN', cik: 1018724, name: 'AMAZON COM INC' }]);
  assert.deepEqual(dropped, [
    { symbol: 'NVDA', reason: 'the venue cannot open it' },
    { symbol: 'GOOGL', reason: 'the venue gave no eligibility answer' },
    { symbol: 'BRK.B', reason: 'the SEC ticker list does not have it' },
  ]);
});

test('Spec research universe: fewer than 50 stocks or a repeated symbol is refused', () => {
  const stocks = Object.values(SEC_ROWS).map(r => ({ symbol: r.ticker, cik: r.cik_str, name: r.title }));
  assert.throws(() => parseUniverse({ format: 1, venue: 'etoro', eligibleAt: '2026-12-07T10:00:00.000Z', stocks }), /50 to 200 stocks, not 5/);
  assert.throws(() => parseUniverse({ format: 1, venue: 'etoro', eligibleAt: '2026-12-07T10:00:00.000Z', stocks: [...stocks, stocks[0]] }), /lists NVDA twice/);
});
