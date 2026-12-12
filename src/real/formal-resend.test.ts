// Rule 4: a Real order whose outcome is unknown is never sent again; a second buy of the same stock,
// or a second close of the same position, is written only after eToro said the first was refused,
// rejected or cancelled with nothing filled.
//
// The spec of the rule extends the journal's written spec (src/orders/journal-resend.test.ts) and its
// replays through the risk engine (src/risk/formal.test.ts) - two subjects, late answers, restarts,
// lookups - to the Real stack: a buy subject S and a close subject P. Each order written may be live
// from the moment it is written. It stops being live only when the process that wrote it hears eToro
// refuse it (a 400), or, for a buy, a lookup of its own order number says rejected or cancelled. An
// answer can arrive late, after later steps. A restart stops the old process: its waiting requests
// end with it, so an answer it was waiting for is never delivered, and it writes nothing more; the
// next process opens a new engine, journal and guard on the same files. A lookup answered pending
// (statuses 1, 2, 6, 11 and 12), malformed, 503 or failed settles nothing, and in this stack no
// close lookup answers. The replays after the property are the shortest orders that broke the rule
// with a safeguard removed, run on the Real broker, transport, journal, engine and guard.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createTransport } from '../broker/adapters/etoro/transport.ts';
import { createEtoroBroker } from '../broker/adapters/etoro/broker.ts';
import { etoroKey } from '../broker/adapters/etoro/venue.ts';
import type { Answer, Sent } from '../broker/test-request.ts';
import { openJournal } from '../orders/journal.ts';
import { ORDER_GAP_MS } from '../risk/brakes.ts';
import { openRiskStore } from '../risk/store.ts';
import { createRiskEngine } from '../risk/engine.ts';
import type { Proposal } from '../risk/engine.ts';
import { inputs, random } from '../risk/test-inputs.ts';
import { DEFAULT_REAL_CONFIG_PATH, loadRealRiskConfig } from './config.ts';
import { openRealStore } from './store.ts';
import { createRealGuard } from './guard.ts';
import { SEED, CREDENTIALS, pick, between, scratch } from './test-formal.ts';

const COSTS_OK = JSON.stringify({ instrumentId: 1001, costs: [{ costType: 'marketSpread', value: 0.02, currency: 'USD' }] });
type OpenAnswer = '200' | '503' | 'network-error' | '400';
type LookupAnswer = 'status 1' | 'status 2' | 'status 6' | 'status 11' | 'status 12' | 'rejected' | 'cancelled' | 'malformed' | '503' | 'network-error';
const OPEN_ANSWERS: OpenAnswer[] = ['200', '503', 'network-error', '400'];
const LOOKUP_ANSWERS: LookupAnswer[] = ['status 1', 'status 2', 'status 6', 'status 11', 'status 12', 'rejected', 'cancelled', 'malformed', '503', 'network-error'];
const ORDERS_PATH = '/api/v2/trading/execution/orders';

function lookupBody(answer: LookupAnswer, orderId: number): Answer {
  if (answer === '503') return { status: 503, body: '{}' };
  if (answer === 'network-error') return 'network-error';
  if (answer === 'malformed') return { status: 200, body: '{"orderId":' + orderId + '}' };
  const id = answer === 'rejected' ? 4 : answer === 'cancelled' ? 7 : Number(answer.split(' ')[1]);
  return { status: 200, body: JSON.stringify({ orderId, status: { id }, positionExecutions: [] }) };
}

