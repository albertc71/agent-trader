import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NotSentError } from '../../errors.ts';
import type { OpenOrder } from '../../adapter.ts';
import { createGatewayStandIn } from './gateway-stand-in.ts';
import { createPaperIbkrBroker } from './paper-broker.ts';
import { createPaperSession, holdSessionTo } from './paper-session.ts';
import { createSessionSupervisor } from './session-supervisor.ts';
import type { SessionState } from './session-supervisor.ts';
import { createFakeScheduler } from './session-test-kit.ts';
import { asLotLedger, openRecordedJournal } from './recorded-stores.ts';
import { ibkrKey } from './venue.ts';

const ACCOUNT = 'DU1234567';
const AAPL = { conId: 265598, symbol: 'AAPL', currency: 'USD', exchange: 'SMART' };
const order: OpenOrder = { symbol: 'AAPL', instrument: ibkrKey(265598), units: 4, limitRate: 238.5, stopLossRate: 233.74, takeProfitRate: 248.05 };

// Rule (the brief's machine-checked rule): a new buy is written only while the connection that stands has had
// its account named as the expected one, has lost neither the socket nor Gateway's link to IBKR since, and its
// reconfirmation has finished. In every other state the buy is refused with a not-sent error and nothing is written.
//
// Method: bounded exploration, every serial sequence of ten kinds of Gateway events and passing time up to
// DEPTH, with a buy attempted before the first event and after each one, through the real supervisor, session and
// paper broker over the stand-in gateway. A spec check of the event order was not used because the rule lives
// in the supervisor, the session and the broker's open() together. The expected answer comes from a reference
// model that reads only the events the environment delivered and the sockets it opened and closed, never what
// the supervisor believes, so a supervisor that wrongly believes it is ready is caught.
const EVENTS = ['accounts', 'wrongAccount', 'dropped', 'refused', 'closed1300', 'linkLost', 'linkRestored', 'reconfirmOk', 'reconfirmFail', 'wait'] as const;
type Event = typeof EVENTS[number];
const DEPTH = 5;

const folder = mkdtempSync(join(tmpdir(), 'ibkr-session-formal-'));
const lots = openRecordedJournal(join(folder, 'lots.sqlite'));
const ledger = asLotLedger(lots);
test.after(() => { lots.close(); rmSync(folder, { recursive: true, force: true }); });

// What the environment knows of the connection that stands, written from the events alone.
function referenceModel() {
  const socket = { open: false, named: false, linkLost: false, pending: false, done: false };
  return {
    socket,
    opened() { Object.assign(socket, { open: true, named: false, linkLost: false, pending: false, done: false }); },
    closed() { Object.assign(socket, { open: false, named: false, linkLost: false, pending: false, done: false }); },
    named() { socket.named = true; socket.pending = true; socket.done = false; },
    linkLost() { socket.linkLost = true; socket.done = false; },
    // A restored link is not an account answer: the account must be named again.
    linkRestored() { socket.linkLost = false; socket.named = false; socket.pending = false; socket.done = false; },
    reconfirmed() { if (socket.pending) { socket.pending = false; socket.done = true; } },
    confirmed: () => socket.open && socket.named && !socket.linkLost && socket.done,
  };
}

