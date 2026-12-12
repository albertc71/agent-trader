// Intent: the approved risk engine spec names four rules that must hold in every case, checked by
// machine: a clamp never grows an order; the kill switch blocks every order; an order of unknown
// outcome is never resent; no order passes the size caps. Each runs against the real engine, its
// SQLite store and the real order journal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openJournal } from '../orders/journal.ts';
import type { Journal, Lookups } from '../orders/journal.ts';
import { BrokerStatusError, BrokerUnconfirmedError } from '../broker/errors.ts';
import { createTransport } from '../broker/adapters/etoro/transport.ts';
import { createEtoroBroker } from '../broker/adapters/etoro/broker.ts';
import { routes } from '../broker/adapters/etoro/routes.ts';
import { manualClock, scriptedRequest } from '../broker/test-request.ts';
import { loadRiskConfig } from './config.ts';
import { openRiskStore } from './store.ts';
import type { RiskStore } from './store.ts';
import { createRiskEngine } from './engine.ts';
import type { CheckInputs, HeldPosition, Proposal } from './engine.ts';
import { AAPL_BUY, NOW, engineFor, inputs, random, etoro } from './test-inputs.ts';
import { SEED, randomCase, forStock, independentCost, pendingSum } from './test-formal.ts';

test(`Formal verification (property, seed ${SEED}, 3000 cases): a clamp never grows an order`, t => {
  const next = random(SEED);
  const clock = { now: NOW };
  const { engine, store } = engineFor(t, clock);
  let approved = 0, clamped = 0, ukApproved = 0, halved = 0, halted = 0;
  for (let i = 0; i < 3000; i++) {
    const { now, input, proposal, peak, uk } = randomCase(next, i);
    clock.now = new Date(now.getTime() - 30_000);
    engine.restart(peak);
    clock.now = now;
    const label = `case ${i}: ${JSON.stringify({ proposal, input })}`;
    const before = store.events(1)[0]?.seq ?? 0;
    const verdict = engine.check(proposal, input);
    if (verdict.clamps.some(clamp => clamp.gate === 7)) halved++;
    if (!verdict.approved && verdict.gate === 7 && /^Halted/.test(verdict.reason)) halted++;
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
      assert.equal(verdict.order.instrument, proposal.instrument, label);
    }
  }
  // The rule is not met by blocking everything: many cases pass, and many pass shrunk.
  assert.ok(approved > 250 && clamped > 100 && ukApproved > 50, `approved ${approved}, clamped ${clamped}, London ${ukApproved}`);
  // Each case's reading is taken after its restart, so the drawdowns it draws are reached.
  assert.ok(halved > 200 && halted > 40, `halved ${halved}, halted ${halted}`);
});

// The seven conditions gates 2 to 8 check, each either passing or failing in a case.
const CONDITIONS: [string, (input: CheckInputs, proposal: Proposal) => void][] = [
  ['exchange closed', input => { input.stock.exchangeOpen = false; }],
  ['quote 2 minutes old', input => { input.stock.quote!.at = new Date(NOW.getTime() - 120_000).toISOString(); }],
  ['rated Hold', input => { input.plan!.ratings.AAPL = 'Hold'; }],
  ['chart condition false', input => { input.stock.chartCondition = false; }],
  ['already holds the stock', input => { input.account.positions = [{ positionId: 3384520391, instrument: etoro(1001), symbol: 'AAPL', valueCents: 70_000 }]; }],
  ['halted after a 10% drawdown', () => {}],
  ['limit outside the band', (_input, proposal) => { proposal.limitRate = 400; }],
];

type Source = 'halt file' | 'switch' | 'unreadable halt file' | 'unreadable switch';
const SOURCES: Source[] = ['halt file', 'switch', 'unreadable halt file', 'unreadable switch'];

