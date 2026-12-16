// Fixture rationale: the operator keys are scratch Ed25519 pairs standing in for the key store; registries
// and ladders are written by the lab's own signing and promotion code, and the daily bars are weekday
// sessions from 2 November to 11 December 2026 on the NYSE calendar, with Thanksgiving closed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, sign } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { entryHold, entrySignalNow, readLiveStrategies, signedEntryText, strategiesFor, strategyExitDue, TRADES_FROM } from './live.ts';
import type { FinishedBar, StrategyBuy } from './live.ts';
import { simulate } from './backtest.ts';
import type { ApprovedEntry } from './registry.ts';
import { createJevScreener } from '../jev/client.ts';
import type { Buckets } from '../market/buckets.ts';
import { tradingHours } from '../market/calendar.ts';
import type { LadderEvent, Stage } from './ladder.ts';
import { canonical } from './registry.ts';
import { promote } from './ladder.ts';
import { A, B, climb, drop, entryOf, goodDaysBefore, KEYS, OPERATOR, pair, scratch, writeRegistry } from './test-registry.ts';

test('Live strategies: Demo trades from paper and Real from pilot, and a strategy off the ladder trades neither', () => {
  const stages = new Map([['breakout-20@1', { stage: 'paper' as const, trial: A.journal.sha256 }], ['breakout-20@2', { stage: 'pilot' as const, trial: B.journal.sha256 }]]);
  assert.deepEqual(strategiesFor('demo', [A, B, entryOf('x@3', 'd')], stages).map(s => [s.entry.strategyId, s.stage]), [['breakout-20@1', 'paper'], ['breakout-20@2', 'pilot']]);
  assert.deepEqual(strategiesFor('real', [A, B], stages).map(s => s.entry.strategyId), ['breakout-20@2']);
  assert.deepEqual(strategiesFor('real', [A], new Map()), []);
});

test('Live strategies: a promotion names the approved trial it was signed for, and another trial under the same id gets nothing', t => {
  const paths = scratch(t);
  writeRegistry(paths.registry, [A]);
  climb(paths, [A], 'breakout-20@1', 'paper');
  assert.deepEqual(readLiveStrategies(paths, () => KEYS.pub, 'demo').strategies.map(s => s.entry.strategyId), ['breakout-20@1']);
  // Another signed registry reusing the id for different settings and a different trial.
  const reused = { ...A, journal: { seq: 1, sha256: 'e'.repeat(64) }, chosen: { atrPeriod: 3, lookback: 2, trendPeriod: 0 } };
  writeRegistry(paths.registry, [reused]);
  assert.deepEqual(readLiveStrategies(paths, () => KEYS.pub, 'demo'), { strategies: [], problem: null });
});

test('Live strategies: a promotion written without a trial digest, signed correctly, gives no permission', t => {
  const paths = scratch(t);
  writeRegistry(paths.registry, [A]);
  const event: LadderEvent = { seq: 1, at: '2026-08-01T15:00:00.000Z', strategyId: 'breakout-20@1', kind: 'promote', from: 'none', to: 'paper', reason: 'approved in the signed registry',
    evidence: null, operator: 'operator', prev: '', signature: null };
  event.signature = sign(null, Buffer.from(canonical({ ...event, signature: null }), 'utf8'), createPrivateKey(KEYS.priv)).toString('base64');
  mkdirSync(join(paths.ladder, '..'), { recursive: true });
  writeFileSync(paths.ladder, JSON.stringify({ format: 1, events: [event] }));
  assert.deepEqual(readLiveStrategies(paths, () => KEYS.pub, 'demo'), { strategies: [], problem: null });
});

test('Live strategies: a promotion for another trial under the same id is refused before it is signed, and the ladder file is untouched', t => {
  const paths = scratch(t);
  writeRegistry(paths.registry, [A]);
  climb(paths, [A], 'breakout-20@1', 'paper');
  const before = readFileSync(paths.ladder, 'utf8');
  const reused = { ...A, journal: { seq: 1, sha256: 'e'.repeat(64) } };
  const now = new Date('2026-10-10T15:00:00.000Z');
  assert.throws(() => promote({ path: paths.ladder, strategyId: 'breakout-20@1', operator: 'operator', now, registry: [reused], days: goodDaysBefore(now) }, OPERATOR), /not all signed for this approved trial/);
  assert.equal(readFileSync(paths.ladder, 'utf8'), before);
  assert.deepEqual(readLiveStrategies(paths, () => KEYS.pub, 'demo').strategies.map(s => s.stage), ['paper']);
});

