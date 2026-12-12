import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openJournal } from './journal.ts';
import type { Lookups } from './journal.ts';
import type { InstrumentKey, OpenOrder } from '../broker/adapter.ts';
import { BrokerStatusError, BrokerUnconfirmedError } from '../broker/errors.ts';
import { AAPL, tempDir } from './test-journal.ts';

// Rule: each saved intent reaches eToro at most once, and while an intent for a stock or position is
// unresolved no new order for it is sent, whatever the order of submits, eToro answers, lookups and
// restarts. Checked for opens and for closes. Here each answer arrives before the next step; the
// spec check replays at the end of this file cover answers that arrive late, with an open and a
// close in flight together.
type Step = 'submit:accepted' | 'submit:refused' | 'submit:lost' | 'submit:5xx' | 'submit:crash' | 'restart'
  | 'lookup:pending' | 'lookup:filled' | 'lookup:cancelled' | 'lookup:terminal' | 'lookup:fails';
const STEPS: Step[] = ['submit:accepted', 'submit:refused', 'submit:lost', 'submit:5xx', 'submit:crash', 'restart',
  'lookup:pending', 'lookup:filled', 'lookup:cancelled', 'lookup:terminal', 'lookup:fails'];
const DEPTH = 3;
const KINDS = ['open', 'close'] as const;
type Kind = typeof KINDS[number];
const POSITION = 3384520391;

async function runSequence(path: string, kind: Kind, sequence: Step[]) {
  const label = `${kind}: ${sequence.join(' > ')}`;
  const sentIds: string[] = [];
  let lookupAnswer: Step = 'lookup:pending';
  let nextOrder = 13902598;
  const lookups: Lookups = {
    lookupOpen: async ({ orderId }) => {
      if (lookupAnswer === 'lookup:fails') throw new Error('ECONNRESET');
      if (lookupAnswer === 'lookup:filled') return { state: 'filled', orderId, positionId: POSITION };
      if (lookupAnswer === 'lookup:terminal') return { state: 'partial-terminal', orderId, positionId: POSITION };
      if (lookupAnswer === 'lookup:cancelled') return { state: 'cancelled', executed: false };
      return { state: 'pending', waitingForMarket: false };
    },
    lookupClose: async () => {
      if (lookupAnswer === 'lookup:fails') throw new Error('ECONNRESET');
      if (lookupAnswer === 'lookup:filled') return { state: 'filled', positionId: POSITION, remainingUnits: 0 };
      if (lookupAnswer === 'lookup:terminal') return { state: 'terminal-partial' };
      if (lookupAnswer === 'lookup:cancelled') return { state: 'cancelled', executed: false };
      return { state: 'pending' };
    },
    portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [] }),
    closedPositions: async () => [],
  };
  // Model of the rule, kept apart from the journal: each sent intent that may have made an order,
  // and whether a lookup by order number can still settle it. The subject is busy while any is open.
  const model: { settleable: boolean; open: boolean }[] = [];
  const busy = () => model.some(intent => intent.open);
  let journal = openJournal(path);
  const journals = [journal];
  for (const step of sequence) {
    if (step.startsWith('submit:')) {
      const allowed = !busy();
      const before = sentIds.length;
      const outcome = step.slice('submit:'.length);
      const answer = async (requestId: string) => {
        sentIds.push(requestId);
        if (outcome === 'accepted') return { orderId: nextOrder++ };
        if (outcome === 'refused') throw new BrokerStatusError(400, null);
        if (outcome === '5xx') throw new BrokerStatusError(503, null);
        if (outcome === 'lost') throw new BrokerUnconfirmedError('connection failed');
        return new Promise<never>(() => {});
      };
      const submit = () => kind === 'open'
        ? journal.submitOpen({ open: (_order: OpenOrder, requestId: string) => answer(requestId) }, AAPL)
        : journal.submitClose({ close: (_position: number, _instrument: InstrumentKey, requestId: string) => answer(requestId) }, POSITION, 'etoro:1001');
      if (outcome === 'crash') {
        void submit().catch(() => undefined);
        await new Promise(resolve => setImmediate(resolve));
        journal = openJournal(path);
        journals.push(journal);
      } else {
        await submit().catch(() => undefined);
      }
      assert.equal(sentIds.length - before, allowed ? 1 : 0, `send allowed=${allowed} in ${label}`);
      if (allowed && outcome !== 'refused') model.push({ settleable: outcome === 'accepted', open: true });
    } else if (step === 'restart') {
      journal = openJournal(path);
      journals.push(journal);
    } else {
      lookupAnswer = step;
      await journal.reconcile(lookups);
      for (const intent of model) {
        if (!intent.settleable || !intent.open) continue;
        if (step === 'lookup:filled' || step === 'lookup:cancelled') intent.open = false;
        // An open that ended part-filled holds a position and is settled; a close that ended
        // part-filled needs a person and is never settled by a later lookup.
        if (step === 'lookup:terminal') { if (kind === 'open') intent.open = false; else intent.settleable = false; }
      }
    }
    assert.equal(new Set(sentIds).size, sentIds.length, `an intent was sent twice in ${label}`);
  }
  for (const item of journals) item.close();
}