// A stand-in for https.request like scriptedRequest, except that an order write may be held and
// answered later. Each engine process gets its own request function, stamped with that process when
// it opens, so a write is put down to the process that actually sent it. A restart ends the old
// process: its held requests are destroyed with it, so an answer to one is never delivered.
function lateRequest(answer: (sent: Sent & { process: number }) => Answer | 'late') {
  const sent: (Sent & { process: number })[] = [];
  const held: { deliver: (reply: Answer) => void; process: number; destroy: () => void }[] = [];
  let process = 0;
  let delivered = 0;
  const requestFor = (sender: number) => ((url: URL, options: { method: string; headers: Record<string, string> }, callback: (res: unknown) => void) => {
    const req = new EventEmitter() as EventEmitter & { end(body?: string): void; destroy(): void; destroyed: boolean };
    req.destroyed = false;
    req.destroy = () => { req.destroyed = true; };
    req.end = (body?: string) => {
      const entry = { url, method: options.method, headers: options.headers, body: body ?? '', process: sender };
      sent.push(entry);
      const deliver = (reply: Answer) => setImmediate(() => {
        if (req.destroyed || reply === 'hang') return;
        delivered++;
        if (reply === 'network-error') { req.emit('error', new Error('ECONNRESET')); return; }
        const res = Object.assign(new PassThrough(), { statusCode: reply.status, headers: reply.headers ?? {} });
        callback(res);
        res.end(reply.body ?? '');
      });
      const reply = answer(entry);
      if (reply === 'late') {
        // A destroyed request must signal the disconnect so the transport cancels its deadline.
        held.push({ deliver, process: sender, destroy: () => { req.destroy(); req.emit('error', new Error('ECONNRESET')); } });
      } else deliver(reply);
    };
    return req;
  }) as unknown as typeof import('node:https').request;
  return {
    requestFor, sent, held,
    restart: () => { for (const item of held) if (item.process === process) item.destroy(); process++; },
    get process() { return process; },
    get delivered() { return delivered; },
  };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

// S is the AAPL buy, P the close of a held NVDA position.
type Subject = 'S' | 'P';
const AAPL_SMALL: Proposal = { side: 'buy', symbol: 'AAPL', instrument: etoroKey(1001), notionalCents: 4_000, limitRate: 238.5 };
const NVDA_POSITION = { positionId: 3_384_520_391, instrument: etoroKey(1137), symbol: 'NVDA', valueCents: 4_000 };
const CLOSE_PATH = `/api/v1/trading/execution/market-close-orders/positions/${NVDA_POSITION.positionId}`;

// The Real stack as an engine runs it, one process at a time - its risk engine and store, journal,
// approvals store, broker and guard - with the spec's state beside it.
function realStack(t: { after(fn: () => void): void }, run: number) {
  const clock = { now: new Date('2026-12-04T15:00:00Z') };
  const { dir, keep } = scratch(t, 'agent-trader-real-resend-');
  const { risk, real } = loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH);
  let orderSeq = 13_902_598 + run * 100;
  let lookupAnswer: LookupAnswer = 'status 1';
  const nextAnswer: Record<Subject, OpenAnswer | 'late'> = { S: '200', P: '200' };
  const late = lateRequest(entry => {
    if (entry.url.pathname === '/api/v2/trading/info/costs') return { status: 200, body: COSTS_OK };
    if (entry.url.pathname === ORDERS_PATH) return nextAnswer.S === 'late' ? 'late' : orderReply('S', nextAnswer.S);
    if (entry.url.pathname === CLOSE_PATH) return nextAnswer.P === 'late' ? 'late' : orderReply('P', nextAnswer.P);
    if (entry.url.pathname === '/api/v2/trading/info/orders:lookup') return lookupBody(lookupAnswer, Number(entry.url.searchParams.get('orderId')));
    // Close lookups and the portfolio answer 503: in this stack only a heard 400 ends a close.
    return { status: 503, body: '{}' };
  });
  function orderReply(subject: Subject, answer: OpenAnswer): Answer {
    if (answer === '200') return { status: 200, body: JSON.stringify(subject === 'S' ? { orderId: ++orderSeq } : { orderForClose: { orderID: ++orderSeq } }) };
    if (answer === 'network-error') return 'network-error';
    return { status: Number(answer), body: '{}' };
  }
  // One engine process. A restart closes every part of it and opens the next on the same files.
  const open = () => {
    const riskStore = openRiskStore(join(dir, 'risk.sqlite'));
    const engine = createRiskEngine({ config: risk, store: riskStore, haltFile: join(dir, 'HALT'), now: () => clock.now,
      real: { maxOrderCents: real.maxOrderCents, maxOpenCents: real.maxOpenCents, dayLossPauseCents: real.dayLossPauseCents, buyTaxBps: { uk: 50, us: 0 } } });
    const journal = openJournal(join(dir, 'orders.sqlite'), () => clock.now);
    const store = openRealStore(join(dir, 'real.sqlite'));
    const broker = createEtoroBroker({ send: createTransport({ request: late.requestFor(late.process), environment: 'real', realOrdersArmed: true }),
      vault: { read: async () => CREDENTIALS, write: async () => ({ app: 'example-public-key', user: 'example-write-private-key' }) }, environment: 'real' });
    const guard = createRealGuard({ limits: real, buyTaxBps: { uk: 50, us: 0 }, store, journal, broker, now: () => clock.now, ordersArmed: true });
    return { engine, journal, store, broker, guard, close: () => { journal.close(); store.close(); riskStore.close(); } };
  };
  let current = open();
  // Closed with the scratch folder's other files, before the folder is removed.
  keep({ close: () => current.close() });
  // The spec: for each subject, whether an order written may be live, and the order number its own
  // process heard for it.
  const spec: Record<Subject, { maybeLive: boolean; latestOrderId: number | null }> = { S: { maybeLive: false, latestOrderId: null }, P: { maybeLive: false, latestOrderId: null } };
  const pathOf = (subject: Subject) => subject === 'S' ? ORDERS_PATH : CLOSE_PATH;
  const writes = (subject: Subject) => late.sent.filter(item => item.url.pathname === pathOf(subject)).length;
  const heldOwner: Subject[] = [];

  function approve(subject: Subject) {
    const target = subject === 'S' ? { kind: 'buy' as const, instrument: etoroKey(1001) } : { kind: 'close' as const, positionId: NVDA_POSITION.positionId };
    if (current.store.openFor(clock.now, target)) return;
    const made = subject === 'S'
      ? current.store.request(clock.now, 600_000, { kind: 'buy', symbol: 'AAPL', instrument: etoroKey(1001), costCents: 5_000, units: 0.2, limitRate: 238.5, decision: 'every-check' })
      : current.store.request(clock.now, 600_000, { kind: 'close', symbol: 'NVDA', instrument: NVDA_POSITION.instrument, positionId: NVDA_POSITION.positionId, costCents: 4_000, units: null });
    if (made) current.store.decide(clock.now, made.approval.id, made.token, true, 'test');
  }

  async function order(subject: Subject, answer: OpenAnswer | 'late'): Promise<'sent' | 'held'> {
    nextAnswer[subject] = answer;
    approve(subject);
    const before = writes(subject);
    const { engine, journal, broker, guard } = current;
    let placing: Promise<unknown>;
    if (subject === 'S') {
      const input = inputs();
      input.stock.quote!.at = new Date(clock.now.getTime() - 5_000).toISOString();
      input.account.at = new Date(clock.now.getTime() - 20_000).toISOString();
      input.stock.chartScreenedAt = new Date(clock.now.getTime() - 180_000).toISOString();
      input.account.equityCents = 25_000;
      input.account.cashCents = 25_000;
      placing = engine.placeBuy(journal, broker, { ...AAPL_SMALL }, { account: input.account, stock: input.stock, plan: input.plan },
        (sent, costCents) => guard.beforeSend(sent, costCents, current.store.openFor(clock.now, { kind: 'buy', instrument: etoroKey(1001) })?.id));
    } else {
      placing = engine.placeClose(journal, broker, NVDA_POSITION, { instrument: NVDA_POSITION.instrument, exchangeOpen: true, currentlyTradable: true }, 'ordinary',
        () => guard.beforeClose(NVDA_POSITION));
    }
    placing = placing.catch(() => undefined);
    if (answer === 'late') {
      // Wait until the order is written and held, or the order has ended without writing.
      let ended = false;
      void placing.then(() => { ended = true; });
      for (let i = 0; i < 200 && !ended && writes(subject) === before; i++) await settle();
    } else {
      await placing;
    }
    const wrote = writes(subject) - before;
    assert.ok(wrote <= 1, `one order wrote ${wrote}`);
    // Past the churn brakes' one order of a stock an hour, so only the rule under test holds the next order.
    clock.now = new Date(clock.now.getTime() + ORDER_GAP_MS + 1_000);
    if (wrote === 0) return 'held';
    if (answer === 'late') { heldOwner.push(subject); spec[subject] = { maybeLive: true, latestOrderId: null }; return 'sent'; }
    // A 400 is eToro refusing the order before it is made; every other answer may have reached it.
    spec[subject] = { maybeLive: answer !== '400', latestOrderId: answer === '200' ? orderSeq : null };
    return 'sent';
  }

  // Answers the oldest held write. Only the process that wrote it can hear the answer; one whose
  // process has gone is never delivered.
  async function answerHeld(answer: OpenAnswer): Promise<boolean> {
    const item = late.held.shift();
    const subject = heldOwner.shift()!;
    if (!item) return false;
    const heard = item.process === late.process;
    const isLatest = !heldOwner.includes(subject);
    const deliveredBefore = late.delivered;
    item.deliver(orderReply(subject, answer));
    for (let i = 0; i < 20; i++) await settle();
    assert.equal(late.delivered - deliveredBefore, heard ? 1 : 0, 'an answer reached a stopped process');
    if (heard && isLatest) {
      if (answer === '400') spec[subject].maybeLive = false;
      if (answer === '200') spec[subject].latestOrderId = orderSeq;
    }
    return heard;
  }

  async function lookup(answer: LookupAnswer) {
    lookupAnswer = answer;
    const before = late.sent.length;
    await current.journal.reconcile(current.broker);
    // Only eToro's answer about the latest buy itself ends it; no lookup ends a close here.
    const askedLatest = spec.S.latestOrderId !== null && late.sent.slice(before).some(item => item.url.pathname === '/api/v2/trading/info/orders:lookup' && Number(item.url.searchParams.get('orderId')) === spec.S.latestOrderId);
    if (askedLatest && (answer === 'rejected' || answer === 'cancelled')) spec.S.maybeLive = false;
  }

  function restart() {
    current.close();
    late.restart();
    current = open();
  }

  return { order, answerHeld, lookup, restart, spec, held: () => late.held.length, sentBy: (process: number) => late.sent.filter(item => item.process === process).length, process: () => late.process };
}