test('Live strategies: no registry or ladder file approves nothing, reports nothing and never reads the key store', t => {
  const read = readLiveStrategies(scratch(t), () => { throw new Error('the key store was read'); }, 'demo');
  assert.deepEqual(read, { strategies: [], problem: null });
});

test('Live strategies: a registry edited after signing, signed by another key, or a ladder naming an unapproved strategy lets nothing trade', t => {
  const paths = scratch(t);
  writeRegistry(paths.registry, [A, B]);
  climb(paths, [A, B], 'breakout-20@1', 'paper');
  const good = readFileSync(paths.registry, 'utf8');

  writeFileSync(paths.registry, good.replace('"operator":"operator"', '"operator":"mallory"'));
  const edited = readLiveStrategies(paths, () => KEYS.pub, 'demo');
  assert.deepEqual(edited.strategies, []);
  assert.match(edited.problem!, /changed after signing/);

  writeRegistry(paths.registry, [A, B], pair().priv);
  assert.match(readLiveStrategies(paths, () => KEYS.pub, 'demo').problem!, /changed after signing/);

  writeRegistry(paths.registry, [B]);
  const orphan = readLiveStrategies(paths, () => KEYS.pub, 'demo');
  assert.deepEqual(orphan.strategies, []);
  assert.match(orphan.problem!, /breakout-20@1 is on the ladder but not in the signed registry/);

  writeRegistry(paths.registry, [A, B]);
  const ladder = JSON.parse(readFileSync(paths.ladder, 'utf8'));
  ladder.events[0].to = 'pilot';
  writeFileSync(paths.ladder, JSON.stringify(ladder));
  const tampered = readLiveStrategies(paths, () => KEYS.pub, 'demo');
  assert.deepEqual(tampered.strategies, []);
  assert.ok(tampered.problem);

  assert.match(readLiveStrategies(paths, () => { throw new Error('keyring entry lab-operator-public-key is missing'); }, 'demo').problem!, /public-key is missing/);
});

// Rule: a strategy whose every promotion was signed for its own approved trial is read as eligible for an
// account exactly when its stage on the signed ladder is at or above that account's lowest trading stage
// (paper for Demo, pilot for Real). This is the reader's eligibility, not an order sent. Checked over every
// history the ladder allows up to scale and one drift demotion after it - none, paper, pilot, scale, and each
// of those lowered one stage by drift - on both accounts, through the real reader. The expected answer is
// typed from the rule, not from TRADES_FROM. Limits: one strategy per ladder file, a trial that always
// matches, and parity evidence that is the lab's synthetic days, not a replay.
test('Formal live strategies (bounded, 2 accounts x 7 ladder histories = 14 cases): a correctly bound strategy is eligible for an account exactly when its stage reaches that account\'s trading stage', t => {
  const histories: { name: string; stage: Stage; build: (paths: { ladder: string }) => void }[] = [
    { name: 'off the ladder', stage: 'none', build: () => {} },
    { name: 'paper', stage: 'paper', build: p => climb(p, [A], 'breakout-20@1', 'paper') },
    { name: 'pilot', stage: 'pilot', build: p => climb(p, [A], 'breakout-20@1', 'pilot') },
    { name: 'scale', stage: 'scale', build: p => climb(p, [A], 'breakout-20@1', 'scale') },
    { name: 'scale lowered to pilot', stage: 'pilot', build: p => { climb(p, [A], 'breakout-20@1', 'scale'); drop(p, A); } },
    { name: 'pilot lowered to paper', stage: 'paper', build: p => { climb(p, [A], 'breakout-20@1', 'pilot'); drop(p, A); } },
    { name: 'paper lowered to none', stage: 'none', build: p => { climb(p, [A], 'breakout-20@1', 'paper'); drop(p, A); } },
  ];
  assert.deepEqual(TRADES_FROM, { demo: 'paper', real: 'pilot' });
  const reach = { demo: ['paper', 'pilot', 'scale'], real: ['pilot', 'scale'] };
  let cases = 0;
  for (const history of histories) {
    const paths = scratch(t);
    writeRegistry(paths.registry, [A]);
    history.build(paths);
    for (const account of ['demo', 'real'] as const) {
      const read = readLiveStrategies(paths, () => KEYS.pub, account);
      assert.equal(read.problem, null, history.name);
      assert.deepEqual(read.strategies.map(s => s.stage), reach[account].includes(history.stage) ? [history.stage] : [], `${account} with ${history.name}`);
      cases += 1;
    }
  }
  assert.equal(cases, 14);
});