test(`Formal verification (bounded, every sequence of ${DEPTH} steps over ${STEPS.length} events, for opens and closes): an unresolved intent is never sent again`, { timeout: 600_000 }, async t => {
  const dir = tempDir(t);
  let run = 0;
  const walk = async (kind: Kind, prefix: Step[]): Promise<void> => {
    if (prefix.length === DEPTH) { await runSequence(join(dir, `run-${run++}.sqlite`), kind, prefix); return; }
    for (const step of STEPS) await walk(kind, [...prefix, step]);
  };
  for (const kind of KINDS) await walk(kind, []);
  assert.equal(run, KINDS.length * STEPS.length ** DEPTH);
});

// Spec check replays. Rule they cover: no new order for a stock or position is sent while an
// earlier one for it may still be live and unsettled. A written spec of that rule (two subjects,
// answers that arrive late and in any order, restarts, lookups) was explored over every order of
// events up to 7 steps. With each safeguard removed it found the shortest order below that sends a
// second live order; these replay those orders, and one where a new order is allowed, on the real
// journal. "sent" or "held" is the spec's answer for that submit.
// The spec treats saving and sending as one step, has no resend of an existing intent, and gives
// no answer after a restart. Saving before the send is checked by the two journeys in journal.test.ts, and
// at-most-once sending of each intent by the bounded check above.
const REPLAYS: [string, string[]][] = [
  ['a 5xx answer keeps the stock locked', ['submit S sent', 'answer S 5xx', 'submit S held']],
  ['a send still awaiting its answer keeps the stock locked', ['submit S sent', 'submit S held']],
  ['a restart during a send keeps the stock locked', ['submit S sent', 'restart', 'submit S held']],
  ['a close that ended part-filled keeps its position locked', ['submit P sent', 'answer P accepted', 'lookup terminal', 'submit P held']],
  ['a filled order frees its stock while a close is still waiting', ['submit S sent', 'submit P sent', 'answer S accepted', 'lookup filled', 'submit S sent', 'submit P held']],
];

for (const [name, steps] of REPLAYS) {
  test(`Spec check replay: ${name}`, { timeout: 5_000 }, async t => {
    const path = join(tempDir(t), 'journal.sqlite');
    const waiting: Record<'S' | 'P', { resolve: (value: { orderId: number }) => void; reject: (error: Error) => void }[]> = { S: [], P: [] };
    const sends = { S: 0, P: 0 };
    const deferred = (subject: 'S' | 'P') => {
      sends[subject]++;
      return new Promise<{ orderId: number }>((resolve, reject) => { waiting[subject].push({ resolve, reject }); });
    };
    const broker = { open: () => deferred('S'), close: () => deferred('P') };
    let result = 'pending';
    const lookups: Lookups = {
      lookupOpen: async ({ orderId }) => result === 'filled' ? { state: 'filled', orderId, positionId: 3384520391 }
        : result === 'terminal' ? { state: 'partial-terminal', orderId, positionId: 3384520391 } : { state: 'pending', waitingForMarket: false },
      lookupClose: async () => result === 'filled' ? { state: 'filled', positionId: 3384520391, remainingUnits: 0 }
        : result === 'terminal' ? { state: 'terminal-partial' } : { state: 'pending' },
      portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [] }),
      closedPositions: async () => [],
    };
    let journal = openJournal(path);
    const journals = [journal];
    const settling: Promise<unknown>[] = [];
    for (const step of steps) {
      const [verb, a, b] = step.split(' ');
      if (verb === 'submit') {
        const subject = a as 'S' | 'P';
        const before = sends[subject];
        settling.push((subject === 'S' ? journal.submitOpen(broker, AAPL) : journal.submitClose(broker, 3384520391, 'etoro:1001')).catch(() => undefined));
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(sends[subject] - before, b === 'sent' ? 1 : 0, step);
      } else if (verb === 'answer') {
        const answer = waiting[a as 'S' | 'P'].shift()!;
        if (b === 'accepted') answer.resolve({ orderId: a === 'S' ? 13902598 : 13904638 });
        else if (b === '5xx') answer.reject(new BrokerStatusError(503, null));
        else if (b === '4xx') answer.reject(new BrokerStatusError(400, null));
        else answer.reject(new BrokerUnconfirmedError('connection failed'));
        await new Promise(resolve => setImmediate(resolve));
      } else if (verb === 'restart') {
        journal = openJournal(path);
        journals.push(journal);
      } else {
        result = a;
        await journal.reconcile(lookups);
      }
    }
    for (const item of journals) item.close();
  });
}
