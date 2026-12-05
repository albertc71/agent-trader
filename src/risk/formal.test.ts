// Intent: the approved risk engine spec names four rules that must hold in every case, checked by
// machine: a clamp never grows an order; the kill switch blocks every order; an order of unknown
// outcome is never resent; no order passes the size caps. Each runs against the real engine, its
// SQLite store and the real order journal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openJournal } from '../orders/journal.ts';
import type { Journal, Lookups } from '../orders/journal.ts';
import { BrokerStatusError, BrokerUnconfirmedError } from '../broker/transport.ts';
import { loadRiskConfig } from './config.ts';
import { openRiskStore } from './store.ts';
import type { RiskStore } from './store.ts';
import { createRiskEngine } from './engine.ts';
import type { CheckInputs, HeldPosition, Proposal } from './engine.ts';
import { AAPL_BUY, NOW, engineFor, inputs, random } from './test-inputs.ts';

const SEED = 20261204;
const DAY_MS = 86_400_000;

// Inputs for the case's own London day, so each case starts with no buys approved that day.
function dayInputs(day: number): { now: Date; input: CheckInputs } {
  const now = new Date(NOW.getTime() + day * DAY_MS);
  const input = inputs();
  input.plan!.date = now.toISOString().slice(0, 10);
  input.stock.quote!.at = new Date(now.getTime() - 5_000).toISOString();
  return { now, input };
}

const pick = <T>(next: () => number, items: readonly T[]) => items[Math.floor(next() * items.length)];
const between = (next: () => number, low: number, high: number) => low + Math.floor(next() * (high - low + 1));

// A price with 0 to 4 decimal places, as eToro quotes US and UK stocks.
function price(next: () => number) {
  const places = between(next, 0, 4);
  const whole = pick(next, [1, 5, 18, 95, 280, 410, 1200, 4500]);
  return Number((whole * (0.5 + next())).toFixed(places)) || 1;
}

// A random account, stock and proposal across the shapes real ones take and their edges: tiny and
// large accounts, no cash, many holdings, sizes from one cent to twice the equity, limits inside and
// outside the band, whole-unit stocks, low unit maximums, and drawdowns from none to past the halt.
function randomCase(next: () => number, day: number) {
  const { now, input } = dayInputs(day);
  const equity = pick(next, [1, 20, 1_000, 99_999, 10_000_000, 25_000_000, 500_000_000, between(next, 1, 50_000_000)]);
  input.account.equityCents = equity;
  input.account.cashCents = pick(next, [0, 1, Math.floor(equity * next()), equity, equity * 2]);
  const holdings = between(next, 0, 9);
  input.account.positions = Array.from({ length: holdings }, (_, i) => ({ positionId: 900 + i, instrumentId: 2000 + i, symbol: `H${i}`, valueCents: Math.floor(equity * next() * 0.2) }));
  input.pending = Array.from({ length: between(next, 0, 2) }, (_, i) => ({ instrumentId: 3000 + i, notionalCents: Math.floor(equity * next() * 0.1) }));
  // A third of cases are London stocks quoted in pence, at a pound worth US$1.05 to US$1.45.
  const uk = next() < 0.3;
  input.plan!.market = uk ? 'uk' : 'us';
  input.stock.usdPerQuoteUnit = uk ? Number((0.0105 + next() * 0.004).toFixed(6)) : 1;
  const limitRate = price(next);
  const spread = next() < 0.8 ? 0.94 + next() * 0.12 : 0.85 + next() * 0.3;
  input.stock.quote!.ask = Number((limitRate * spread).toFixed(between(next, 2, 4))) || limitRate;
  input.stock.eligibility = { minimumCents: pick(next, [0, 1000, 5000]), maxUnits: pick(next, [0.5, 1, 10, 10_000]), fractionalUnits: next() < 0.7 };
  const symbol = uk ? 'VOD.L' : 'AAPL';
  input.plan!.ratings[symbol] = 'Buy';
  const proposal: Proposal = { side: 'buy', symbol, instrumentId: next() < 0.1 ? 2000 : 1001, limitRate,
    notionalCents: pick(next, [1, 999, 1000, between(next, 1, equity * 2), Math.floor(equity / 20), Math.floor(equity / 20) + 1, equity]) || 1 };
  const peak = Math.floor(equity * (1 + next() * 0.12)) || 1;
  return { now, input, proposal, peak, uk };
}

