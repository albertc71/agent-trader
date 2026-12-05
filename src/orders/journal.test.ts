// Intent: the approved adapter spec - the SQLite journal saves each intent before send; an unknown
// outcome is looked up by order number, never resent; reconcile every minute.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openJournal, startReconciler, RECONCILE_INTERVAL_MS } from './journal.ts';
import type { Lookups } from './journal.ts';
import { createEtoroBroker } from '../broker/etoro.ts';
import type { OpenOrder, OpenState } from '../broker/etoro.ts';
import { createTransport, BrokerStatusError, BrokerUnconfirmedError } from '../broker/transport.ts';
import { scriptedRequest } from '../broker/test-request.ts';
import type { Answer, Sent } from '../broker/test-request.ts';

const AAPL: OpenOrder = { symbol: 'AAPL', instrumentId: 1001, units: 0.25, limitRate: 238.5, stopLossRate: 233.73, takeProfitRate: 248.04 };
const MSFT: OpenOrder = { symbol: 'MSFT', instrumentId: 1004, units: 0.5, limitRate: 410.2, stopLossRate: 401.99, takeProfitRate: 426.6 };
const keys = { read: async () => ({ app: 'example-public-key', user: 'example-demo-read-key' }), write: async () => ({ app: 'example-public-key', user: 'example-demo-write-key' }) };
// The live Demo lookup of order 13902598, a filled 0.25-unit AAPL buy.
const liveFilledBuy = { orderId: 13902598, status: { id: 3, name: 'Filled', errorCode: 0 }, action: 'open', transaction: 'buy', type: 'limitIOC',
  asset: { symbol: 'AAPL', instrumentId: 1001, currency: 'usd', side: 'long', settlementType: 'REAL', leverage: 1 },
  positionExecutions: [{ positionId: 3384520391, state: 'open', remainingUnits: 0.25, openingData: { orderId: 13902598, units: 0.25 } }] };

function tempDir(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-journal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Spec journal journey: lost answers, a restart and reconciliation never send an order twice', async t => {
  const path = join(tempDir(t), 'journal.sqlite');
  const creates = (sent: Sent[]) => sent.filter(entry => entry.method === 'POST' && entry.url.pathname === '/api/v2/trading/execution/demo/orders');
  let savedBeforeSend = 0;
  const answer = (entry: Sent): Answer => {
    if (entry.method === 'POST') {
      // The intent must already be in SQLite when the order leaves.
      const id = entry.headers['x-request-id'];
      const reader = new DatabaseSync(path);
      if (reader.prepare('SELECT 1 FROM intents WHERE id = ?').get(id)) savedBeforeSend++;
      reader.close();
      const body = JSON.parse(entry.body);
      return body.instrumentId === 1001 ? { status: 200, body: '{"token":"7f1da128-f516-4710-8474-915566c4b22e","orderId":13902598}' } : 'network-error';
    }
    if (entry.url.pathname.endsWith('orders:lookup')) return { status: 200, body: JSON.stringify(liveFilledBuy) };
    return { status: 500 };
  };
  const { request, sent } = scriptedRequest(answer);
  const broker = createEtoroBroker({ send: createTransport({ request }), vault: keys });

  let journal = openJournal(path);
  const aapl = await journal.submitOpen(broker, AAPL);
  const msft = await journal.submitOpen(broker, MSFT);
  assert.equal(aapl.state, 'accepted');
  assert.equal(aapl.orderId, 13902598);
  assert.equal(msft.state, 'unknown');
  assert.equal(msft.orderId, null);
  await assert.rejects(journal.submitOpen(broker, MSFT), /unresolved intent already covers instrument:1004/);
  journal.close();

  journal = openJournal(path);
  const open = await journal.reconcile(broker);
  assert.equal(journal.get(aapl.id)!.state, 'filled');
  assert.equal(journal.get(aapl.id)!.positionId, 3384520391);
  assert.deepEqual(open.map(intent => intent.id), [msft.id]);
  await journal.reconcile(broker);
  assert.equal(creates(sent).length, 2);
  assert.equal(savedBeforeSend, 2);
  assert.equal(sent.filter(entry => entry.url.pathname.endsWith('orders:lookup')).length, 1);
  assert.deepEqual(sent.filter(entry => entry.url.pathname.endsWith('orders:lookup')).map(entry => entry.url.searchParams.get('orderId')), ['13902598']);
  journal.close();
});

