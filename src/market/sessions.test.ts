// Intent: the approved market data part - trading hours come from eToro's open flags, since eToro has
// no hours endpoint. eToro Demo's live search for AAPL on Saturday 5 Dec 2026 answered isOpen null and
// isExchangeOpen false.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMarketStore } from './store.ts';
import { noteOrderState, noteSearchFlag, sessionState } from './sessions.ts';
import type { Instrument } from '../broker/adapter.ts';

const saturday: Instrument = { instrumentId: 1001, symbol: 'AAPL', displayName: 'Apple', exchangeId: null, isOpen: null, isExchangeOpen: false, currentRate: 236.06 };

test('Spec trading hours: with isOpen missing, isExchangeOpen decides; an answer with neither keeps the last flag until it is 15 minutes old', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-sessions-'));
  const store = openMarketStore(join(dir, 'market.sqlite'));
  try {
    noteSearchFlag(store, saturday, '2026-12-05T16:46:32.000Z');
    assert.equal(sessionState(store, 1001, '2026-12-05T16:50:00.000Z'), 'closed');
    noteSearchFlag(store, { ...saturday, isExchangeOpen: true }, '2026-12-05T16:51:00.000Z');
    assert.equal(sessionState(store, 1001, '2026-12-05T16:52:00.000Z'), 'open');
    noteSearchFlag(store, { ...saturday, isExchangeOpen: null }, '2026-12-05T16:56:00.000Z');
    assert.equal(sessionState(store, 1001, '2026-12-05T16:57:00.000Z'), 'open');
    assert.equal(sessionState(store, 1001, '2026-12-05T17:06:01.000Z'), 'unknown');
    assert.equal(sessionState(store, 1004, '2026-12-05T16:57:00.000Z'), 'unknown');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('Spec trading hours: status 11 keeps the exchange closed after the flags go stale, until a later open flag', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-sessions-'));
  const store = openMarketStore(join(dir, 'market.sqlite'));
  try {
    noteSearchFlag(store, { ...saturday, isExchangeOpen: true }, '2026-12-04T15:00:00.000Z');
    noteOrderState(store, 1001, { state: 'pending', waitingForMarket: true }, '2026-12-04T15:01:00.000Z');
    noteSearchFlag(store, { ...saturday, isExchangeOpen: null }, '2026-12-04T15:05:00.000Z');
    noteSearchFlag(store, { ...saturday, isExchangeOpen: false }, '2026-12-04T15:10:00.000Z');
    // 40 minutes on, every flag is stale, but the order still waits for the market: neither a missing
    // flag nor a closed one reopens it.
    assert.equal(sessionState(store, 1001, '2026-12-04T15:41:00.000Z'), 'closed');
    noteSearchFlag(store, { ...saturday, isExchangeOpen: true }, '2026-12-04T15:45:00.000Z');
    assert.equal(sessionState(store, 1001, '2026-12-04T15:46:00.000Z'), 'open');
    assert.equal(sessionState(store, 1001, '2026-12-04T16:01:00.000Z'), 'unknown');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