// What an approved order costs in US cents, worked out from its own units, limit and the quote's
// dollar rate, apart from the engine: units have 6 decimal places, prices 4 and rates 10, so the
// product is cents x 10^18. Returned rounded down and up.
function independentCost(order: { units: number; limitRate: number }, usdPerQuoteUnit: number) {
  const product = BigInt(Math.round(order.units * 1e6)) * BigInt(Math.round(order.limitRate * 1e4)) * BigInt(Math.round(usdPerQuoteUnit * 1e10));
  const scale = 10n ** 18n;
  return { floor: product / scale, ceil: (product + scale - 1n) / scale };
}
const pendingSum = (input: CheckInputs) => input.pending.reduce((sum, item) => sum + item.notionalCents, 0);

test(`Formal verification (property, seed ${SEED}, 3000 cases): a clamp never grows an order`, t => {
  const next = random(SEED);
  const clock = { now: NOW };
  const { engine, store } = engineFor(t, clock);
  let approved = 0, clamped = 0, ukApproved = 0;
  for (let i = 0; i < 3000; i++) {
    const { now, input, proposal, peak, uk } = randomCase(next, i);
    clock.now = now;
    engine.restart(peak);
    const label = `case ${i}: ${JSON.stringify({ proposal, input })}`;
    const before = store.events(1)[0]?.seq ?? 0;
    const verdict = engine.check(proposal, input);
    const rows = store.events(20).filter(event => event.seq > before);
    // Every journaled clamp is a shrink, and the clamps chain from the proposed size downward.
    let size = proposal.notionalCents;
    for (const clamp of verdict.clamps) {
      assert.equal(clamp.beforeCents, size, label);
      assert.ok(clamp.afterCents < clamp.beforeCents && clamp.afterCents > 0, label);
      size = clamp.afterCents;
    }
    for (const row of rows.filter(event => event.kind === 'clamp')) assert.ok(row.afterCents < row.beforeCents, label);
    assert.equal(rows.filter(event => event.kind === 'clamp').length, verdict.clamps.length, label);
    if (verdict.approved) {
      approved++;
      if (verdict.clamps.length > 0) clamped++;
      if (uk) ukApproved++;
      // The order costs no more than the last clamp left, and so no more than proposed.
      const cost = independentCost(verdict.order, input.stock.usdPerQuoteUnit!);
      assert.equal(BigInt(verdict.costCents), cost.ceil, label);
      assert.ok(cost.ceil <= BigInt(size) && size <= proposal.notionalCents, label);
      // Removed size stays cash: the order and the unsettled ones fit in the cash.
      assert.ok(verdict.costCents + pendingSum(input) <= input.account.cashCents, label);
      assert.equal(verdict.order.instrumentId, proposal.instrumentId, label);
    }
  }
  // The rule is not met by blocking everything: many cases pass, and many pass shrunk.
  assert.ok(approved > 250 && clamped > 100 && ukApproved > 50, `approved ${approved}, clamped ${clamped}, London ${ukApproved}`);
});