test('Spec journal: an intent saved by a run that stopped before the answer is unknown after restart', { timeout: 5_000 }, async t => {
  const path = join(tempDir(t), 'journal.sqlite');
  const first = openJournal(path);
  let sends = 0;
  void first.submitOpen({ open: () => { sends++; return new Promise(() => {}); } }, AAPL);
  await new Promise(resolve => setImmediate(resolve));
  const second = openJournal(path);
  const [intent] = second.unresolved();
  assert.equal(intent.state, 'unknown');
  assert.equal(sends, 1);
  await assert.rejects(second.submitOpen({ open: async () => { sends++; return { orderId: 1 }; } }, AAPL), /unresolved/);
  assert.equal(sends, 1);
  first.close();
  second.close();
});

test('Spec journal: a second order for a stock while the first awaits its answer is not sent', { timeout: 5_000 }, async t => {
  const journal = openJournal(join(tempDir(t), 'journal.sqlite'));
  let sends = 0;
  const answers: ((value: { orderId: number }) => void)[] = [];
  const broker = { open: () => { sends++; return new Promise<{ orderId: number }>(resolve => { answers.push(resolve); }); } };
  const first = journal.submitOpen(broker, AAPL);
  const second = journal.submitOpen(broker, AAPL).then(() => 'sent', error => error.message);
  answers.forEach((answer, index) => answer({ orderId: 13902598 + index }));
  assert.match(await second, /unresolved intent already covers instrument:1001/);
  assert.equal((await first).state, 'accepted');
  assert.equal(sends, 1);
  journal.close();
});

test('Spec journal: an eToro error answer is refused and frees the instrument', async t => {
  const journal = openJournal(join(tempDir(t), 'journal.sqlite'));
  const { request } = scriptedRequest(() => ({ status: 400, body: '{"errorCode":"LimitRateOutOfRange"}' }));
  const broker = createEtoroBroker({ send: createTransport({ request }), vault: keys });
  const intent = await journal.submitOpen(broker, AAPL);
  assert.equal(intent.state, 'refused');
  assert.match(intent.detail!, /HTTP 400/);
  assert.deepEqual(journal.unresolved(), []);
  journal.close();
});

test('Spec journal: cancel and stop edits are settled by lookup, not by their acceptance', async t => {
  const journal = openJournal(join(tempDir(t), 'journal.sqlite'));
  let status = 6;
  let stopLossRate = 0;
  const broker = {
    cancel: async () => ({ accepted: true as const }),
    editStops: async () => ({ accepted: true as const }),
    lookupOpen: async (): Promise<OpenState> => status === 6 ? { state: 'pending' } : { state: 'cancelled', executed: false },
    lookupClose: async () => ({ state: 'unknown' as const }),
    portfolio: async () => ({ cashCents: 0, positions: [{ positionId: 3384520391, instrumentId: 1001, units: 0.25, openRate: 238.4, stopLossRate, takeProfitRate: 248.04 }] }),
  };
  const cancel = await journal.submitCancel(broker, { orderId: 13902598, instrumentId: 1001, symbol: 'AAPL' });
  const edit = await journal.submitEdit(broker, 3384520391, { stopLossRate: 233.73 });
  await journal.reconcile(broker);
  assert.equal(journal.get(cancel.id)!.state, 'accepted');
  assert.equal(journal.get(edit.id)!.state, 'accepted');
  status = 7;
  stopLossRate = 233.73;
  await journal.reconcile(broker);
  assert.equal(journal.get(cancel.id)!.state, 'done');
  assert.equal(journal.get(edit.id)!.state, 'done');
  journal.close();
});

test('Spec journal: reconciliation runs every minute', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const journal = openJournal(join(tempDir(t), 'journal.sqlite'));
  let rounds = 0;
  const reconciler = startReconciler(journal, { lookupOpen: async () => ({ state: 'pending' }), lookupClose: async () => ({ state: 'pending' }), portfolio: async () => ({ cashCents: 0, positions: [] }) },
    RECONCILE_INTERVAL_MS, () => { rounds++; });
  assert.equal(RECONCILE_INTERVAL_MS, 60_000);
  t.mock.timers.tick(59_999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rounds, 0);
  t.mock.timers.tick(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rounds, 1);
  reconciler.stop();
  journal.close();
});