test(`Formal verification (property, seed ${SEED + 3}, 400 sequences of up to 10 buys and closes, late answers, lookups and restarts that stop the old process, on the Real broker, transport, journal, engine and guard): an unknown Real order is never resent`, { timeout: 300_000 }, async t => {
  const next = random(SEED + 3);
  const counts = { heldUnknown: { S: 0, P: 0 }, resentAfterNo: { S: 0, P: 0 }, lateHeard: 0, lateStopped: 0, restarts: 0 };
  for (let run = 0; run < 400; run++) {
    const stack = realStack(t, run);
    const trace: string[] = [];
    const steps = between(next, 1, 10);
    for (let step = 0; step < steps; step++) {
      const verb = pick(next, ['buy', 'buy', 'close', 'close', 'answer', 'lookup', 'restart'] as const);
      if (verb === 'restart') {
        const old = stack.process();
        const sentBefore = stack.sentBy(old);
        stack.restart();
        trace.push('restart');
        counts.restarts++;
        // The stopped process writes nothing more, whatever comes after.
        t.after(() => assert.equal(stack.sentBy(old), sentBefore, `run ${run}: a stopped process wrote: ${trace.join(' > ')}`));
        continue;
      }
      if (verb === 'answer') {
        if (stack.held() === 0) continue;
        const answer = pick(next, OPEN_ANSWERS);
        trace.push(`late answer ${answer}`);
        if (await stack.answerHeld(answer)) counts.lateHeard++; else counts.lateStopped++;
        continue;
      }
      if (verb === 'lookup') {
        const answer = pick(next, LOOKUP_ANSWERS);
        trace.push(`lookup ${answer}`);
        await stack.lookup(answer);
        continue;
      }
      const subject: Subject = verb === 'buy' ? 'S' : 'P';
      const answer = pick(next, [...OPEN_ANSWERS, 'late', 'late'] as const);
      const wasLive = stack.spec[subject].maybeLive;
      const outcome = await stack.order(subject, answer);
      trace.push(`${verb} ${answer} ${outcome}`);
      if (outcome === 'sent') {
        assert.ok(!wasLive, `run ${run}: a ${verb} was written while an earlier one may be live: ${trace.join(' > ')}`);
        if (trace.slice(0, -1).some(item => item.startsWith(`${verb} 400`) || item === 'late answer 400' || (subject === 'S' && /^lookup (rejected|cancelled)/.test(item)))) counts.resentAfterNo[subject]++;
      } else if (wasLive) {
        counts.heldUnknown[subject]++;
      }
    }
    // Answer whatever is still held, so no request outlives its run.
    while (stack.held() > 0) await stack.answerHeld('503');
  }
  assert.ok(counts.heldUnknown.S > 50 && counts.heldUnknown.P > 50 && counts.resentAfterNo.S > 5 && counts.resentAfterNo.P > 5
    && counts.lateHeard > 20 && counts.lateStopped > 5 && counts.restarts > 100, JSON.stringify(counts));
});

