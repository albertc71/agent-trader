import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NotSentError } from '../../errors.ts';
import type { OpenOrder } from '../../adapter.ts';
import { createGatewayStandIn } from './gateway-stand-in.ts';
import { createPaperIbkrBroker } from './paper-broker.ts';
import { createPaperSession } from './paper-session.ts';
import { createSessionSupervisor } from './session-supervisor.ts';
import type { SessionState } from './session-supervisor.ts';
import { createFakeScheduler } from './session-test-kit.ts';
import { asLotLedger, openRecordedJournal } from './recorded-stores.ts';
import { ibkrKey } from './venue.ts';

const ACCOUNT = 'DU1234567';
const AAPL = { conId: 265598, symbol: 'AAPL', currency: 'USD', exchange: 'SMART' };
const order: OpenOrder = { symbol: 'AAPL', instrument: ibkrKey(265598), units: 4, limitRate: 238.5, stopLossRate: 233.74, takeProfitRate: 248.05 };

// Rule (AGT-260): a new buy reaches Gateway only while the session is confirmed and reconfirmed, whatever
// order Gateway's connection events and the passing of time come in: in every other state it is refused and
// nothing is written. Bounded exploration of every serial sequence of these events up to DEPTH, with a buy
// attempted before the first event and after each one, through the real supervisor, session and paper broker
// over the stand-in gateway. A spec check was not used because the rule lives in the supervisor, session and
// broker's open() together; each sequence also counts how often it was ready, so a check that never lets a
// buy through cannot pass.
const EVENTS = ['accounts', 'wrongAccount', 'dropped', 'refused', 'linkLost', 'linkRestored', 'reconfirmOk', 'reconfirmFail', 'wait'] as const;
type Event = typeof EVENTS[number];
const DEPTH = 5;

const folder = mkdtempSync(join(tmpdir(), 'ibkr-session-formal-'));
const lots = openRecordedJournal(join(folder, 'lots.sqlite'));
const ledger = asLotLedger(lots);
test.after(() => { lots.close(); rmSync(folder, { recursive: true, force: true }); });

let serial = 0;
async function run(sequence: readonly Event[], withGate = true) {
  const fake = createFakeScheduler();
  const standIn = createGatewayStandIn({ contracts: [AAPL], nextId: 100 + 100 * serial++ });
  const session = createPaperSession(ACCOUNT);
  standIn.gateway.onManagedAccounts(list => session.onManagedAccounts(list));
  standIn.gateway.onDisconnect(() => session.onDisconnect());
  // Reconfirmation is held until the sequence resolves it, so the state between accounts and its end is reachable.
  let settle: { ok(): void; fail(): void } | null = null;
  const supervisor = createSessionSupervisor({
    transport: { connect() {}, disconnect() {} }, expectedAccount: ACCOUNT, scheduler: fake.scheduler,
    reconfirm: () => new Promise<void>((ok, fail) => { settle = { ok: () => ok(), fail: () => fail(new Error('lookup failed')) }; }),
  });
  if (withGate) session.addBuyGate(() => supervisor.buyRefusal());
  const broker = createPaperIbkrBroker({ gateway: standIn.gateway, session, ledger, clientId: 3, baseCurrency: 'USD', protection: 'verified', clock: { now: () => fake.now(), sleep: async () => {} } });
  supervisor.start();
  const seen = { sent: 0, refused: 0, violations: [] as string[], states: new Set<SessionState>() };
  const attempt = async (label: string) => {
    const before = standIn.placed.length;
    const state = supervisor.status().state;
    seen.states.add(state);
    try { await broker.open(order, `${serial}-${label}`); } catch (error) { if (!(error instanceof NotSentError)) throw error; }
    const wrote = standIn.placed.length - before;
    if (wrote > 0) { seen.sent += wrote; if (state !== 'ready' || !session.isConfirmed()) seen.violations.push(`${label}: a buy was written while ${state}`); } else seen.refused += 1;
  };
  await attempt('start');
  for (const [index, event] of sequence.entries()) {
    if (event === 'accounts') { standIn.managedAccounts(ACCOUNT); supervisor.onManagedAccounts(ACCOUNT); }
    else if (event === 'wrongAccount') { standIn.managedAccounts('DU7654321'); supervisor.onManagedAccounts('DU7654321'); }
    else if (event === 'dropped') { standIn.disconnect(); supervisor.onDisconnected(); }
    else if (event === 'refused') { standIn.disconnect(); supervisor.onConnectFailed(); }
    else if (event === 'linkLost') supervisor.onApiError(1100);
    else if (event === 'linkRestored') supervisor.onApiError(1102);
    else if (event === 'reconfirmOk') (settle as { ok(): void } | null)?.ok();
    else if (event === 'reconfirmFail') (settle as { fail(): void } | null)?.fail();
    else fake.advance(20 * 60_000);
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
  assert.ok(total > 60000, `explored ${total} sequences`);
  // Buys do go through when the session is ready, and the unconfirmed states were all met and refused.
  assert.ok(sent > 0 && refused > sent, `${sent} buys written and ${refused} refused`);
  for (const state of ['connecting', 'restarting', 'reconfirming', 'ready', 'sign-in-required'] as const) assert.ok(reached.has(state), `state ${state} was reached`);
});

// The check can fail: with the supervisor's gate left off, the session alone confirms on the account's name, and a
// buy is written while reconfirmation is still unfinished.
test('without the supervisor gate the same events let a buy through before reconfirmation', async () => {
  const seen = await run(['accounts'], false);
  assert.match(seen.violations.join(';'), /a buy was written while reconfirming/);
});