test(`Formal verification (property, seed ${SEED + 1}, 500 cases of up to 12 buys): no order passes the size caps`, t => {
  const next = random(SEED + 1);
  const clock = { now: NOW };
  const { engine, config } = engineFor(t, clock);
  const perStockBps = BigInt(Math.round(config.perStockPct * 100));
  const grossBps = BigInt(Math.round(config.grossPct * 100));
  let approvals = 0, refusedAtCap = 0;
  for (let i = 0; i < 500; i++) {
    const { now, input, peak, uk } = randomCase(next, i);
    clock.now = now;
    engine.restart(next() < 0.7 ? input.account.equityCents : peak);
    const equity = BigInt(input.account.equityCents);
    for (let step = 0; step < 12; step++) {
      const instrumentId = pick(next, [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010, 2000]);
      const proposal: Proposal = { side: 'buy', symbol: `S${instrumentId}${uk ? '.L' : ''}`, instrumentId, limitRate: input.stock.quote!.ask,
        notionalCents: Math.max(1, pick(next, [Math.floor(input.account.equityCents / 10), between(next, 1, input.account.equityCents), 1000])) };
      input.plan!.ratings[proposal.symbol] = 'Buy';
      const held = new Set([...input.account.positions.map(item => item.instrumentId), ...input.pending.map(item => item.instrumentId)]);
      const gross = BigInt([...input.account.positions, ...input.pending].reduce((sum, item) => sum + ('valueCents' in item ? item.valueCents : item.notionalCents), 0));
      const verdict = engine.check(proposal, input);
      const label = `case ${i} step ${step}: ${JSON.stringify({ proposal, input })}`;
      if (!verdict.approved) { if (verdict.gate === 6) refusedAtCap++; continue; }
      approvals++;
      const cost = independentCost(verdict.order, input.stock.usdPerQuoteUnit!).ceil;
      assert.equal(BigInt(verdict.costCents), cost, `cost: ${label}`);
      assert.ok(cost * 10_000n <= equity * perStockBps, `per stock: ${label}`);
      assert.ok((gross + cost) * 10_000n <= equity * grossBps, `gross: ${label}`);
      assert.ok(input.account.positions.length + input.pending.length + 1 <= config.maxPositions, `positions: ${label}`);
      assert.ok(!held.has(instrumentId), `one per stock: ${label}`);
      assert.ok(cost + BigInt(pendingSum(input)) <= BigInt(input.account.cashCents), `leverage 1: ${label}`);
      input.account.positions.push({ positionId: 10_000 + step, instrumentId, symbol: proposal.symbol, valueCents: verdict.costCents });
      input.account.cashCents -= verdict.costCents;
    }
  }
  assert.ok(approvals > 300 && refusedAtCap > 500, `approved ${approvals}, refused at the caps ${refusedAtCap}`);
});

// The seven conditions gates 2 to 8 check, each either passing or failing in a case.
const CONDITIONS: [string, (input: CheckInputs, proposal: Proposal) => void][] = [
  ['exchange closed', input => { input.stock.exchangeOpen = false; }],
  ['quote 2 minutes old', input => { input.stock.quote!.at = new Date(NOW.getTime() - 120_000).toISOString(); }],
  ['rated Hold', input => { input.plan!.ratings.AAPL = 'Hold'; }],
  ['chart condition false', input => { input.stock.chartCondition = false; }],
  ['already holds the stock', input => { input.account.positions = [{ positionId: 3384520391, instrumentId: 1001, symbol: 'AAPL', valueCents: 70_000 }]; }],
  ['halted after a 10% drawdown', () => {}],
  ['limit outside the band', (_input, proposal) => { proposal.limitRate = 400; }],
];

type Source = 'halt file' | 'switch' | 'unreadable halt file' | 'unreadable switch';
const SOURCES: Source[] = ['halt file', 'switch', 'unreadable halt file', 'unreadable switch'];