// The spec's shortest orders, replayed on the Real stack. "sent" or "held" is the spec's answer for
// that order.
const REAL_REPLAYS: [string, string[]][] = [
  ['a 5xx answer keeps the stock locked', ['buy 503 sent', 'buy 200 held']],
  ['a buy still awaiting its answer keeps the stock locked', ['buy late sent', 'buy 200 held']],
  ['a late answer to a stopped process is never delivered, and the stock stays locked after the restart', ['buy late sent', 'restart', 'answer 200', 'buy 200 held', 'lookup rejected', 'buy 200 held']],
  ['a late refusal heard by its own process frees the stock', ['buy late sent', 'answer 400', 'buy 200 sent']],
  ['a late order number heard by its own process lets a lookup settle it', ['buy late sent', 'answer 200', 'lookup cancelled', 'buy 200 sent']],
  ['a restart after a lost answer keeps the stock locked', ['buy network-error sent', 'restart', 'lookup rejected', 'buy 200 held']],
  ['an order eToro reports pending as status 12 keeps the stock locked', ['buy 200 sent', 'lookup status 12', 'buy 200 held', 'lookup rejected', 'buy 200 sent']],
  ['a close awaiting its answer keeps its position locked, across a restart that stops it', ['close late sent', 'close 200 held', 'restart', 'answer 200', 'close 200 held']],
  ['a refused close frees its position, while a lost one keeps it locked', ['close 400 sent', 'close network-error sent', 'close 200 held']],
  ['a close in doubt does not lock a buy of another stock', ['close 503 sent', 'buy 200 sent', 'close 200 held']],
];

for (const [name, steps] of REAL_REPLAYS) {
  test(`Formal verification replay (spec, on the Real broker, transport, journal, engine and guard): ${name}`, { timeout: 30_000 }, async t => {
    const stack = realStack(t, 0);
    for (const step of steps) {
      const [verb, a, b] = step.split(' ');
      if (verb === 'buy' || verb === 'close') assert.equal(await stack.order(verb === 'buy' ? 'S' : 'P', a as OpenAnswer | 'late'), b, step);
      else if (verb === 'answer') await stack.answerHeld(a as OpenAnswer);
      else if (verb === 'lookup') await stack.lookup(step.slice('lookup '.length) as LookupAnswer);
      else {
        const old = stack.process();
        const sentBefore = stack.sentBy(old);
        stack.restart();
        t.after(() => assert.equal(stack.sentBy(old), sentBefore, 'the stopped process wrote'));
      }
    }
    while (stack.held() > 0) await stack.answerHeld('503');
  });
}