const BUCKETS: Buckets = { session: 'open', quote: 'fresh', priorHigh: 'above', priorLow: 'above', average20: 'above', average50: 'above', trend: 'up', dayMove: 'up', gap: 'none', volume: 'normal', volatility: 'normal' };

function sessions(lastClose: number, from = '2026-11-02', askedAfter = 1): FinishedBar[] {
  const bars: FinishedBar[] = [];
  const day = new Date(`${from}T00:00:00Z`);
  while (day.toISOString().slice(0, 10) <= '2026-12-11') {
    const date = day.toISOString().slice(0, 10);
    if (day.getUTCDay() !== 0 && day.getUTCDay() !== 6 && date !== '2026-11-26') {
      bars.push({ date, fromDate: `${date}T00:00:00.000Z`, open: 100, high: 101, low: 99, close: 100, askedAt: new Date(Date.parse(`${date}T00:00:00Z`) + (24 + askedAfter) * 3_600_000).toISOString() });
    }
    day.setUTCDate(day.getUTCDate() + 1);
  }
  const last = bars[bars.length - 1];
  bars[bars.length - 1] = { ...last, high: lastClose + 1, close: lastClose };
  return bars;
}

test('Entry signal: a close over the lookback high at the last finished session signals, and the session in progress is ignored', () => {
  assert.notEqual(entrySignalNow(A, 'US', sessions(105), '2026-12-14'), null);
  assert.equal(entrySignalNow(A, 'US', sessions(100), '2026-12-14'), null);
  const forming: FinishedBar = { date: '2026-12-14', fromDate: '2026-12-14T00:00:00.000Z', open: 100, high: 130, low: 99, close: 129, askedAt: '2026-12-14T15:00:00.000Z' };
  assert.equal(entrySignalNow(A, 'US', [...sessions(100), forming], '2026-12-14'), null);
  assert.notEqual(entrySignalNow(A, 'US', [...sessions(105), forming], '2026-12-14'), null);
});

test('Entry signal: a version of a past day requested before it ended is not a close', () => {
  const bars = sessions(105);
  bars[bars.length - 1] = { ...bars[bars.length - 1], askedAt: '2026-12-11T15:30:00.000Z' };
  assert.equal(entrySignalNow(A, 'US', bars, '2026-12-14'), null);
});

test('Entry signal: a bar that starts in the afternoon ends a day later, so a request early the next day read it forming', () => {
  const bars = sessions(105);
  bars[bars.length - 1] = { ...bars[bars.length - 1], fromDate: '2026-12-11T14:30:00.000Z', askedAt: '2026-12-12T01:00:00.000Z' };
  assert.equal(entrySignalNow(A, 'US', bars, '2026-12-14'), null);
  bars[bars.length - 1] = { ...bars[bars.length - 1], askedAt: '2026-12-12T14:30:00.000Z' };
  assert.notEqual(entrySignalNow(A, 'US', bars, '2026-12-14'), null);
});

test('Entry signal: a missing session gives no signal at the end, is not bridged inside the run, and a short unbroken run is not enough', () => {
  assert.equal(entrySignalNow(A, 'US', sessions(105).slice(0, -1), '2026-12-14'), null);
  assert.equal(entrySignalNow(A, 'US', sessions(105), '2026-12-15'), null);
  // Thanksgiving is closed, so its absence is no gap; a missing Wednesday 2 December is.
  const holed = sessions(105).filter(bar => bar.date !== '2026-12-02');
  assert.equal(entrySignalNow(A, 'US', holed, '2026-12-14'), null);
  // Seven unbroken sessions after the hole are under twice the longest period (5).
  assert.equal(entrySignalNow(A, 'US', sessions(105).filter(bar => bar.date >= '2026-12-02'), '2026-12-14'), null);
  assert.notEqual(entrySignalNow(A, 'US', sessions(105).filter(bar => bar.date >= '2026-11-27'), '2026-12-14'), null);
});