test(`Formal verification (bounded, every one of the ${2 ** CONDITIONS.length} pass and fail patterns of gates 2 to 8, for each of ${SOURCES.length} ways the switch is on, for buys, sent buys, closes, flatten closes and flatten cancels): the kill switch blocks every order`, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-switch-'));
  const open: { close(): void }[] = [];
  t.after(() => { for (const item of open) item.close(); rmSync(dir, { recursive: true, force: true }); });
  const config = loadRiskConfig();
  let sends = 0, cases = 0;
  const broker = { open: async () => { sends++; return { orderId: 13902598 }; }, close: async () => { sends++; return { orderId: 13904638 }; },
    cancel: async () => { sends++; return { accepted: true as const }; } };
  const position: HeldPosition = { positionId: 3384520391, instrument: etoro(1004), symbol: 'MSFT', valueCents: 70_000 };
  for (const source of SOURCES) {
    const store = openRiskStore(join(dir, `${source}.sqlite`));
    const journal = openJournal(join(dir, `${source}-journal.sqlite`));
    open.push(store, journal);
    const haltFile = source === 'unreadable halt file' ? join(dir, 'HALT\0') : join(dir, `${source}-HALT`);
    const unreadable: RiskStore = { ...store, get: key => { if (key === 'killSwitch') throw new Error('database is locked'); return store.get(key); } };
    const clock = { now: NOW };
    const engine = createRiskEngine({ config, store: source === 'unreadable switch' ? unreadable : store, haltFile, now: () => clock.now });
    // With the switch off and every condition passing, the same buy is approved: the check below
    // is not met by an engine that refuses everything.
    const offStore = openRiskStore(join(dir, `${source}-off.sqlite`));
    open.push(offStore);
    assert.equal(createRiskEngine({ config, store: offStore, haltFile: join(dir, 'none'), now: () => NOW }).check(AAPL_BUY, inputs()).approved, true);
    if (source === 'halt file') writeFileSync(haltFile, '');
    if (source === 'switch') engine.setKillSwitch(true, 'the dashboard');
    // Flatten is on too, so its closes and cancels are asked for and must still be frozen.
    engine.setFlatten(true, 'the dashboard');
    for (let pattern = 0; pattern < 2 ** CONDITIONS.length; pattern++) {
      const input = inputs();
      const proposal = { ...AAPL_BUY };
      const failing = CONDITIONS.filter((_, bit) => pattern & (1 << bit));
      for (const [, apply] of failing) apply(input, proposal);
      // Each case restarts a millisecond after the last case's reading, as a person's restart comes
      // after the readings saved before it, and the reading that halts is taken a millisecond later.
      const restartAt = NOW.getTime() - 1_000 + pattern * 2;
      clock.now = new Date(restartAt);
      engine.restart(input.account.equityCents);
      clock.now = new Date(restartAt + 1);
      const halting = failing.some(([name]) => name.startsWith('halted'));
      if (halting) engine.markEquity({ ...input.account, at: clock.now.toISOString(), equityCents: Math.floor(input.account.equityCents * 0.9) });
      assert.equal(store.lossHalted(), halting, `halt recorded: ${source}`);
      const label = `${source}, failing: ${failing.map(([name]) => name).join(', ') || 'none'}`;
      const verdict = engine.check(proposal, input);
      assert.equal(verdict.approved, false, label);
      assert.equal(verdict.approved ? 0 : verdict.gate, 1, label);
      const placed = await engine.placeBuy(journal, broker, proposal, input);
      assert.equal(placed.intent, null, label);
      const closed = await engine.placeClose(journal, broker, position, { instrument: etoro(1004), exchangeOpen: !failing.some(([name]) => name === 'exchange closed'), currentlyTradable: true });
      assert.equal(closed.approved ? 0 : closed.gate, 1, label);
      const flattenClose = await engine.placeClose(journal, broker, position, { instrument: etoro(1004), exchangeOpen: !failing.some(([name]) => name === 'exchange closed'), currentlyTradable: true }, 'flatten');
      assert.equal(flattenClose.approved ? 0 : flattenClose.gate, 1, label);
      const cancel = await engine.placeCancel(journal, broker, { orderId: 13902598, instrument: etoro(1001), symbol: 'AAPL' });
      assert.equal(cancel.approved ? 0 : cancel.gate, 1, label);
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


// The same rule for an order already approved: the switch engages after the engine's decision and
// before the write, through each way it can engage, at two moments - while the request waits for
// the trading budget a first request used up, and while the broker reads its Write key.
const ENGAGES: Source[] = SOURCES;
const MOMENTS = ['waiting for the request budget', 'reading the Write key'] as const;

test(`Formal verification (bounded, each of ${ENGAGES.length} ways the switch engages at each of ${MOMENTS.length} moments between approval and write, for buys, closes, flatten closes and flatten cancels): the kill switch blocks every order`, { timeout: 60_000 }, async t => {
  const position: HeldPosition = { positionId: 3384520391, instrument: etoro(1004), symbol: 'MSFT', valueCents: 70_000 };
  let cases = 0;
  for (const source of ENGAGES) {
    for (const moment of MOMENTS) {
      for (const kind of ['buy', 'close', 'flatten close', 'cancel'] as const) {
        const { store, haltFile, dir, keep } = engineFor(t);
        let locked = false, haltUnreadable = false;
        const reading: RiskStore = { ...store, get: key => { if (key === 'killSwitch' && locked) throw new Error('database is locked'); return store.get(key); } };
        const statHalt = (path: string) => {
          if (haltUnreadable) throw Object.assign(new Error(`EACCES: permission denied, stat '${path}'`), { code: 'EACCES' });
          return statSync(path);
        };
        const engine = createRiskEngine({ config: loadRiskConfig(), store: reading, haltFile, now: () => NOW, statHalt });
        const journal = keep(openJournal(join(dir, 'journal.sqlite')));
        const engage = () => {
          if (source === 'halt file') writeFileSync(haltFile, '');
          else if (source === 'switch') engine.setKillSwitch(true, 'the dashboard');
          else if (source === 'unreadable halt file') haltUnreadable = true;
          else locked = true;
        };
        const clock = manualClock();
        const { request, sent } = scriptedRequest(() => ({ status: 200, body: '{"orderId":13902598,"orderForClose":{"orderID":13902599}}' }));
        const send = createTransport({ request, clock, limits: { trading: 1, data: 60 } });
        const keys = { app: 'example-public-key', user: 'example-demo-write-key' };
        // A first trading request uses the one slot, so the order below waits for the budget.
        await send({ ...routes.eligibility(), credentials: keys, body: {} });
        const vault = { read: async () => keys, write: async () => { if (moment === 'reading the Write key') engage(); return keys; } };
        const broker = createEtoroBroker({ send, vault });
        const label = `${source}, ${moment}, ${kind}`;
        if (kind !== 'buy' && kind !== 'close') engine.setFlatten(true, 'the dashboard');
        const placing = kind === 'buy' ? engine.placeBuy(journal, broker, AAPL_BUY, inputs())
          : kind === 'cancel' ? engine.placeCancel(journal, broker, { orderId: 13902598, instrument: etoro(1001), symbol: 'AAPL' })
          : engine.placeClose(journal, broker, position, { instrument: etoro(1004), exchangeOpen: true, currentlyTradable: true }, kind === 'flatten close' ? 'flatten' : 'ordinary');
        let settled = false;
        void placing.finally(() => { settled = true; });
        while (clock.sleeping === 0 && !settled) await new Promise(resolve => setImmediate(resolve));
        assert.equal(settled, false, `the order waited for the request budget: ${label}`);
        if (moment === 'waiting for the request budget') engage();
        clock.advance(60_000);
        const placed = await placing;
        assert.equal(kind === 'buy' ? (placed as { verdict: { approved: boolean } }).verdict.approved : (placed as { approved: boolean }).approved, true, `approved before the switch: ${label}`);
        assert.equal(placed.intent?.state, 'refused', label);
        assert.equal(sent.length, 1, `only the first request was written: ${label}`);
        cases++;
      }
    }
  }
  assert.equal(cases, ENGAGES.length * MOMENTS.length * 4);
});

// Intent: the Phase 0 brief - FLATTEN blocks buys. Rule: while flatten is on, or its saved state
// cannot be read, no buy is sent, whatever gates 2 to 8 say, whether flatten was set before the
// check or engages between approval and write.
const FLATTEN_WAYS = ['on', 'unreadable'] as const;

test(`Formal verification (bounded, every one of the ${2 ** CONDITIONS.length} pass and fail patterns of gates 2 to 8, for each of ${FLATTEN_WAYS.length} ways flatten is on, for checks and sent buys): flatten blocks every buy`, async t => {
  let cases = 0;
  for (const way of FLATTEN_WAYS) {
    const { engine, store, dir, keep, clock } = engineFor(t);
    const journal = keep(openJournal(join(dir, 'journal.sqlite')));
    let sends = 0;
    const broker = { open: async () => { sends++; return { orderId: 13902598 }; } };
    if (way === 'on') engine.setFlatten(true, 'the dashboard'); else store.set('flatten', { on: 'yes' });
    for (let pattern = 0; pattern < 2 ** CONDITIONS.length; pattern++) {
      const input = inputs();
      const proposal = { ...AAPL_BUY };
      const failing = CONDITIONS.filter((_, bit) => pattern & (1 << bit));
      for (const [, apply] of failing) apply(input, proposal);
      const restartAt = NOW.getTime() - 1_000 + pattern * 2;
      clock.now = new Date(restartAt);
      engine.restart(input.account.equityCents);
      clock.now = new Date(restartAt + 1);
      if (failing.some(([name]) => name.startsWith('halted'))) engine.markEquity({ ...input.account, at: clock.now.toISOString(), equityCents: Math.floor(input.account.equityCents * 0.9) });
      const label = `flatten ${way}, failing: ${failing.map(([name]) => name).join(', ') || 'none'}`;
      const verdict = engine.check(proposal, input);
      assert.equal(verdict.approved ? 0 : verdict.gate, 1, label);
      const placed = await engine.placeBuy(journal, broker, proposal, input);
      assert.equal(placed.intent, null, label);
      assert.equal(sends, 0, label);
      cases++;
    }
  }
  assert.equal(cases, FLATTEN_WAYS.length * 2 ** CONDITIONS.length);
});

test(`Formal verification (bounded, each of ${FLATTEN_WAYS.length} ways flatten engages at each of ${MOMENTS.length} moments between approval and write): flatten blocks every buy`, { timeout: 60_000 }, async t => {
  let cases = 0;
  for (const way of FLATTEN_WAYS) {
    for (const moment of MOMENTS) {
      const { engine, store, dir, keep } = engineFor(t);
      const journal = keep(openJournal(join(dir, 'journal.sqlite')));
      const engage = () => { if (way === 'on') engine.setFlatten(true, 'the dashboard'); else store.set('flatten', 'on'); };
      const clock = manualClock();
      const { request, sent } = scriptedRequest(() => ({ status: 200, body: '{"orderId":13902598}' }));
      const send = createTransport({ request, clock, limits: { trading: 1, data: 60 } });
      const keys = { app: 'example-public-key', user: 'example-demo-write-key' };
      await send({ ...routes.eligibility(), credentials: keys, body: {} });
      const vault = { read: async () => keys, write: async () => { if (moment === 'reading the Write key') engage(); return keys; } };
      const placing = engine.placeBuy(journal, createEtoroBroker({ send, vault }), AAPL_BUY, inputs());
      let settled = false;
      void placing.finally(() => { settled = true; });
      while (clock.sleeping === 0 && !settled) await new Promise(resolve => setImmediate(resolve));
      const label = `flatten ${way}, ${moment}`;
      assert.equal(settled, false, `the buy waited for the request budget: ${label}`);
      if (moment === 'waiting for the request budget') engage();
      clock.advance(60_000);
      const placed = await placing;
      assert.equal(placed.verdict.approved, true, `approved before flatten: ${label}`);
      assert.equal(placed.intent?.state, 'refused', label);
      assert.equal(sent.length, 1, `only the first request was written: ${label}`);
      cases++;
    }
  }
  assert.equal(cases, FLATTEN_WAYS.length * MOMENTS.length);
});

// An order of unknown outcome is never resent. Two layers hold it: the journal refuses a second
// send for a stock or position while an earlier intent for it is unresolved, and the engine counts
// each unresolved or just-filled open as a position, so a buy of the same stock is blocked before
// it reaches the journal. The journal's own spec check (src/orders/journal-resend.test.ts) explored a
// written spec of the rule over every order of events up to 7 steps, two subjects, late answers
// in any order, restarts and lookups, and replays the shortest order that broke it with each
// safeguard removed. These replay the same orders through placeBuy and placeClose with the real
// engine, store and journal. "sent" or "held" is the spec's answer for that step.
const RESEND_REPLAYS: [string, string[]][] = [
  ['a 5xx answer keeps the stock locked', ['buy S sent', 'answer S 5xx', 'buy S held']],
  ['a buy still awaiting its answer keeps the stock locked', ['buy S sent', 'buy S held']],
  ['a restart during a send keeps the stock locked', ['buy S sent', 'restart', 'buy S held']],
  ['a close that ended part-filled keeps its position locked', ['close P sent', 'answer P accepted', 'lookup terminal', 'close P held']],
  ['a filled buy keeps its stock taken while another stock is bought and a close still waits',
    ['buy S sent', 'close P sent', 'answer S accepted', 'lookup filled', 'buy S held', 'buy T sent', 'close P held']],
];

// S is AAPL, T is MSFT, P is a held NVDA position. The account snapshot was read before every
// step and so never shows a fill.
const NVDA: HeldPosition = { positionId: 3384520391, instrument: etoro(1137), symbol: 'NVDA', valueCents: 70_000 };
const MSFT_BUY: Proposal = { side: 'buy', symbol: 'MSFT', instrument: etoro(1004), notionalCents: 300_000, limitRate: 480 };
function buyInputs(proposal: Proposal) {
  const input = inputs();
  input.account.positions = [NVDA];
  if (proposal.symbol === 'MSFT') {
    forStock(input, proposal);
    input.stock.quote!.ask = 480.12;
  }
  return { account: input.account, stock: input.stock, plan: input.plan };
}

type Subject = 'S' | 'T' | 'P';

for (const [name, steps] of RESEND_REPLAYS) {
  test(`Formal verification replay (spec, through the risk engine and the journal): ${name}`, { timeout: 5_000 }, async t => {
    const { engine, dir } = engineFor(t);
    const path = join(dir, 'journal.sqlite');
    const waiting: Record<Subject, { resolve: (value: { orderId: number }) => void; reject: (error: Error) => void }[]> = { S: [], T: [], P: [] };
    const sends: Record<Subject, number> = { S: 0, T: 0, P: 0 };
    const deferred = (subject: Subject) => {
      sends[subject]++;
      return new Promise<{ orderId: number }>((resolve, reject) => { waiting[subject].push({ resolve, reject }); });
    };
    const broker = { open: (order: { instrument: string }) => deferred(order.instrument === etoro(1001) ? 'S' : 'T'), close: () => deferred('P') };
    let result = 'pending';
    const lookups: Lookups = {
      lookupOpen: async ({ orderId }) => result === 'filled' ? { state: 'filled', orderId, positionId: 3384520392 } : { state: 'pending', waitingForMarket: false },
      lookupClose: async () => result === 'terminal' ? { state: 'terminal-partial' } : { state: 'pending' },
      portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [] }),
      closedPositions: async () => [],
    };
    let journal: Journal = openJournal(path, () => NOW);
    const journals = [journal];
    const settling: Promise<unknown>[] = [];
    for (const step of steps) {
      const [verb, a, b] = step.split(' ');
      const label = `${step} in ${steps.join(' > ')}`;
      if (verb === 'buy' || verb === 'close') {
        const subject = a as Subject;
        const before = sends[subject];
        const proposal = subject === 'T' ? MSFT_BUY : AAPL_BUY;
        settling.push((verb === 'buy' ? engine.placeBuy(journal, broker, proposal, buyInputs(proposal))
          : engine.placeClose(journal, broker, NVDA, { instrument: etoro(1137), exchangeOpen: true, currentlyTradable: true })).catch(() => undefined));
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(sends[subject] - before, b === 'sent' ? 1 : 0, label);
      } else if (verb === 'answer') {
        const answer = waiting[a as Subject].shift()!;
        if (b === 'accepted') answer.resolve({ orderId: a === 'S' ? 13902598 : 13904638 });
        else answer.reject(new BrokerStatusError(503, null));
        await new Promise(resolve => setImmediate(resolve));
      } else if (verb === 'restart') {
        journal = openJournal(path, () => NOW);
        journals.push(journal);
      } else {
        result = a;
        await journal.reconcile(lookups);
      }
    }
    // Answer every send still waiting, so its journal write lands before the journals close.
    for (const list of Object.values(waiting)) for (const item of list.splice(0)) item.reject(new BrokerUnconfirmedError('connection failed'));
    await Promise.all(settling);
    for (const item of journals) item.close();
  });
}