// Rule: each saved intent reaches eToro at most once, and while an intent for an instrument is
// unresolved no new order for that instrument is sent, whatever the order of submits, eToro
// answers, lookups and restarts.
type Step = 'submit:accepted' | 'submit:refused' | 'submit:lost' | 'submit:crash' | 'restart' | 'lookup:pending' | 'lookup:filled' | 'lookup:cancelled' | 'lookup:fails';
const STEPS: Step[] = ['submit:accepted', 'submit:refused', 'submit:lost', 'submit:crash', 'restart', 'lookup:pending', 'lookup:filled', 'lookup:cancelled', 'lookup:fails'];
const DEPTH = 3;

async function runSequence(path: string, sequence: Step[]) {
  const sentIds: string[] = [];
  let lookupAnswer: Step = 'lookup:pending';
  let nextOrder = 13902598;
  const lookups: Lookups = {
    lookupOpen: async ({ orderId }) => {
      if (lookupAnswer === 'lookup:fails') throw new Error('ECONNRESET');
      if (lookupAnswer === 'lookup:filled') return { state: 'filled', orderId, positionId: 3384520391 };
      if (lookupAnswer === 'lookup:cancelled') return { state: 'cancelled', executed: false };
      return { state: 'pending' };
    },
    lookupClose: async () => ({ state: 'unknown' }),
    portfolio: async () => ({ cashCents: 0, positions: [] }),
  };
  // Model of the rule, kept apart from the journal: each sent intent that may have made an order,
  // and whether it has an order number a lookup can settle. The instrument is busy while any is open.
  const model: { numbered: boolean; open: boolean }[] = [];
  const busy = () => model.some(intent => intent.open);
  let journal = openJournal(path);
  const journals = [journal];
  for (const step of sequence) {
    if (step.startsWith('submit:')) {
      const allowed = !busy();
      const before = sentIds.length;
      const outcome = step.slice('submit:'.length);
      const broker = { open: async (_order: OpenOrder, requestId: string) => {
        sentIds.push(requestId);
        if (outcome === 'accepted') return { orderId: nextOrder++ };
        if (outcome === 'refused') throw new BrokerStatusError(400, null, 'rejected');
        if (outcome === 'lost') throw new BrokerUnconfirmedError('connection failed');
        return new Promise<never>(() => {});
      } };
      if (outcome === 'crash') {
        void journal.submitOpen(broker, AAPL).catch(() => undefined);
        await new Promise(resolve => setImmediate(resolve));
        journal = openJournal(path);
        journals.push(journal);
      } else {
        await journal.submitOpen(broker, AAPL).catch(() => undefined);
      }
      assert.equal(sentIds.length - before, allowed ? 1 : 0, `send allowed=${allowed} in ${sequence.join(' > ')}`);
      if (allowed && outcome !== 'refused') model.push({ numbered: outcome === 'accepted', open: true });
    } else if (step === 'restart') {
      journal = openJournal(path);
      journals.push(journal);
    } else {
      lookupAnswer = step;
      await journal.reconcile(lookups);
      // Only an intent with an order number can be settled by lookup.
      if (step === 'lookup:filled' || step === 'lookup:cancelled') for (const intent of model) if (intent.numbered) intent.open = false;
    }
    assert.equal(new Set(sentIds).size, sentIds.length, `an intent was sent twice in ${sequence.join(' > ')}`);
  }
  for (const item of journals) item.close();
}

test(`Formal verification (bounded, every sequence of ${DEPTH} steps over ${STEPS.length} events): an unresolved intent is never sent again`, async t => {
  const dir = tempDir(t);
  let run = 0;
  const walk = async (prefix: Step[]): Promise<void> => {
    if (prefix.length === DEPTH) { await runSequence(join(dir, `run-${run++}.sqlite`), prefix); return; }
    for (const step of STEPS) await walk([...prefix, step]);
  };
  await walk([]);
  assert.equal(run, STEPS.length ** DEPTH);
});