// Intent: a signed strategy takes one buy per daily signal and honours its loss cooldown as the
// backtest that approved it does. The expected entries are the backtester's own.
test('Live strategies: a buy is held by the loss cooldown exactly when the backtest takes no entry, over every short run of wins, losses and open days', () => {
  // NYSE sessions around Thanksgiving, so a closed day and a weekend fall inside a cooldown.
  const dates: string[] = [];
  for (let time = Date.parse('2026-11-18T00:00:00Z'); dates.length < 10; time += 86_400_000) {
    const date = new Date(time).toISOString().slice(0, 10);
    if (tradingHours('US', date) !== null) dates.push(date);
  }
  assert.ok(!dates.includes('2026-11-26'));
  const days = [{ high: 100.5, low: 99.5 }, { high: 101.5, low: 99.5 }, { high: 100.5, low: 98.5 }];
  const signals = { entry: dates.map(() => true), exit: dates.map(() => false), atr: dates.map(() => 1) };
  let compared = 0;
  let held = 0;
  for (let run = 0; run < days.length ** 8; run++) {
    // The first bar only signals and the last only ends the range.
    const bars = dates.map((date, i) => ({ date, open: 100, close: 100, volume: 1, ...days[i === 0 || i === 9 ? 0 : Math.floor(run / days.length ** (i - 1)) % days.length] }));
    for (const cooldownLosses of [0, 1, 2, 3]) {
      for (const cooldownBars of [0, 1, 3]) {
        const { trades } = simulate('AAPL', bars, signals, { from: dates[0], to: dates[9], legs: { buyBps: 0, sellBps: 0, financingBpsPerDay: 0, weekendMultiplier: 1 },
          delisted: false, cooldownLosses, cooldownBars, stopAtr: 1, targetAtr: 1, maxHoldBars: 50 });
        const entry = entryOf('x@1', 'd', { cooldownLosses, cooldownBars });
        for (let k = 1; k < 9; k++) {
          // The loop proposes no buy of a stock it holds, whatever the hold says, so those days are not compared.
          if (trades.some(trade => trade.entryDate < dates[k] && trade.exitDate >= dates[k])) continue;
          const buys: StrategyBuy[] = trades.filter(trade => trade.exitDate < dates[k]).map((trade, i) => ({
            orderedAt: `${trade.entryDate}T14:45:00.000Z`, mayHaveFilled: true, positionId: i + 1, closedAt: `${trade.exitDate}T20:00:00.000Z`,
            pnlCents: trade.netReturn < 0 ? -100 : 100, updatedAt: `${trade.exitDate}T20:00:00.000Z` }));
          const backtestEnters = trades.some(trade => trade.entryDate === dates[k]);
          assert.equal(entryHold(entry, 'US', buys, dates[k]), backtestEnters ? null : 'cooldown',
            `run ${run} losses ${cooldownLosses} bars ${cooldownBars} day ${k}`);
          compared++;
          if (!backtestEnters) held++;
        }
      }
    }
  }
  assert.ok(compared > 100_000 && held > 1_000, `${compared} compared, ${held} held`);
});

test('Live strategies: an order that may have filled today uses up the signal; one that never filled does not', () => {
  const entry = entryOf('x@1', 'd', { cooldownLosses: 0, cooldownBars: 0 });
  const buy = (orderedAt: string, mayHaveFilled: boolean): StrategyBuy => ({ orderedAt, mayHaveFilled, positionId: null, closedAt: null, pnlCents: null, updatedAt: orderedAt });
  assert.equal(entryHold(entry, 'US', [buy('2026-12-07T14:45:00.000Z', true)], '2026-12-07'), 'bought');
  assert.equal(entryHold(entry, 'US', [buy('2026-12-07T14:45:00.000Z', false)], '2026-12-07'), null);
  assert.equal(entryHold(entry, 'US', [buy('2026-12-04T14:45:00.000Z', true)], '2026-12-07'), null);
});