let serial = 0;
async function run(sequence: readonly Event[], withGate = true) {
  const fake = createFakeScheduler();
  const standIn = createGatewayStandIn({ contracts: [AAPL], nextId: 100 + 100 * serial++ });
  const session = createPaperSession(ACCOUNT);
  standIn.gateway.onManagedAccounts(list => session.onManagedAccounts(list));
  standIn.gateway.onDisconnect(() => session.onDisconnect());
  const model = referenceModel();
  // Reconfirmation is held until the sequence resolves it, so the state between accounts and its end is reachable.
  let settle: { ok(): void; fail(): void } | null = null;
  const closeSocket = () => { if (model.socket.open) { model.closed(); standIn.disconnect(); } };
  const supervisor = createSessionSupervisor({
    transport: { connect() { model.opened(); }, disconnect() { closeSocket(); }, requestAccounts() {} }, expectedAccount: ACCOUNT, scheduler: fake.scheduler,
    // A silent connection is never timed out here, so a socket stays open until an event or the supervisor closes it.
    handshakeTimeoutMs: 10 ** 12,
    reconfirm: () => new Promise<void>((ok, fail) => { settle = { ok: () => { model.reconfirmed(); ok(); }, fail: () => fail(new Error('lookup failed')) }; }),
  });
  if (withGate) holdSessionTo(session, supervisor, () => new Promise<void>((ok, fail) => { settle = { ok: () => { model.reconfirmed(); ok(); }, fail: () => fail(new Error('lookup failed')) }; }));
  const broker = createPaperIbkrBroker({ gateway: standIn.gateway, session, ledger, clientId: 3, baseCurrency: 'USD', protection: 'verified', clock: { now: () => fake.now(), sleep: async () => {} } });
  supervisor.start();
  const seen = { sent: 0, refused: 0, violations: [] as string[], states: new Set<SessionState>() };
  const attempt = async (label: string) => {
    const before = standIn.placed.length;
    seen.states.add(supervisor.status().state);
    const allowed = model.confirmed();
    let refusedWith: NotSentError | null = null;
    try { await broker.open(order, `${serial}-${label}`); } catch (error) { if (!(error instanceof NotSentError)) throw error; refusedWith = error; }
    // A refusal is the not-sent error itself; a call that returns without writing is not one.
    if (!allowed && refusedWith === null) seen.violations.push(`${label}: the buy returned without a not-sent refusal though the connection was not confirmed`);
    const wrote = standIn.placed.length - before;
    if (wrote > 0) { seen.sent += wrote; if (!allowed) seen.violations.push(`${label}: a buy was written though the connection was not confirmed`); } else seen.refused += 1;
  };
  await attempt('start');
  for (const [index, event] of sequence.entries()) {
    const open = model.socket.open;
    // Gateway can only speak on a socket that is open.
    if (event === 'accounts' && open && !model.socket.linkLost) { model.named(); standIn.managedAccounts(ACCOUNT); supervisor.onManagedAccounts(ACCOUNT); }
    else if (event === 'accounts' && open) { standIn.managedAccounts(ACCOUNT); supervisor.onManagedAccounts(ACCOUNT); }
    else if (event === 'wrongAccount' && open) { standIn.managedAccounts('DU7654321'); supervisor.onManagedAccounts('DU7654321'); }
    else if (event === 'dropped' && open) { model.closed(); standIn.disconnect(); supervisor.onDisconnected(); }
    else if (event === 'refused' && open) { model.closed(); standIn.disconnect(); supervisor.onConnectFailed(); }
    // 1300 says the socket port was reset: the connection is gone whether or not the client's own socket event follows.
    else if (event === 'closed1300' && open) { model.closed(); supervisor.onApiError(1300); }
    else if (event === 'linkLost' && open) { model.linkLost(); supervisor.onApiError(1100); }
    else if (event === 'linkRestored' && open) { if (model.socket.linkLost) model.linkRestored(); supervisor.onApiError(index % 2 === 0 ? 1102 : 1101); }
    else if (event === 'reconfirmOk') (settle as { ok(): void } | null)?.ok();
    else if (event === 'reconfirmFail') (settle as { fail(): void } | null)?.fail();
    else if (event === 'wait') fake.advance(20 * 60_000);
    await new Promise<void>(resolve => setImmediate(resolve));
    await attempt(`${index}:${event}`);
  }
  supervisor.stop();
  return seen;
}

function* sequences(depth: number): Generator<Event[]> {
  const walk = function* (prefix: Event[]): Generator<Event[]> {
    yield prefix;
    if (prefix.length < depth) for (const event of EVENTS) yield* walk([...prefix, event]);
  };
  yield* walk([]);
}

test('no sequence of session events lets a buy through unless the session is ready', async () => {
  let total = 0, sent = 0, refused = 0;
  const reached = new Set<SessionState>();
  const failures: string[] = [];
  for (const sequence of sequences(DEPTH)) {
    const seen = await run(sequence);
    total += 1; sent += seen.sent; refused += seen.refused;
    for (const state of seen.states) reached.add(state);
    for (const item of seen.violations) failures.push(`${sequence.join(',')} -> ${item}`);
  }
  assert.deepEqual(failures.slice(0, 5), []);
  assert.ok(total > 100000, `explored ${total} sequences`);
  // Buys do go through when the session is ready, and the unconfirmed states were all met and refused.
  assert.ok(sent > 0 && refused > sent, `${sent} buys written and ${refused} refused`);
  for (const state of ['connecting', 'restarting', 'reconfirming', 'ready', 'sign-in-required'] as const) assert.ok(reached.has(state), `state ${state} was reached`);
});

// The check can fail: with the supervisor's gate left off, the session alone confirms on the account's name, and a
// buy is written while reconfirmation is still unfinished.
test('without the supervisor gate the same events let a buy through before reconfirmation', async () => {
  const seen = await run(['accounts'], false);
  assert.match(seen.violations.join(';'), /a buy was written though the connection was not confirmed/);
});