test(`Formal verification (bounded, every one of the ${2 ** CONDITIONS.length} pass and fail patterns of gates 2 to 8, for each of ${SOURCES.length} ways the switch is on, for buys, sent buys and closes): the kill switch blocks every order`, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-switch-'));
  const open: { close(): void }[] = [];
  t.after(() => { for (const item of open) item.close(); rmSync(dir, { recursive: true, force: true }); });
  const config = loadRiskConfig();
  let sends = 0, cases = 0;
  const broker = { open: async () => { sends++; return { orderId: 13902598 }; }, close: async () => { sends++; return { orderId: 13904638 }; } };
  const position: HeldPosition = { positionId: 3384520391, instrumentId: 1004, symbol: 'MSFT', valueCents: 70_000 };
  for (const source of SOURCES) {
    const store = openRiskStore(join(dir, `${source}.sqlite`));
    const journal = openJournal(join(dir, `${source}-journal.sqlite`));
    open.push(store, journal);
    const haltFile = source === 'unreadable halt file' ? join(dir, 'HALT\0') : join(dir, `${source}-HALT`);
    const unreadable: RiskStore = { ...store, get: key => { if (key === 'killSwitch') throw new Error('database is locked'); return store.get(key); } };
    const engine = createRiskEngine({ config, store: source === 'unreadable switch' ? unreadable : store, haltFile, now: () => NOW });
    // With the switch off and every condition passing, the same buy is approved: the check below
    // is not met by an engine that refuses everything.
    const offStore = openRiskStore(join(dir, `${source}-off.sqlite`));
    open.push(offStore);
    assert.equal(createRiskEngine({ config, store: offStore, haltFile: join(dir, 'none'), now: () => NOW }).check(AAPL_BUY, inputs()).approved, true);
    if (source === 'halt file') writeFileSync(haltFile, '');
    if (source === 'switch') engine.setKillSwitch(true, 'the dashboard');
    for (let pattern = 0; pattern < 2 ** CONDITIONS.length; pattern++) {
      const input = inputs();
      const proposal = { ...AAPL_BUY };
      const failing = CONDITIONS.filter((_, bit) => pattern & (1 << bit));
      for (const [, apply] of failing) apply(input, proposal);
      engine.restart(input.account.equityCents);
      if (failing.some(([name]) => name.startsWith('halted'))) engine.markEquity({ ...input.account, equityCents: Math.floor(input.account.equityCents * 0.9) });
      const label = `${source}, failing: ${failing.map(([name]) => name).join(', ') || 'none'}`;
      const verdict = engine.check(proposal, input);
      assert.equal(verdict.approved, false, label);
      assert.equal(verdict.approved ? 0 : verdict.gate, 1, label);
      const placed = await engine.placeBuy(journal, broker, proposal, input);
      assert.equal(placed.intent, null, label);
      const closed = await engine.placeClose(journal, broker, position, { exchangeOpen: !failing.some(([name]) => name === 'exchange closed'), currentlyTradable: true });
      assert.equal(closed.approved ? 0 : closed.gate, 1, label);
      assert.equal(sends, 0, label);
      cases++;
    }
  }
  assert.equal(cases, SOURCES.length * 2 ** CONDITIONS.length);
  assert.equal(journalRows(dir, SOURCES), 0);
});

function journalRows(dir: string, sources: Source[]) {
  let rows = 0;
  for (const source of sources) {
    const journal = openJournal(join(dir, `${source}-journal.sqlite`));
    rows += journal.unresolved().length;
    journal.close();
  }
  return rows;
}

type Step = 'place:accepted' | 'place:refused' | 'place:5xx' | 'place:lost' | 'place:crash' | 'place:held' | 'answer:accepted' | 'answer:lost'
  | 'restart' | 'lookup:cancelled' | 'lookup:pending';
const STEPS: Step[] = ['place:accepted', 'place:refused', 'place:5xx', 'place:lost', 'place:crash', 'place:held', 'answer:accepted', 'answer:lost',
  'restart', 'lookup:cancelled', 'lookup:pending'];
const DEPTH = 3;