test('Live strategies: a closed buy whose result is not recorded counts as a loss for the cooldown', () => {
  const entry = entryOf('x@1', 'd', { cooldownLosses: 1, cooldownBars: 2 });
  const unrecorded: StrategyBuy = { orderedAt: '2026-12-04T14:45:00.000Z', mayHaveFilled: true, positionId: 88001, closedAt: null, pnlCents: null, updatedAt: '2026-12-04T18:00:00.000Z' };
  assert.equal(entryHold(entry, 'US', [unrecorded], '2026-12-07'), 'cooldown');
  assert.equal(entryHold(entry, 'US', [unrecorded], '2026-12-09'), null);
});


// Daily bars for the last \`count\` sessions of the calendar above, shaped by position from the oldest.
function shaped(count: number, price: (i: number) => { open: number; high: number; low: number; close: number }): FinishedBar[] {
  return sessions(100, '2026-09-01').slice(-count).map((bar, i) => ({ ...bar, ...price(i) }));
}
const flat = { open: 200, high: 201, low: 199, close: 200 };
const rising = (i: number) => ({ open: 100 + i, high: 101 + i, low: 99 + i, close: 100 + i });

// Intent: Jev and code both check the signed rule - Jev is asked whether it holds and given the
// comparisons it makes, worked out here from the bars, each on the same side of its threshold.
test('Signed rule request: each template sends its rule and the finished session comparisons it rests on, and asks Jev whether it holds', async () => {
  const cases: { kind: string; chosen: Record<string, number>; bars: FinishedBar[]; entry: string; session: string[] }[] = [
    { kind: 'breakout', chosen: { atrPeriod: 3, lookback: 5, trendPeriod: 0 },
      bars: shaped(40, i => (i === 39 ? { open: 200, high: 206, low: 199, close: 205 } : flat)),
      entry: 'Breakout: the daily close is above the highest high of the 5 sessions before it',
      // 205 over 201.
      session: ['the close is 1.99% above the highest high of the 5 sessions before it'] },
    { kind: 'pullback', chosen: { atrPeriod: 3, trendPeriod: 21, rsiPeriod: 2, rsiBelow: 30, exitRsiAbove: 70 },
      // Up 1 a day to 148, then 145: the average ends at 138 + 2/22 x 7, and the 2-day RSI at 0.5 / (0.5 + 1.5).
      bars: shaped(50, i => (i === 49 ? { open: 148, high: 149, low: 144, close: 145 } : rising(i))),
      entry: 'Pullback: the daily close is above its 21-day exponential average, and the 2-day RSI is under 30',
      session: ['the close is 4.59% above its 21-day exponential average', 'the 2-day RSI is 25; the rule needs under 30'] },
    { kind: 'gap-hold', chosen: { atrPeriod: 3, gapAtr: 1 },
      // The flat bars' true range is 2, and the last opens 3 above the prior close.
      bars: shaped(10, i => (i === 9 ? { open: 203, high: 206, low: 202, close: 205 } : flat)),
      entry: 'Gap that held: the session opened at least 1 times the prior session\'s 3-day average true range above the prior close, closed at or above its open, and never traded back to the prior close',
      session: ['the open less the prior close is 1.5 times the prior session\'s 3-day average true range; the rule needs at least 1', 'the close is 0.985% above the open', 'the low is 1% above the prior close'] },
    { kind: 'regime', chosen: { atrPeriod: 3, trendPeriod: 3, adxPeriod: 3, adxEnter: 25, adxExit: 20, lookback: 5, rsiPeriod: 2, rsiBelow: 30 },
      // Only upward movement, so ADX is 100; up 3 a day to 217, over the prior high of 215 and the average of 214.
      bars: shaped(40, i => ({ open: 100 + 3 * i, high: 101 + 3 * i, low: 99 + 3 * i, close: 100 + 3 * i })),
      entry: 'Regime: the daily close is above its 3-day exponential average; while the stock is trending (3-day ADX from 25, until under 20) the daily close is above the highest high of the 5 sessions before it, and otherwise the 2-day RSI is under 30',
      session: ['the close is 1.4% above its 3-day exponential average', 'the 3-day ADX is 100, so the trending branch applies', 'the close is 0.93% above the highest high of the 5 sessions before it'] },
    // RSI is 100 / (1 + 5.672) = 14.988, under 15 where three figures would read 15.
    { kind: 'pullback', chosen: { atrPeriod: 3, trendPeriod: 21, rsiPeriod: 2, rsiBelow: 15, exitRsiAbove: 70 },
      bars: shaped(50, i => (i === 49 ? { open: 148, high: 149, low: 142, close: 142.328 } : rising(i))),
      entry: 'Pullback: the daily close is above its 21-day exponential average, and the 2-day RSI is under 15',
      session: ['the close is 2.84% above its 21-day exponential average', 'the 2-day RSI is 14.99; the rule needs under 15'] },
    // A rise of 3.001 over a true range of 2 is 1.5005 ranges, where three figures would read the 1.5 needed.
    { kind: 'gap-hold', chosen: { atrPeriod: 3, gapAtr: 1.5 },
      bars: shaped(10, i => (i === 9 ? { open: 203.001, high: 206, low: 202, close: 205 } : flat)),
      entry: 'Gap that held: the session opened at least 1.5 times the prior session\'s 3-day average true range above the prior close, closed at or above its open, and never traded back to the prior close',
      session: ['the open less the prior close is 1.501 times the prior session\'s 3-day average true range; the rule needs at least 1.5', 'the close is 0.985% above the open', 'the low is 1% above the prior close'] },
    { kind: 'gap-hold', chosen: { atrPeriod: 3, gapAtr: 1 },
      bars: shaped(10, i => (i === 9 ? { open: 203, high: 206, low: 202, close: 205 } : { open: 200, high: 200, low: 200, close: 200 })),
      entry: 'Gap that held: the session opened at least 1 times the prior session\'s 3-day average true range above the prior close, closed at or above its open, and never traded back to the prior close',
      session: ['the prior session\'s 3-day average true range is zero, so 1 times it is zero; the open is 1.5% above the prior close', 'the close is 0.985% above the open', 'the low is 1% above the prior close'] },
  ];
  for (const expected of cases) {
    const signed: ApprovedEntry = { ...entryOf('x@1', 'd', expected.chosen), template: { id: 'x', kind: expected.kind } };
    const observations = entrySignalNow(signed, 'US', expected.bars, '2026-12-14');
    assert.notEqual(observations, null, expected.kind);
    let sent: any;
    const jev = createJevScreener({ client: { async systemOne(request) {
      sent = request;
      return { model: 'jev-latest', answers: { entry_match: { type: 'noul', noul: 0.9 }, invalidated: { type: 'noul', noul: 0.05 } } as any, usage: { input_tokens: 80, output_tokens: 5 } };
    } } });
    await jev.screenChart({ symbol: 'AAPL', buckets: BUCKETS, entry: signedEntryText(signed), invalidation: 'Break below prior-day low', signalSession: observations! });
    assert.equal(sent.state.plan.entry, expected.entry);
    assert.deepEqual(sent.state.last_finished_session, expected.session);
    assert.match(JSON.stringify(sent.questions.entry_match), /Do the comparisons from the last finished session show that this rule holds\?/);
  }
});

