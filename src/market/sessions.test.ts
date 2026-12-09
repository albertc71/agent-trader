// Intent: a watchlist stock reads open during its exchange's regular hours. eToro has no hours endpoint,
// and its live search on Monday 7 Dec 2026, inside New York and London regular hours, sent no isOpen and
// isExchangeOpen false for all ten watchlist stocks, but isCurrentlyTradable true for all ten.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMarketStore } from './store.ts';
import { inRegularHours, noteOrderState, noteSearchFlag, sessionEvidence, sessionState } from './sessions.ts';

const aapl = (isCurrentlyTradable: boolean | null) => ({ instrumentId: 1001, isCurrentlyTradable });
const vod = (isCurrentlyTradable: boolean | null) => ({ instrumentId: 7078, isCurrentlyTradable });

function withStore(run: (store: ReturnType<typeof openMarketStore>) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-sessions-'));
  const store = openMarketStore(join(dir, 'market.sqlite'));
  try { run(store); } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
}

test('Spec trading hours: inside regular hours isCurrentlyTradable decides; an answer without it keeps the last flag until it is 15 minutes old', () => withStore(store => {
  // Monday 7 Dec 2026, 15:22 London: 10:22 in New York.
  noteSearchFlag(store, aapl(true), '2026-12-07T15:22:46.930Z');
  assert.deepEqual(sessionEvidence(store, 'US', 1001, '2026-12-07T15:23:00.000Z'), { state: 'open', flag: { seq: 1, open: true, source: 'search-tradable', at: '2026-12-07T15:22:46.930Z' } });
  noteSearchFlag(store, aapl(false), '2026-12-07T15:27:00.000Z');
  assert.equal(sessionState(store, 'US', 1001, '2026-12-07T15:28:00.000Z'), 'closed');
  noteSearchFlag(store, aapl(null), '2026-12-07T15:32:00.000Z');
  assert.equal(sessionState(store, 'US', 1001, '2026-12-07T15:33:00.000Z'), 'closed');
  assert.equal(sessionState(store, 'US', 1001, '2026-12-07T15:42:01.000Z'), 'unknown');
  assert.equal(sessionState(store, 'US', 1004, '2026-12-07T15:23:00.000Z'), 'unknown');
}));

test('Spec trading hours: outside its regular weekday hours a stock reads closed while eToro still says tradable', () => withStore(store => {
  const at = (market: 'US' | 'UK', id: number, time: string) => {
    noteSearchFlag(store, { instrumentId: id, isCurrentlyTradable: true }, new Date(Date.parse(time) - 60_000).toISOString());
    return sessionState(store, market, id, time);
  };
  // Winter: New York 09:30-16:00 is 14:30-21:00 London, and London 08:00-16:30 is the same in UTC.
  assert.deepEqual(['2026-12-07T14:29:59.000Z', '2026-12-07T14:30:00.000Z', '2026-12-07T20:59:59.000Z', '2026-12-07T21:00:00.000Z'].map(time => at('US', 1001, time)),
    ['closed', 'open', 'open', 'closed']);
  assert.deepEqual(['2026-12-07T07:59:59.000Z', '2026-12-07T08:00:00.000Z', '2026-12-07T16:29:59.000Z', '2026-12-07T16:30:00.000Z'].map(time => at('UK', 7078, time)),
    ['closed', 'open', 'open', 'closed']);
  // Saturday 12 Dec 2026 at midday in both cities.
  assert.equal(at('US', 1001, '2026-12-12T17:00:00.000Z'), 'closed');
  assert.equal(at('UK', 7078, '2026-12-12T12:00:00.000Z'), 'closed');
  assert.deepEqual(sessionEvidence(store, 'UK', 7078, '2026-12-12T12:00:00.000Z'), { state: 'closed', flag: null });
}));

// Intent: on New York exchange holidays and early-close days a US stock reads closed outside that day's
// actual trading hours. eToro's live search still called US stocks tradable after New York's close on
// 7 Dec 2026, so the flag here is true throughout; NYSE closes at 13:00 on Thursday 24 Dec 2026 and all
// day on Friday 25 Dec and Thanksgiving, Thursday 26 Nov 2026, when London trades as usual.
test('Spec trading hours: a US stock reads closed on a New York holiday and from 13:00 on an early close while eToro still says tradable', () => withStore(store => {
  const at = (market: 'US' | 'UK', id: number, time: string) => {
    noteSearchFlag(store, { instrumentId: id, isCurrentlyTradable: true }, new Date(Date.parse(time) - 60_000).toISOString());
    return sessionState(store, market, id, time);
  };
  // 24 Dec: 09:30, 12:59:59, 13:00 and 15:59:59 in New York.
  assert.deepEqual(['2026-12-24T14:30:00.000Z', '2026-12-24T17:59:59.000Z', '2026-12-24T18:00:00.000Z', '2026-12-24T20:59:59.000Z'].map(time => at('US', 1001, time)),
    ['open', 'open', 'closed', 'closed']);
  assert.equal(at('US', 1001, '2026-12-25T16:00:00.000Z'), 'closed');
  assert.deepEqual(sessionEvidence(store, 'US', 1001, '2026-12-25T16:00:00.000Z'), { state: 'closed', flag: null });
  // Thanksgiving, 10:00 in New York and 15:00 in London.
  assert.deepEqual([at('US', 1001, '2026-11-26T15:00:00.000Z'), at('UK', 7078, '2026-11-26T15:00:00.000Z')], ['closed', 'open']);
}));