// Places AAPL buys through the risk engine and the journal over one sequence of answers, restarts
// and lookups, and checks each send against a model of the rule kept apart from both: a buy whose
// outcome is unknown keeps its stock busy until a lookup by its order number settles it. A held
// send is still waiting for eToro while later steps run, and its answer arrives late, after any
// buys, restarts or lookups in between.
async function runSequence(dir: string, run: number, sequence: Step[]) {
  const config = loadRiskConfig();
  const store = openRiskStore(join(dir, `risk-${run}.sqlite`));
  const engine = createRiskEngine({ config, store, haltFile: join(dir, 'HALT'), now: () => NOW });
  const path = join(dir, `journal-${run}.sqlite`);
  const label = sequence.join(' > ');
  const sentIds: string[] = [];
  let nextOrder = 13902598;
  let lookupAnswer: Step = 'lookup:pending';
  const lookups: Lookups = {
    lookupOpen: async () => lookupAnswer === 'lookup:cancelled' ? { state: 'cancelled', executed: false } : { state: 'pending' },
    lookupClose: async () => ({ state: 'pending' }),
    portfolio: async () => ({ cashCents: 0, positions: [] }),
  };
  const model: { settleable: boolean; open: boolean }[] = [];
  let journal: Journal = openJournal(path);
  const journals = [journal];
  const held: { answer: (accepted: boolean) => void; done: Promise<unknown>; intent: { settleable: boolean } }[] = [];
  for (const step of sequence) {
    if (step.startsWith('answer:')) {
      for (const item of held.splice(0)) {
        item.answer(step === 'answer:accepted');
        await item.done;
        if (step === 'answer:accepted') item.intent.settleable = true;
      }
    } else if (step.startsWith('place:')) {
      const allowed = !model.some(intent => intent.open);
      const before = sentIds.length;
      const outcome = step.slice('place:'.length);
      let answer: (accepted: boolean) => void = () => {};
      const broker = { open: async (_order: unknown, requestId: string) => {
        sentIds.push(requestId);
        if (outcome === 'held') {
          return new Promise<{ orderId: number }>((resolve, reject) => {
            answer = accepted => accepted ? resolve({ orderId: nextOrder++ }) : reject(new BrokerUnconfirmedError('connection failed'));
          });
        }
        if (outcome === 'accepted') return { orderId: nextOrder++ };
        if (outcome === 'refused') throw new BrokerStatusError(400, null, 'rejected');
        if (outcome === '5xx') throw new BrokerStatusError(503, null, 'unavailable');
        if (outcome === 'lost') throw new BrokerUnconfirmedError('connection failed');
        return new Promise<never>(() => {});
      } };
      if (outcome === 'crash') {
        void engine.placeBuy(journal, broker, AAPL_BUY, inputs()).catch(() => undefined);
        await new Promise(resolve => setImmediate(resolve));
        journal = openJournal(path);
        journals.push(journal);
      } else if (outcome === 'held') {
        const done = engine.placeBuy(journal, broker, AAPL_BUY, inputs());
        await new Promise(resolve => setImmediate(resolve));
        if (sentIds.length > before) {
          const intent = { settleable: false, open: true };
          model.push(intent);
          held.push({ answer: accepted => answer(accepted), done, intent });
        } else await done;
      } else await engine.placeBuy(journal, broker, AAPL_BUY, inputs());
      const [last] = store.events(1);
      assert.equal(last.kind, allowed ? 'approve' : 'block', `engine verdict, allowed=${allowed} in ${label}`);
      assert.equal(sentIds.length - before, allowed ? 1 : 0, `send allowed=${allowed} in ${label}`);
      if (allowed && outcome !== 'refused' && outcome !== 'held') model.push({ settleable: outcome === 'accepted', open: true });
    } else if (step === 'restart') {
      journal = openJournal(path);
      journals.push(journal);
    } else {
      lookupAnswer = step;
      await journal.reconcile(lookups);
      if (step === 'lookup:cancelled') for (const intent of model) if (intent.settleable) intent.open = false;
    }
    assert.equal(new Set(sentIds).size, sentIds.length, `an intent was sent twice in ${label}`);
  }
  // Answer any send still held, so its journal write lands before the journal closes.
  for (const item of held.splice(0)) { item.answer(false); await item.done; }
  for (const item of journals) item.close();
  store.close();
}

test(`Formal verification (bounded, every sequence of ${DEPTH} steps over ${STEPS.length} events, through the risk engine and the journal): an order of unknown outcome is never resent`, { timeout: 600_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-resend-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let run = 0;
  const walk = async (prefix: Step[]): Promise<void> => {
    if (prefix.length === DEPTH) { await runSequence(dir, run++, prefix); return; }
    for (const step of STEPS) await walk([...prefix, step]);
  };
  await walk([]);
  assert.equal(run, STEPS.length ** DEPTH);
});