// AGT-257 part 5: signed decisions cannot take effect before the operator signs them.
test('a future-dated registry approval cannot authorize a pilot buy', t => {
  const paths = scratch(t);
  const entry = { ...A, approvedAt: '2026-12-15T16:00:00Z' };
  writeRegistry(paths.registry, [entry]);
  climb(paths, [entry], entry.strategyId, 'pilot');
  const read = (at: string) => readLiveStrategies(paths, () => KEYS.pub, 'real', new Date(at));
  assert.deepEqual(read('2026-12-15T15:00:00Z').strategies, []);
  assert.match(read('2026-12-15T15:00:00Z').problem ?? '', /future/);
  assert.deepEqual(read('2026-12-15T16:00:00Z').strategies.map(item => item.stage), ['pilot']);
});

test('a signed pullback closes on the finished session’s exit signal, not a forming bar', () => {
  const entry = { ...A, template: { id: 'pullback', kind: 'pullback' }, chosen: { atrPeriod: 3, trendPeriod: 3, rsiPeriod: 3, rsiBelow: 30, exitRsiAbove: 70, maxHoldBars: 20 } };
  const bars = sessions(105);
  assert.equal(strategyExitDue(entry, 'US', bars, '2026-12-10', '2026-12-14'), 'signal');
  assert.equal(strategyExitDue(entry, 'US', bars.slice(0, -1), '2026-12-10', '2026-12-14'), null);
});