// Intent: on London Stock Exchange holidays and half days a London stock reads closed outside that day's
// actual trading hours. What eToro's search answers then has not been seen, so the flag here is true
// throughout; LSE's closing process starts at 12:30 on Thursday 24 Dec 2026, and LSE is shut on Friday
// 25 Dec and on Monday 28 Dec, Boxing Day's substitute, when New York trades as usual.
test('Spec trading hours: a London stock reads closed on a London holiday and from 12:30 on a half day while eToro still says tradable', () => withStore(store => {
  const at = (market: 'US' | 'UK', id: number, time: string) => {
    noteSearchFlag(store, { instrumentId: id, isCurrentlyTradable: true }, new Date(Date.parse(time) - 60_000).toISOString());
    return sessionState(store, market, id, time);
  };
  // 24 Dec: 08:00, 12:29:59, 12:30 and 16:29:59 in London, which is on GMT.
  assert.deepEqual(['2026-12-24T08:00:00.000Z', '2026-12-24T12:29:59.000Z', '2026-12-24T12:30:00.000Z', '2026-12-24T16:29:59.000Z'].map(time => at('UK', 7078, time)),
    ['open', 'open', 'closed', 'closed']);
  assert.equal(at('UK', 7078, '2026-12-25T10:00:00.000Z'), 'closed');
  assert.deepEqual(sessionEvidence(store, 'UK', 7078, '2026-12-25T10:00:00.000Z'), { state: 'closed', flag: null });
  // 28 Dec, 15:00 in London and 10:00 in New York.
  assert.deepEqual([at('UK', 7078, '2026-12-28T15:00:00.000Z'), at('US', 1001, '2026-12-28T15:00:00.000Z')], ['closed', 'open']);
}));

test('Spec trading hours: regular hours follow each exchange\'s own clock changes', () => {
  // Monday 15 Mar 2027: New York is on summer time and London is not yet, so New York opens 13:30 London.
  assert.deepEqual(['2027-03-15T13:29:59Z', '2027-03-15T13:30:00Z', '2027-03-15T19:59:59Z', '2027-03-15T20:00:00Z'].map(time => inRegularHours('US', time)),
    [false, true, true, false]);
  // Monday 14 Jun 2027: London summer time, 08:00-16:30 London is 07:00-15:30 UTC.
  assert.deepEqual(['2027-06-14T06:59:59Z', '2027-06-14T07:00:00Z', '2027-06-14T15:29:59Z', '2027-06-14T15:30:00Z'].map(time => inRegularHours('UK', time)),
    [false, true, true, false]);
});

test('Spec trading hours: status 11 keeps the exchange closed after the flags go stale, until a later tradable flag', () => withStore(store => {
  // Friday 4 Dec 2026, 10:00 to 11:01 in New York.
  noteSearchFlag(store, aapl(true), '2026-12-04T15:00:00.000Z');
  noteOrderState(store, 1001, { state: 'pending', waitingForMarket: true }, '2026-12-04T15:01:00.000Z');
  noteSearchFlag(store, aapl(null), '2026-12-04T15:05:00.000Z');
  noteSearchFlag(store, aapl(false), '2026-12-04T15:10:00.000Z');
  // 40 minutes on, every flag is stale, but the order still waits for the market: neither a missing
  // flag nor a closed one reopens it.
  assert.equal(sessionState(store, 'US', 1001, '2026-12-04T15:41:00.000Z'), 'closed');
  noteSearchFlag(store, aapl(true), '2026-12-04T15:45:00.000Z');
  assert.equal(sessionState(store, 'US', 1001, '2026-12-04T15:46:00.000Z'), 'open');
  assert.equal(sessionState(store, 'US', 1001, '2026-12-04T16:01:00.000Z'), 'unknown');
}));

test('Spec trading hours: flags an earlier build saved from isOpen and isExchangeOpen are not read', () => withStore(store => {
  // Monday 7 Dec 2026, 15:22 London, inside both markets' hours.
  store.putSessionFlag(7078, false, 'search', '2026-12-07T15:22:47.398Z');
  assert.equal(sessionState(store, 'UK', 7078, '2026-12-07T15:23:00.000Z'), 'unknown');
  noteSearchFlag(store, vod(true), '2026-12-07T15:24:00.000Z');
  store.putSessionFlag(7078, false, 'search', '2026-12-07T15:25:00.000Z');
  assert.equal(sessionState(store, 'UK', 7078, '2026-12-07T15:26:00.000Z'), 'open');
  // Nor does an old open flag end a wait for the market.
  noteOrderState(store, 7078, { state: 'pending', waitingForMarket: true }, '2026-12-07T15:27:00.000Z');
  store.putSessionFlag(7078, true, 'search', '2026-12-07T15:28:00.000Z');
  assert.equal(sessionState(store, 'UK', 7078, '2026-12-07T16:00:00.000Z'), 'closed');
}));
