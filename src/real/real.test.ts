// Intent: the Real engine's goal. Real caps in their own config, refused if looser; eToro's costs
// asked before each buy, refused above a 0.5% spread or 1% total cost with London's stamp duty
// counted; each of the first 10 Real orders approved by a person on the dashboard with a single-use
// token, Origin and CSRF checks and a 10-minute expiry; five rejections in a row switch HALT on;
// stores stamped with their environment and refused by the other; one Real engine per computer;
// regular hours only. The review of this change added: order writes held unless the engine is
// started armed, approvals bound to the order's terms, and the book's loss measured from filled cost.
// eToro answers are shaped as eToro's documentation shows them for the Real account.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Script } from 'node:vm';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { etoroKey } from '../broker/adapters/etoro/venue.ts';
import { createTransport } from '../broker/adapters/etoro/transport.ts';
import { routesFor } from '../broker/adapters/etoro/routes.ts';
import { NotSentError } from '../broker/errors.ts';
import { manualClock, scriptedRequest } from '../broker/test-request.ts';
import { createEtoroBroker } from '../broker/adapters/etoro/broker.ts';
import { claimStore, claimStores, EnvironmentMismatchError } from '../environment.ts';
import { createDashboardServer } from '../loop/dashboard.ts';
import { acquireEngineLock, createRuntime, EngineLockedError, launchLockPort, recordedParts } from '../loop/runtime.ts';
import { setFeedPolicy } from '../market/feed-policy.ts';
import { openPlannerStore } from '../planner/store.ts';
import { openJournal } from '../orders/journal.ts';
import { DEFAULT_REAL_CONFIG_PATH, loadRealRiskConfig, parseRealRiskConfig } from './config.ts';
import { approvalSource, askedForDecision, boundApproval, judgeCosts, createRealGuard } from './guard.ts';
import { livePlanGate } from './session-plan.ts';
import type { SessionPlan } from '../planner/schema.ts';
import { openRealStore } from './store.ts';
import { createRiskEngine } from '../risk/engine.ts';
import { openRiskStore } from '../risk/store.ts';
import { inputs } from '../risk/test-inputs.ts';
import { LONDON_OPEN, PENCE_RATE, VOD, journalOwned, openRealService, type StubState } from './test-service.ts';
import type { ClosedPosition } from '../broker/adapter.ts';
import { buildRecordedBars } from '../loop/test-fixtures.ts';
import { saveScheduleConfig } from '../schedule/config.ts';

// A guard answers a refusal as its reason and a pass as null or the approval's deadline.
function refused(result: string | { approvedUntil: number } | null): string {
  assert.equal(typeof result, 'string', 'the guard refused');
  return result as string;
}

function scratch(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-real-'));
  const open: { close(): void }[] = [];
  t.after(() => {
    for (const item of open.reverse()) { try { item.close(); } catch { /* already closed */ } }
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const keep = <T extends { close(): void }>(item: T) => { open.push(item); return item; };
  return { dir, keep };
}

const COMMITTED = JSON.parse(readFileSync(DEFAULT_REAL_CONFIG_PATH, 'utf8'));

test('Spec Real config: the committed caps are the goal\'s numbers', () => {
  const { risk, real } = loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH);
  assert.deepEqual({ maxOrderCents: real.maxOrderCents, maxOpenCents: real.maxOpenCents, dayLossPauseCents: real.dayLossPauseCents, maxPositions: risk.maxPositions, drawdownHaltPct: risk.drawdownHaltPct,
    approvalsRequired: real.approvalsRequired, approvalExpiryMinutes: real.approvalExpiryMinutes, maxSpreadPct: real.maxSpreadPct, maxTotalCostPct: real.maxTotalCostPct, rejectionsToHalt: real.rejectionsToHalt },
  { maxOrderCents: 5000, maxOpenCents: 25000, dayLossPauseCents: 2500, maxPositions: 3, drawdownHaltPct: 10,
    approvalsRequired: 10, approvalExpiryMinutes: 10, maxSpreadPct: 0.5, maxTotalCostPct: 1, rejectionsToHalt: 5 });
});

test('Spec Real config: a Real config looser than the goal\'s caps, or with a field it does not know, is refused', () => {
  const looser: [string, (config: any) => void][] = [
    ['an order over US$50', config => { config.real.maxOrderCents = 5001; }],
    ['open over US$250', config => { config.real.maxOpenCents = 25001; }],
    ['a day loss over US$25', config => { config.real.dayLossPauseCents = 2501; }],
    ['fewer than 10 approvals', config => { config.real.approvalsRequired = 9; }],
    ['approvals open over 10 minutes', config => { config.real.approvalExpiryMinutes = 11; }],
    ['a spread over 0.5%', config => { config.real.maxSpreadPct = 0.51; }],
    ['costs over 1%', config => { config.real.maxTotalCostPct = 1.01; }],
    ['more than 5 rejections', config => { config.real.rejectionsToHalt = 6; }],
    ['4 positions', config => { config.maxPositions = 4; }],
    ['an 11% halt', config => { config.drawdownHaltPct = 11; }],
    ['an unknown Real field', config => { config.real.maxOrderUsd = 50; }],
    ['no Real block', config => { delete config.real; }],
  ];
  for (const [name, loosen] of looser) {
    const config = structuredClone(COMMITTED);
    loosen(config);
    assert.throws(() => parseRealRiskConfig(config), Error, name);
  }
});

// The buy's cost is US$40.00 (4,000 cents) in every case: 1 basis point of it is 0.4 cents.
const LIMITS = { maxSpreadPct: 0.5, maxTotalCostPct: 1 };
const TAX = { uk: 50, us: 0 };
const usd = (kind: string, amount: number) => ({ kind, amount, currency: 'USD' });

test('Spec costs check: a buy is refused above a 0.5% spread or 1% total cost, London stamp duty counted', () => {
  // US$0.18 spread and US$0.02 markup: 50 bps, at the limit.
  assert.deepEqual(judgeCosts({ charges: [usd('marketSpread', 0.18), usd('markup', 0.02)] }, 'AAPL', 4000, LIMITS, TAX), { ok: true, spreadBps: 50, totalBps: 50, reason: null });
  // US$0.21 of spread: 53 bps, over.
  const wide = judgeCosts({ charges: [usd('marketSpread', 0.21)] }, 'AAPL', 4000, LIMITS, TAX);
  assert.equal(wide.ok, false);
  assert.equal(wide.spreadBps, 53);
  // London, US$0.10 spread and no stamp duty listed: 25 bps plus the law's 50 bps = 75 bps.
  assert.deepEqual(judgeCosts({ charges: [usd('marketSpread', 0.10)] }, 'VOD.L', 4000, LIMITS, TAX), { ok: true, spreadBps: 25, totalBps: 75, reason: null });
  // London, US$0.20 spread and a US$0.02 fee: 50 + 5 + 50 = 105 bps, over 1%.
  const dear = judgeCosts({ charges: [usd('marketSpread', 0.20), usd('transactionFee', 0.02)] }, 'VOD.L', 4000, LIMITS, TAX);
  assert.deepEqual([dear.ok, dear.spreadBps, dear.totalBps], [false, 50, 105]);
  // London with eToro's own stamp duty line of US$0.20: counted once, 25 + 50 = 75 bps.
  assert.equal(judgeCosts({ charges: [usd('marketSpread', 0.10), usd('sdrt', 0.20)] }, 'VOD.L', 4000, LIMITS, TAX).totalBps, 75);
  // A charge in pounds cannot be compared with a dollar cost.
  assert.equal(judgeCosts({ charges: [{ kind: 'marketSpread', amount: 0.05, currency: 'GBP' }] }, 'VOD.L', 4000, LIMITS, TAX).ok, false);
  // An answer naming no spread leaves the spread unmeasured: refused, never read as no spread.
  assert.deepEqual(judgeCosts({ charges: [usd('transactionFee', 0.01)] }, 'AAPL', 4000, LIMITS, TAX).ok, false);
  assert.deepEqual(judgeCosts({ charges: [] }, 'AAPL', 4000, LIMITS, TAX).ok, false);
  // eToro quotes its markup apart from the market spread, so a markup alone measures no spread.
  assert.match(judgeCosts({ charges: [usd('markup', 0.02)] }, 'AAPL', 4000, LIMITS, TAX).reason!, /names no market spread/);
  // A London answer whose stamp duty line says US$0 still counts the law's 50 bps: 25 + 50 = 75.
  assert.equal(judgeCosts({ charges: [usd('marketSpread', 0.10), usd('sdrt', 0)] }, 'VOD.L', 4000, LIMITS, TAX).totalBps, 75);
});

const BUY = { kind: 'buy' as const, symbol: 'AAPL', instrument: etoroKey(1001), costCents: 4_000, units: 0.1677, limitRate: 238.5, decision: 'every-check' };
const BUY_TARGET = { kind: 'buy' as const, instrument: BUY.instrument };
const fits = () => null;
const AT = new Date('2026-12-04T15:00:00Z');
const later = (ms: number) => new Date(AT.getTime() + ms);

// Rule (VISION.md): an approval covers only the decision that asked for it. A strategy's buy is its own
// decision: at the same fire and terms, another strategy's buy or a plan-only buy cannot spend its approval.
test('Spec approvals: a buy approved for one strategy is not the approval of another strategy or of a plan-only buy', t => {
  const { dir, keep } = scratch(t);
  const store = keep(openRealStore(join(dir, 'real.sqlite')));
  const fire = 'fire 2026-12-04T11:00:00.000Z';
  const asked = store.request(AT, 600_000, { ...BUY, decision: approvalSource(fire, 'breakout-20@1') })!;
  assert.equal(store.decide(later(1000), asked.approval.id, asked.token, true, 'dashboard').ok, true);
  const open = store.openFor(later(2000), BUY_TARGET);
  assert.equal(boundApproval(open, approvalSource(fire, 'breakout-20@1'))?.id, asked.approval.id);
  assert.equal(boundApproval(open, approvalSource(fire, 'breakout-20@2')), null);
  assert.equal(boundApproval(open, approvalSource(fire, null)), null);
  assert.equal(boundApproval(open, approvalSource('fire 2026-12-04T15:00:00.000Z', 'breakout-20@1')), null);
  // A resumed fire is admitted on the schedule's decision whoever asked; its buy then checks the source.
  assert.equal(askedForDecision(open, fire)?.id, asked.approval.id);
  assert.equal(askedForDecision(open, 'fire 2026-12-04T15:00:00.000Z'), null);
  assert.equal(askedForDecision(open, 'fire 2026-12-04T11:00:00'), null);
  assert.equal(askedForDecision(null, fire), null);
});

test('Spec approvals: a request\'s token answers it once, and a wrong token or an expired request is refused', t => {
  const { dir, keep } = scratch(t);
  const store = keep(openRealStore(join(dir, 'real.sqlite')));
  const opened = store.request(AT, 600_000, BUY)!;
  assert.match(opened.token, /^[0-9a-f]{64}$/);
  // One open request a stock.
  assert.equal(store.request(AT, 600_000, BUY), null);
  assert.deepEqual(store.decide(later(1000), opened.approval.id, 'a'.repeat(64), true, 'dashboard'), { ok: false, reason: 'Unknown approval request' });
  assert.equal(store.decide(later(2000), opened.approval.id, opened.token, true, 'dashboard').ok, true);
  assert.deepEqual(store.decide(later(3000), opened.approval.id, opened.token, true, 'dashboard'), { ok: false, reason: 'The request is approved' });
  // Used once by the buy it approved, then gone.
  assert.equal(store.useApproved(later(4000), BUY_TARGET, fits)?.approval.state, 'used');
  assert.equal(store.useApproved(later(5000), BUY_TARGET, fits), null);
  // A request not answered within 10 minutes expires, and its token no longer answers it.
  const second = store.request(later(6000), 600_000, BUY)!;
  assert.deepEqual(store.decide(later(6000 + 600_000), second.approval.id, second.token, true, 'dashboard'), { ok: false, reason: 'The request is expired' });
  // The store keeps no token, only its hash.
  const db = new DatabaseSync(join(dir, 'real.sqlite'), { readOnly: true });
  try { assert.equal(JSON.stringify(db.prepare('SELECT * FROM approvals').all()).includes(opened.token), false); } finally { db.close(); }
});

test('Spec approvals and costs: while approvals are needed a buy goes only on its approval, at no more than the approved cost, and its costs are kept', async t => {
  const { dir, keep } = scratch(t);
  const store = keep(openRealStore(join(dir, 'real.sqlite')));
  const journal = keep(openJournal(join(dir, 'orders.sqlite'), () => AT));
  const { real } = loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH);
  let now = AT;
  const guard = createRealGuard({ limits: real, buyTaxBps: TAX, store, journal, now: () => now, ordersArmed: true,
    broker: { quoteCosts: async () => ({ charges: [usd('marketSpread', 0.08)] }) } });
  const order = { symbol: 'AAPL', instrument: BUY.instrument, units: 0.1677, limitRate: 238.5, stopLossRate: 220, takeProfitRate: 260 };
  assert.equal(guard.approvalsNeeded(), true);
  assert.match(refused(await guard.beforeSend(order, 4_000)), /needs a person's approval/);
  const approve = () => { const made = store.request(now, 600_000, BUY)!; store.decide(now, made.approval.id, made.token, true, 'dashboard'); return made; };
  // The order sent must be no larger than the one approved, in cost, units and limit; each change
  // uses the approval up, marked changed, and a fresh one is needed.
  assert.match(refused(await guard.beforeSend(order, 4_001, approve().approval.id)), /over the US\$40.00 approved; it needs a fresh approval/);
  assert.match(refused(await guard.beforeSend({ ...order, units: 0.1678 }, 4_000, approve().approval.id)), /more than the 0.1677 approved/);
  const changed = approve();
  assert.match(refused(await guard.beforeSend({ ...order, limitRate: 238.51 }, 4_000, changed.approval.id)), /above the 238.5 approved/);
  assert.equal(store.recent().find(item => item.id === changed.approval.id)?.state, 'changed');
  // A buy within its approval goes, with the approval's deadline for the write to come before.
  assert.deepEqual(await guard.beforeSend({ ...order, units: 0.1676 }, 3_990, approve().approval.id), { approvedUntil: AT.getTime() + 600_000 });
  assert.equal(store.useApproved(now, BUY_TARGET, fits), null);
  const kept = store.costQuotes();
  assert.equal(kept.length, 5);
  assert.deepEqual([kept[0].spreadBps, kept[0].verdict], [21, 'within limits']);
  // A close's approval names its position, and goes to that position alone.
  assert.match(refused(await guard.beforeClose({ positionId: 3_384_520_391, instrument: BUY.instrument })), /needs a person's approval/);
  const close = store.request(now, 600_000, { kind: 'close', symbol: 'AAPL', instrument: BUY.instrument, positionId: 3_384_520_391, costCents: 4_100, units: null })!;
  store.decide(now, close.approval.id, close.token, true, 'dashboard');
  assert.match(refused(await guard.beforeClose({ positionId: 3_384_520_392, instrument: BUY.instrument })), /needs a person's approval/);
  assert.deepEqual(await guard.beforeClose({ positionId: 3_384_520_391, instrument: BUY.instrument }), { approvedUntil: AT.getTime() + 600_000 });
});

test('Spec order writes: a Real engine not started armed refuses every order in its guard and its transport, and still reads', async t => {
  const { dir, keep } = scratch(t);
  const store = keep(openRealStore(join(dir, 'real.sqlite')));
  const journal = keep(openJournal(join(dir, 'orders.sqlite'), () => AT));
  const { real } = loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH);
  let asked = 0;
  const guard = createRealGuard({ limits: real, buyTaxBps: TAX, store, journal, now: () => AT, ordersArmed: false,
    broker: { quoteCosts: async () => { asked++; return { charges: [usd('marketSpread', 0.08)] }; } } });
  const order = { symbol: 'AAPL', instrument: BUY.instrument, units: 0.1677, limitRate: 238.5, stopLossRate: 220, takeProfitRate: 260 };
  assert.match(refused(await guard.beforeSend(order, 4_000)), /not armed/);
  assert.match(refused(await guard.beforeClose({ positionId: 3_384_520_391, instrument: BUY.instrument })), /not armed/);
  assert.equal(asked, 0);
  // The transport refuses each Real order write before it is sent unless armed; reads go out.
  const credentials = { app: 'example-public-key', user: 'example-private-key' };
  const routes = routesFor('real');
  const writes = [routes.open(), routes.cancel(13_902_598), routes.close(3_384_520_391), routes.editPosition(3_384_520_391)];
  for (const armed of [false, true]) {
    const { request, sent } = scriptedRequest(() => ({ status: 200, body: '{}' }));
    const send = createTransport({ request, environment: 'real', realOrdersArmed: armed });
    for (const write of writes) {
      const outcome = await send({ ...write, credentials, requestId: '9558c3ac-554e-4474-a30d-179c8131c3a9', body: write.method === 'DELETE' ? undefined : {} }).then(() => 'sent', error => error);
      if (armed) assert.equal(outcome, 'sent', `armed ${write.method} ${write.path}`);
      else assert.ok(outcome instanceof NotSentError && /not armed/.test(outcome.message), `unarmed ${write.method} ${write.path}: ${outcome}`);
    }
    await send({ ...routes.portfolio(), credentials, requestId: '9558c3ac-554e-4474-a30d-179c8131c3aa' });
    assert.deepEqual(sent.map(item => `${item.method} ${item.url.pathname}`), [...(armed ? writes.map(write => `${write.method} ${write.path}`) : []), 'GET /api/v1/trading/info/real/pnl']);
  }
});

test('Spec rejections: five buys eToro rejected in a row switch HALT on; four do not', async t => {
  for (const rejected of [4, 5]) {
    const { dir, keep } = scratch(t);
    const state: StubState = { nowMs: LONDON_OPEN, positions: [], touched: [], cancelled: [] };
    const { journal, build } = openRealService(dir, keep, state);
    for (let i = 0; i < rejected; i++) {
      await journal.submitOpen({ open: async () => ({ orderId: 13_902_600 + i }) }, { symbol: 'VOD.L', instrument: etoroKey(7078 + i), units: 10, limitRate: 68.2, stopLossRate: 64, takeProfitRate: 74 });
    }
    await journal.reconcile({
      lookupOpen: async () => ({ state: 'rejected', executed: false }),
      lookupClose: async () => ({ state: 'pending' }),
      portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [] }),
      closedPositions: async () => [],
    });
    const service = build();
    try {
      await service.tick();
      assert.equal(service.getState().killSwitch.on, rejected === 5, `${rejected} rejections`);
      assert.equal(service.getState().real?.rejectionStreak, rejected);
      if (rejected === 5) assert.match(JSON.stringify(service.getState().killSwitch), /5 orders rejected by eToro in a row/);
    } finally {
      await service.stop();
    }
  }
});

// The dashboard's approval answer, as its page sends it, with each check broken in turn.
function post(port: number, path: string, headers: Record<string, string>, body: unknown): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'POST', headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', ...headers } }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

test('Spec approvals: the dashboard takes an answer only from its own page, with its CSRF token, its Origin and the request\'s token', async t => {
  const decided: unknown[] = [];
  const controller = {
    getState: () => ({ ok: true }) as never, setKillSwitch() {}, setFlatten() {}, tick: async () => {},
    decideApproval: (id: number, token: string, approve: boolean, by: string) => {
      decided.push({ id, token, approve, by });
      return decided.length === 1 ? { ok: true as const } : { ok: false as const, reason: 'The request is approved' };
    },
  };
  const dashboard = createDashboardServer(controller as never, { environment: 'real' });
  const { port } = await dashboard.listen(0);
  t.after(() => dashboard.close());
  const page = await fetch(`http://127.0.0.1:${port}/`).then(res => res.text());
  const csrf = /const CSRF_TOKEN = "([0-9a-f]+)"/.exec(page)![1];
  const origin = `http://127.0.0.1:${port}`;
  const answer = { id: 7, token: 'b'.repeat(64), approve: true };
  assert.equal((await post(port, '/api/approvals', { origin }, answer)).status, 403, 'no CSRF token');
  assert.equal((await post(port, '/api/approvals', { 'x-csrf-token': csrf }, answer)).status, 403, 'no Origin');
  assert.equal((await post(port, '/api/approvals', { 'x-csrf-token': csrf, origin: 'http://localhost:3001' }, answer)).status, 403, 'another Origin');
  // The other routes let a portless 127.0.0.1 page through; approvals take only this page's own port.
  assert.equal((await post(port, '/api/approvals', { 'x-csrf-token': csrf, origin: 'http://127.0.0.1' }, answer)).status, 403, 'no port');
  assert.equal((await post(port, '/api/approvals', { 'x-csrf-token': csrf, origin: `http://127.0.0.1:${port + 1}` }, answer)).status, 403, 'another port');
  assert.equal((await post(port, '/api/approvals', { 'x-csrf-token': csrf, origin }, { id: 7, approve: true })).status, 400, 'no token');
  assert.deepEqual(decided, []);
  assert.equal((await post(port, '/api/approvals', { 'x-csrf-token': csrf, origin }, answer)).status, 200);
  const second = await post(port, '/api/approvals', { 'x-csrf-token': csrf, origin }, answer);
  assert.deepEqual([second.status, second.body.error], [409, 'The request is approved']);
  assert.deepEqual(decided[0], { ...answer, by: 'dashboard' });
  assert.match(page, /Real/);
});

// A Real lock port held for the whole check, as an engine holds it, so a start that wrongly takes the
// live path on it stops at the lock, before it reads any key or reaches eToro. Answers false when
// another program already holds the port, read as the engine's own lock reads it (EADDRINUSE, or EACCES
// on Windows); any other bind error fails the check, since it is the check's setup that is broken.
async function holdPort(t: { after(fn: () => Promise<void>): void }, port: number): Promise<boolean> {
  const server = createServer(socket => socket.destroy());
  const held = await new Promise<boolean>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE' || error.code === 'EACCES') resolve(false);
      else reject(error);
    });
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => resolve(true));
  });
  t.after(() => new Promise<void>(resolve => { if (server.listening) server.close(() => resolve()); else resolve(); }));
  return held;
}

// npm start's own script run until it exits and its output is read whole, for a start that is to be
// refused. One that wrongly starts is stopped after 20 seconds, and killed outright 5 seconds later if
// it is still finishing its work, so the check fails instead of waiting forever.
async function startToExit(args: string[]): Promise<{ code: number | null; out: string }> {
  const child = spawn(process.execPath, ['scripts/start.ts', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { out += chunk; });
  const closed = once(child, 'close') as Promise<[number | null]>;
  let hard: ReturnType<typeof setTimeout> | undefined;
  const stopLate = setTimeout(() => {
    child.kill('SIGTERM');
    hard = setTimeout(() => child.kill('SIGKILL'), 5_000);
  }, 20_000);
  try {
    const [code] = await closed;
    return { code, out };
  } finally {
    clearTimeout(stopLate);
    clearTimeout(hard);
  }
}

// A risk config path that names nothing. A Real start reads its risk config after it takes its locks
// and before it reads any key, so a start that got past a lock it should have stopped at stops there.
function missingRiskConfig(dir: string): string {
  return join(dir, 'risk-real-missing.json');
}

test('Spec recorded runs: a fixtures path given empty is refused before anything starts, in the runtime and in npm start', async t => {
  const { dir } = scratch(t);
  const machineLockPort = await leasedLockPort(t);
  await holdPort(t, machineLockPort);
  for (const fixturesPath of ['', '  ']) {
    await assert.rejects(createRuntime({ environment: 'real', dataDir: join(dir, 'data-real'), machineLockPort, fixturesPath, log: () => {}, armRealOrders: true,
      riskConfigPath: missingRiskConfig(dir), plannerConfigPath: 'config/planner.json', llmConfigPath: 'config/llm.json' }), /--fixtures needs the path of a recorded answers file/);
    assert.equal(existsSync(join(dir, 'data-real')), false, JSON.stringify(fixturesPath));
  }
  // npm start as a person types it, and again with the held port as its lock port. Should either start
  // go on, the missing risk config stops it before any key.
  for (const [name, lockPort] of [['cli-real', []], ['cli-real-held-port', ['--real-lock-port', String(machineLockPort)]]] as const) {
    const { code, out } = await startToExit(['--env', 'real', '--arm-real-orders', '--port', '0', '--data', join(dir, name), '--fixtures', '',
      '--risk-config', missingRiskConfig(dir), ...lockPort]);
    assert.notEqual(code, 0, out);
    assert.match(out, /--fixtures needs the path of a recorded answers file/, name);
    assert.equal(existsSync(join(dir, name)), false, name);
  }
});

// The page is one template literal, so an escape written for the browser's script can be eaten on
// the server; a script that does not parse leaves HALT, Flatten and the approvals unbound.
test('Spec dashboard: the served page script parses on Demo and on Real', async t => {
  for (const environment of ['demo', 'real'] as const) {
    const dashboard = createDashboardServer({ getState: () => ({}) } as never, { environment });
    const { port } = await dashboard.listen(0);
    t.after(() => dashboard.close());
    const page = await fetch(`http://127.0.0.1:${port}/`).then(res => res.text());
    const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]);
    assert.equal(scripts.length, 1, environment);
    assert.doesNotThrow(() => new Script(scripts[0]), environment);
  }
});

test('Spec stores: a Real engine stamps its stores, refuses a Demo store, and a Demo engine refuses a Real store and writes nothing to its own', t => {
  const { dir } = scratch(t);
  const demoFile = join(dir, 'demo-orders.sqlite');
  const demo = new DatabaseSync(demoFile);
  demo.exec('CREATE TABLE intents (id TEXT PRIMARY KEY)');
  demo.close();
  const before = readFileSync(demoFile);
  claimStore(demoFile, 'demo');
  assert.deepEqual(readFileSync(demoFile), before);
  assert.throws(() => claimStore(demoFile, 'real'), EnvironmentMismatchError);
  assert.deepEqual(readFileSync(demoFile), before);
  const realFile = join(dir, 'real-orders.sqlite');
  claimStore(realFile, 'real');
  claimStore(realFile, 'real');
  assert.throws(() => claimStore(realFile, 'demo'), /belongs to a Real engine/);
  // A Demo engine whose store does not exist yet leaves it for the store to create.
  claimStore(join(dir, 'new.sqlite'), 'demo');
  assert.equal(existsSync(join(dir, 'new.sqlite')), false);
  // A recorded Real run's stores are stamped apart from a live Real engine's, and each refuses the other.
  const recorded = join(dir, 'recorded.sqlite');
  claimStore(recorded, 'real-recorded');
  assert.throws(() => claimStore(recorded, 'real'), /belongs to a recorded Real engine/);
  assert.throws(() => claimStore(realFile, 'real-recorded'), /belongs to a Real engine/);
});

test('Spec stores: a folder with one store of another engine is refused whole, with nothing stamped', t => {
  const { dir } = scratch(t);
  const files = ['orders.sqlite', 'risk.sqlite', 'real.sqlite'].map(name => join(dir, name));
  for (const file of files.slice(0, 2)) { const db = new DatabaseSync(file); db.exec('CREATE TABLE t (x)'); db.close(); }
  claimStore(files[2], 'real');
  const before = files.map(file => readFileSync(file));
  // Two Demo stores and one Real one: a Real engine refuses the folder before stamping new.sqlite or
  // anything else, and a Demo engine refuses it too.
  assert.throws(() => claimStores([join(dir, 'new.sqlite'), ...files], 'real'), EnvironmentMismatchError);
  assert.throws(() => claimStores([join(dir, 'new.sqlite'), ...files], 'demo'), EnvironmentMismatchError);
  assert.deepEqual(files.map(file => readFileSync(file)), before);
  assert.equal(existsSync(join(dir, 'new.sqlite')), false);
});

// The computer's one Real lock port, as docs/operator-reference.md's Real engine section names it to the people who
// run an engine, typed here rather than read from the code so a change to it fails these checks.
const DOCUMENTED_LOCK_PORT = 47301;

// A port the system finds free on loopback at this moment, for leasedLockPort to lease.
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise(resolve => server.close(resolve));
  return port;
}

// A Real lock port leased to one check for every engine it starts on it; every Real lock port these
// checks name comes from here. Each engine needs the port free to bind it, so before the first one
// binds and between one engine and the next, another run of these checks could be handed the same
// port. A lease file, created only where none exists and removed when the check ends, keeps every run
// that takes one off a port another run holds. A run that is killed leaves its lease file behind, and
// later runs pass that port over. The computer's own Real lock port is never leased, though the system
// may offer it while it is free: a live Real engine, or the check below that holds it, could take it
// before the leased engine binds. Programs that take no lease are kept off only by the system's choice
// of ports.
async function leasedLockPort(t: { after(fn: () => void): void }): Promise<number> {
  for (let tries = 0; tries < 20; tries++) {
    const port = await freePort();
    if (port === DOCUMENTED_LOCK_PORT) continue;
    const lease = join(tmpdir(), `agent-trader-real-lock-port-${port}.lease`);
    try {
      writeFileSync(lease, '', { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    t.after(() => rmSync(lease, { force: true }));
    return port;
  }
  throw new Error('No free port without a lease in 20 tries');
}

test('Spec engines: a second Real engine on one computer is refused, and a Real engine refuses a Demo data folder', async t => {
  const { dir } = scratch(t);
  const fixturesPath = join(dir, 'fixtures.json');
  writeFileSync(fixturesPath, JSON.stringify({ now: '2026-12-07T10:00:00.000Z', portfolio: { cashCents: 25_000, heldOrders: [], positions: [] } }));
  const machineLockPort = await leasedLockPort(t);
  const options = (data: string, environment: 'demo' | 'real') => ({ environment, dataDir: join(dir, data), machineLockPort, fixturesPath, log: () => {},
    riskConfigPath: environment === 'real' ? DEFAULT_REAL_CONFIG_PATH : 'config/risk.json', plannerConfigPath: 'config/planner.json', llmConfigPath: 'config/llm.json' });
  const first = await createRuntime(options('data-real', 'real'));
  try {
    assert.equal(first.environment, 'real');
    await assert.rejects(createRuntime(options('data-real-2', 'real')), (error: unknown) => error instanceof EngineLockedError && /A Real engine already runs/.test(error.message));
    // A Demo engine beside it runs, on its own folder.
    const demo = await createRuntime(options('data', 'demo'));
    await demo.close();
  } finally {
    await first.close();
  }
  await assert.rejects(createRuntime(options('data-real', 'demo')), EnvironmentMismatchError);
  // A recorded run's folder is stamped as recorded, so a live Real engine would refuse it.
  assert.throws(() => claimStore(join(dir, 'data-real', 'orders.sqlite'), 'real'), /belongs to a recorded Real engine/);
  // And the Demo folder is Demo's.
  await assert.rejects(createRuntime(options('data', 'real')), EnvironmentMismatchError);
});

// A schedule file in the folder that decides on every 30-second check, the choice the Schedule screen calls Every 30-second check.
function everyCheckSchedule(dir: string) {
  const path = join(dir, 'schedule-every-check.json');
  writeFileSync(path, JSON.stringify({ mode: 'every-check' }));
  return path;
}

// A US session on recorded answers in which the plan permits an AAPL buy at US$205 a share.
function recordedAaplSession(nowIso: string) {
  return {
    now: nowIso,
    portfolio: { cashCents: 1_000_000, heldOrders: [], positions: [] },
    eligibility: { AAPL: { symbol: 'AAPL', instrumentId: 1001, canOpen: true, canClose: true, allowOpenPosition: true, allowEntryOrders: true, fractionalUnits: true,
      maxUnits: 1000, minimumCents: 1000, allowedOrderQuantityType: 'All', unitsQuantityType: 'Fractional' } },
    search: { AAPL: [{ instrumentId: 1001, symbol: 'AAPL', displayName: 'Apple Inc', exchangeId: 4, isCurrentlyTradable: true, currentRate: 205 }] },
    rates: { '1001': { instrumentId: 1001, ask: 205, bid: 204.9, lastExecution: 205, date: new Date(Date.parse(nowIso) - 5_000).toISOString() } },
    candles: { '1001': {
      OneDay: [{ instrumentId: 1001, fromDate: `${nowIso.slice(0, 10)}T00:00:00.000Z`, open: 203, high: 206, low: 202, close: 205, volume: 100_000 },
        { instrumentId: 1001, fromDate: '2026-12-04T00:00:00.000Z', open: 198, high: 202, low: 197, close: 200, volume: 100_000 }],
      FiveMinutes: buildRecordedBars(Date.parse(nowIso), 20, 5 * 60_000, 205) } },
    news: { AAPL: [] },
    filings: { AAPL: [] },
    jevNews: { ticker: 'none', tickerForward: 'none', tickerReversed: 'none', tickerAgreed: true, material: 0.1, direction: 'neutral', contradicts: 0, promo: 0, escalate: 0, model: 'jev-latest', inputTokens: 50, outputTokens: 5, costMicros: 2 },
    jevChart: { entryMatch: 0.9, invalidated: 0.05, model: 'jev-latest', inputTokens: 80, outputTokens: 5, costMicros: 3 },
    plan: { version: 'tradingagents-v0.7.1', date: nowIso.slice(0, 10), generatedAt: nowIso, mode: 'jev-only', marketView: 'Recorded Real approval test', noTradeReasons: [],
      stocks: { AAPL: { symbol: 'AAPL', rating: 'Buy', conviction: 1, thesis: 'Breakout', entryCondition: 'breakout_above_prior_high', invalidation: 'Below 200', positionSharePct: 25 } },
      ratings: { AAPL: 'Buy' }, usage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0, calls: 0 } },
    // eToro's costs answer for the buy: a US$0.06 spread.
    costs: { AAPL: { instrumentId: 1001, costs: [{ costType: 'marketSpread', value: 0.06, currency: 'USD' }, { costType: 'markup', value: 0, currency: 'USD' }] } },
  };
}

function approvedRecordedPlan(draft: ReturnType<typeof recordedAaplSession>['plan']): SessionPlan {
  return { ...draft, market: 'us', trigger: 'scheduled', generatedAt: '2026-12-07T14:05:00.000Z', mode: 'providers',
    liveCodexDraft: '23aae214-13cf-406e-ba18-5ba99cb053a5' } as SessionPlan;
}

function approveFixturePlan(plans: ReturnType<typeof openPlannerStore>, real: ReturnType<typeof openRealStore>, draft: SessionPlan) {
  plans.savePlan(draft);
  const gate = livePlanGate(plans, real, () => new Date('2026-12-07T14:20:00.000Z'));
  assert.equal(gate.approve('us', gate.review('us')!.review.id), true);
}

function seedRecordedApproval(dir: string, draft: ReturnType<typeof recordedAaplSession>['plan']) {
  const paths = [join(dir, 'planner.sqlite'), join(dir, 'real.sqlite')] as const;
  mkdirSync(dir, { recursive: true });
  claimStores(paths, 'real-recorded');
  const plans = openPlannerStore(paths[0]);
  const real = openRealStore(paths[1]);
  try { approveFixturePlan(plans, real, approvedRecordedPlan(draft)); }
  finally { plans.close(); real.close(); }
}

// VISION.md keeps the approved Codex buy lane separate from the licensed-feed planner.
test('Spec approvals: a Real engine asks before its first buy under a recorded Tiingo policy, then sends once within the caps', async t => {
  const { dir } = scratch(t);
  const fixturesPath = join(dir, 'fixtures.json');
  writeFileSync(fixturesPath, JSON.stringify(recordedAaplSession('2026-12-07T14:45:00.000Z')));
  seedRecordedApproval(join(dir, 'data-real'), recordedAaplSession('2026-12-07T14:45:00.000Z').plan);
  setFeedPolicy(join(dir, 'data-real'), 'tiingo');
  const plannerConfigPath = 'config/planner.json';
  // A person may choose to decide on every check; the approval of a buy a cron fire decided has its own check below.
  const scheduleConfigPath = everyCheckSchedule(dir);
  const runtime = await createRuntime({ environment: 'real', dataDir: join(dir, 'data-real'), machineLockPort: await leasedLockPort(t), fixturesPath, log: () => {},
    riskConfigPath: DEFAULT_REAL_CONFIG_PATH, plannerConfigPath, llmConfigPath: 'config/llm.json', scheduleConfigPath, armRealOrders: true });
  try {
    const { service } = runtime;
    await service.tick();
    assert.equal(service.getState().aiPausedFor, null);
    const waiting = service.getState().real!;
    assert.equal(waiting.approvalsLeft, 10);
    assert.equal(waiting.approvals.length, 1);
    const [request] = waiting.approvals;
    assert.deepEqual([request.symbol, request.state], ['AAPL', 'waiting']);
    assert.ok(request.costCents <= 5_000, `asked for US$${request.costCents / 100}`);
    assert.equal(service.getState().orders.recentIntents.length, 0);
    // A second tick asks nothing new and sends nothing.
    await service.tick();
    assert.equal(service.getState().real!.approvals.length, 1);
    assert.equal(service.getState().orders.recentIntents.length, 0);
    assert.deepEqual(service.decideApproval(request.id, request.token!, true, 'dashboard'), { ok: true });
    assert.equal(service.decideApproval(request.id, request.token!, true, 'dashboard').ok, false);
    // The next tick runs every gate and the costs check again and sends the buy.
    await service.tick();
    const after = service.getState();
    const opens = after.orders.recentIntents.filter(intent => intent.kind === 'open');
    assert.equal(opens.length, 1);
    assert.equal(after.real!.approvalsLeft, 9);
    assert.equal(after.real!.recentApprovals[0].state, 'used');
    assert.equal(after.real!.costQuotes[0].verdict, 'within limits');
  } finally {
    await runtime.close();
  }
});
// Intent: the captain's answer that the decision schedule is twice a day by default and the user's to
// change, while the Demo keeps the cadence it already had. Twice a day is 11:00 and 15:00 on weekdays
// in each market's own time.
const TWICE_DAILY = { mode: 'cron', cron: '0 11,15 * * 1-5', timeZone: 'market' };
const EVERY_CHECK = { mode: 'every-check' };

test('Spec schedule: launched with no schedule file named, a Real engine decides twice a day and a Demo engine on every check, from npm start too', async t => {
  const { dir } = scratch(t);
  const fixturesPath = join(dir, 'fixtures.json');
  writeFileSync(fixturesPath, JSON.stringify(recordedAaplSession('2026-12-07T14:45:00.000Z')));
  const machineLockPort = await leasedLockPort(t);
  const launch = (environment: 'demo' | 'real', data: string) => createRuntime({ environment, dataDir: join(dir, data), machineLockPort, fixturesPath, log: () => {},
    riskConfigPath: environment === 'real' ? DEFAULT_REAL_CONFIG_PATH : 'config/risk.json', plannerConfigPath: 'config/planner.json', llmConfigPath: 'config/llm.json' });
  for (const [environment, expected] of [['real', TWICE_DAILY], ['demo', EVERY_CHECK]] as const) {
    const runtime = await launch(environment, `data-${environment}`);
    try {
      assert.deepEqual(runtime.service.getState().schedule.config, expected, environment);
    } finally {
      await runtime.close();
    }
  }
  const started = await startScript(t, ['--env', 'real', '--port', '0', '--data', join(dir, 'data-script'), '--fixtures', fixturesPath, '--real-lock-port', String(machineLockPort)]);
  try {
    assert.deepEqual((await started.state()).schedule.config, TWICE_DAILY);
  } finally {
    await started.stop();
  }
});

test('Spec schedule: a schedule saved for the Real engine applies when it starts again, and the Demo file and engine stay as they were', async t => {
  const { dir } = scratch(t);
  const fixturesPath = join(dir, 'fixtures.json');
  writeFileSync(fixturesPath, JSON.stringify(recordedAaplSession('2026-12-07T14:45:00.000Z')));
  mkdirSync(join(dir, 'config'));
  const realFile = join(dir, 'config', 'schedule-real.json');
  const demoFile = join(dir, 'config', 'schedule.json');
  copyFileSync('config/schedule-real.json', realFile);
  copyFileSync('config/schedule.json', demoFile);
  const demoBefore = readFileSync(demoFile, 'utf8');
  const machineLockPort = await leasedLockPort(t);
  const launch = (environment: 'demo' | 'real', scheduleConfigPath: string) => createRuntime({ environment, dataDir: join(dir, `data-${environment}`), machineLockPort, fixturesPath,
    log: () => {}, riskConfigPath: environment === 'real' ? DEFAULT_REAL_CONFIG_PATH : 'config/risk.json', plannerConfigPath: 'config/planner.json', llmConfigPath: 'config/llm.json', scheduleConfigPath });
  const custom = { mode: 'cron', cron: '30 14 * * 1-5', timeZone: 'market' };
  const first = await launch('real', realFile);
  try {
    assert.deepEqual(first.service.getState().schedule.config, TWICE_DAILY);
    // The save the Real app's Schedule screen makes while its engine runs.
    saveScheduleConfig(realFile, custom);
    assert.deepEqual(first.service.getState().schedule.config, TWICE_DAILY, 'a saved schedule waits for the restart');
  } finally {
    await first.close();
  }
  const again = await launch('real', realFile);
  try {
    assert.deepEqual(again.service.getState().schedule.config, custom);
  } finally {
    await again.close();
  }
  assert.equal(readFileSync(demoFile, 'utf8'), demoBefore);
  const demo = await launch('demo', demoFile);
  try {
    assert.deepEqual(demo.service.getState().schedule.config, EVERY_CHECK);
  } finally {
    await demo.close();
  }
});

// Intent: the first ten Real orders wait for a person's approval on the dashboard and are checked again
// when sent, and buys are decided only when the schedule says. 16:00 UTC on Monday 7 December is 11:00
// in New York, the twice-daily default's first US run; the recorded clock stands five minutes after it.
const CRON_FIRE = '2026-12-07T16:00:00.000Z';
function recordedCronSession(nowIso: string, dir: string) {
  writeFileSync(join(dir, 'fixtures.json'), JSON.stringify(recordedAaplSession(nowIso)));
  // The US plan is written at 09:00 New York time, 14:00 London in December; a three-hour window lets the
  // first tick write it.
  const planner = JSON.parse(readFileSync('config/planner.json', 'utf8'));
  writeFileSync(join(dir, 'planner.json'), JSON.stringify({ ...planner, schedule: { ...planner.schedule, windowMinutes: 180 } }));
  return { fixturesPath: join(dir, 'fixtures.json'), plannerConfigPath: join(dir, 'planner.json') };
}

async function cronApprovalWaiting(dir: string, nowIso: string, machineLockPort: number) {
  seedRecordedApproval(join(dir, 'data-real'), recordedAaplSession(nowIso).plan);
  const runtime = await createRuntime({ environment: 'real', dataDir: join(dir, 'data-real'), machineLockPort, log: () => {}, ...recordedCronSession(nowIso, dir),
    riskConfigPath: DEFAULT_REAL_CONFIG_PATH, llmConfigPath: 'config/llm.json', armRealOrders: true });
  await runtime.service.tick();
  return runtime;
}
const decisions = (state: any) => state.loopEvents.filter((event: any) => event.kind === 'decision' && event.symbol === 'AAPL');
const opens = (state: any) => state.orders.recentIntents.filter((intent: any) => intent.kind === 'open');

test('Spec schedule approvals: a buy a cron fire decided and a person approved is sent once, after every gate and the costs check run again', async t => {
  const { dir } = scratch(t);
  const runtime = await cronApprovalWaiting(dir, '2026-12-07T16:05:00.000Z', await leasedLockPort(t));
  try {
    const { service } = runtime;
    const waiting = service.getState();
    assert.deepEqual(waiting.schedule.config, TWICE_DAILY);
    assert.deepEqual(decisions(waiting).map((event: any) => event.summary.includes(`the ${CRON_FIRE} run`)), [true]);
    const [request] = waiting.real!.approvals;
    assert.deepEqual([request.symbol, request.state], ['AAPL', 'waiting']);
    assert.equal(opens(waiting).length, 0);
    const costsAsked = waiting.real!.costQuotes.length;
    assert.deepEqual(service.decideApproval(request.id, request.token!, true, 'dashboard'), { ok: true });
    await service.tick();
    const sent = service.getState();
    assert.equal(opens(sent).length, 1);
    assert.equal(sent.real!.costQuotes.length, costsAsked + 1, 'eToro\'s costs were asked again at the send');
    assert.equal(sent.real!.recentApprovals[0].state, 'used');
    assert.equal(sent.real!.approvalsLeft, 9);
    // The send resumed the fire's own decision: no second decision was recorded for it.
    assert.equal(decisions(sent).length, 1);
    await service.tick();
    assert.equal(opens(service.getState()).length, 1);
  } finally {
    await runtime.close();
  }
});

test('Spec schedule approvals: a buy a cron fire decided is not sent once its approval expired', async t => {
  const { dir } = scratch(t);
  const machineLockPort = await leasedLockPort(t);
  const first = await cronApprovalWaiting(dir, '2026-12-07T16:05:00.000Z', machineLockPort);
  try {
    const [request] = first.service.getState().real!.approvals;
    assert.deepEqual(first.service.decideApproval(request.id, request.token!, true, 'dashboard'), { ok: true });
  } finally {
    await first.close();
  }
  // The engine starts again 11 minutes later, past the approval's 10 minutes.
  const later = await createRuntime({ environment: 'real', dataDir: join(dir, 'data-real'), machineLockPort, log: () => {}, ...recordedCronSession('2026-12-07T16:16:00.000Z', dir),
    riskConfigPath: DEFAULT_REAL_CONFIG_PATH, llmConfigPath: 'config/llm.json', armRealOrders: true });
  try {
    await later.service.tick();
    const state = later.service.getState();
    assert.equal(opens(state).length, 0);
    assert.equal(state.real!.recentApprovals[0].state, 'expired');
  } finally {
    await later.close();
  }
});

// Intent: the first ten Real orders each need a person's approval: an approval is of one order, the one
// a decision proposed, not of a stock in general. After a restart on every check, each tick is a
// different decision, so it sends nothing on the approval a cron fire got and asks afresh. After a
// restart on another cron schedule, no new fire is decided within the hour of the approved one, so
// only that approved decision is sent, once, on its own terms, and no new decision is recorded.
test('Spec schedule approvals: after a restart with another schedule, only the decision a person approved is sent on its approval, once', async t => {
  for (const name of ['every check', 'a fire at 11:05'] as const) {
    const { dir } = scratch(t);
    const machineLockPort = await leasedLockPort(t);
    const first = await cronApprovalWaiting(dir, '2026-12-07T16:05:00.000Z', machineLockPort);
    let approved: number;
    try {
      const [request] = first.service.getState().real!.approvals;
      approved = request.id;
      assert.deepEqual(first.service.decideApproval(request.id, request.token!, true, 'dashboard'), { ok: true }, name);
    } finally {
      await first.close();
    }
    // Five minutes later, inside the approval's ten minutes, the engine starts on the other schedule;
    // the 11:05 fire has its five-minute bar closed by then.
    const scheduleConfigPath = join(dir, 'schedule-changed.json');
    writeFileSync(scheduleConfigPath, JSON.stringify(name === 'every check' ? EVERY_CHECK : { mode: 'cron', cron: '5 11 * * 1-5', timeZone: 'market' }));
    const again = await createRuntime({ environment: 'real', dataDir: join(dir, 'data-real'), machineLockPort, log: () => {}, ...recordedCronSession('2026-12-07T16:10:00.000Z', dir),
      riskConfigPath: DEFAULT_REAL_CONFIG_PATH, llmConfigPath: 'config/llm.json', scheduleConfigPath, armRealOrders: true });
    try {
      for (let tick = 0; tick < 3; tick++) await again.service.tick();
      const state = again.service.getState();
      const kept = state.real!.recentApprovals.find(item => item.id === approved);
      if (name === 'every check') {
        assert.equal(opens(state).length, 0, name);
        assert.equal(kept?.state, 'changed', name);
        assert.deepEqual(state.real!.approvals.map(item => [item.symbol, item.state, item.id === approved]), [['AAPL', 'waiting', false]], name);
      } else {
        assert.equal(opens(state).length, 1, name);
        assert.equal(kept?.state, 'used', name);
        assert.deepEqual(state.real!.approvals, [], name);
        assert.equal(decisions(state).length, 1, name);
      }
    } finally {
      await again.close();
    }
  }
});

// Intent: each of the first ten Real orders goes only on a person's approval, inside its ten minutes.
// Two buys a cron fire decided are approved; the check that resumes them admits both on their
// approvals. While the first is sent and becomes the tenth order eToro answered, the second's approval
// runs out. That buy is sent on its own approval or not at all: it never goes as an eleventh order
// with no approval. The service runs on recorded answers, and its buy writes go through the eToro
// Real broker and transport to a stand-in network, where they are counted.
test('Spec schedule approvals: a resumed buy whose approval runs out while the buy before it becomes the tenth order is not written', async t => {
  for (const runsOut of [false, true]) {
    const { dir, keep } = scratch(t);
    const nowIso = '2026-12-07T16:05:00.000Z';
    const state: StubState = { nowMs: Date.parse(nowIso), positions: [], touched: [], cancelled: [] };
    const aapl = recordedAaplSession(nowIso);
    const msft = { instrumentId: 1002, symbol: 'MSFT' };
    let advance = false;
    const fx: Record<string, any> = {
      ...aapl,
      eligibility: { ...aapl.eligibility, MSFT: { ...aapl.eligibility.AAPL, ...msft } },
      search: { ...aapl.search, MSFT: [{ ...aapl.search.AAPL[0], ...msft, displayName: 'Microsoft Corp' }] },
      rates: { ...aapl.rates, '1002': { ...aapl.rates['1001'], instrumentId: 1002 } },
      candles: { ...aapl.candles, '1002': { OneDay: aapl.candles['1001'].OneDay.map(bar => ({ ...bar, instrumentId: 1002 })),
        FiveMinutes: aapl.candles['1001'].FiveMinutes.map(bar => ({ ...bar, instrumentId: 1002 })) } },
      news: { AAPL: [], MSFT: [] },
      filings: { AAPL: [], MSFT: [] },
      plan: { ...aapl.plan, stocks: { ...aapl.plan.stocks, MSFT: { ...aapl.plan.stocks.AAPL, symbol: 'MSFT' } }, ratings: { AAPL: 'Buy', MSFT: 'Buy' } },
      // eToro's costs answer is read inside each buy before its approval is used; each read takes five
      // seconds of the clock once the approvals are given, so time passes between the two buys.
      get costs() {
        if (advance) state.nowMs += 5_000;
        return { AAPL: aapl.costs.AAPL, MSFT: { ...aapl.costs.AAPL, instrumentId: 1002 } };
      },
    };
    const plannerStore = keep(openPlannerStore(join(dir, 'planner-recorded.sqlite')));
    const parts = recordedParts(fx, () => plannerStore, 'real');
    const { request, sent } = scriptedRequest(entry => entry.method === 'GET' ? { status: 503, body: '{}' } : { status: 200, body: JSON.stringify({ orderId: 13_995_000 + sent.length }) });
    const etoro = createEtoroBroker({ send: createTransport({ request, clock: manualClock(state.nowMs), limits: { trading: 60, data: 60 }, environment: 'real', realOrdersArmed: true }),
      vault: { read: async () => CREDENTIALS, write: async () => CREDENTIALS }, environment: 'real' });
    const writes = () => sent.filter(entry => entry.method !== 'GET').length;
    const planner = JSON.parse(readFileSync('config/planner.json', 'utf8'));
    const built = openRealService(dir, keep, state, {
      broker: { ...parts.broker, open: etoro.open }, finnhub: parts.finnhub, edgar: parts.edgar, jevScreener: parts.jevScreener, runPlanner: parts.runPlanner as never,
      plannerStore, plannerConfig: { ...planner, mode: 'jev-only', schedule: { ...planner.schedule, windowMinutes: 180 } },
      stocks: [{ symbol: 'AAPL', market: 'US', cik: 320193 }, { symbol: 'MSFT', market: 'US', cik: 789019 }],
      schedule: TWICE_DAILY as never,
    });
    approveFixturePlan(plannerStore, built.realStore, approvedRecordedPlan(fx.plan));
    // Nine orders eToro answered, buys it cancelled unfilled, which hold nothing.
    for (let i = 0; i < 9; i++) {
      const orderId = 13_980_000 + i;
      await built.journal.submitOpen({ open: async () => ({ orderId }) }, { symbol: 'VOD.L', instrument: etoroKey(7200 + i), units: 10, limitRate: 68.2, stopLossRate: 64, takeProfitRate: 74 });
    }
    await built.journal.reconcile({ lookupOpen: async () => ({ state: 'cancelled', executed: false }), lookupClose: async () => ({ state: 'pending' }),
      portfolio: async () => ({ cashCents: 1_000_000, heldOrders: [], positions: [] }), closedPositions: async () => [] });
    const service = built.build('approved-plan');
    await service.tick();
    const asked = service.getState().real!;
    assert.deepEqual([asked.approvalsLeft, asked.approvals.map(item => [item.symbol, item.state])], [1, [['AAPL', 'waiting'], ['MSFT', 'waiting']]]);
    assert.equal(decisions(service.getState()).length, 1);
    for (const item of asked.approvals) assert.equal(built.realStore.decide(new Date(state.nowMs), item.id, item.token!, true, 'dashboard').ok, true);
    // The second approval has three seconds left when the check that resumes both starts.
    if (runsOut) {
      const db = keep(new DatabaseSync(join(dir, 'real.sqlite')));
      db.prepare("UPDATE approvals SET expires_at = ? WHERE symbol = 'MSFT'").run(new Date(state.nowMs + 3_000).toISOString());
    }
    advance = true;
    await service.tick();
    const after = service.getState();
    const states = Object.fromEntries(after.real!.recentApprovals.map(item => [item.symbol, item.state]));
    assert.equal(writes(), runsOut ? 1 : 2, runsOut ? 'the buy whose approval ran out was written' : 'both approved buys are written');
    assert.deepEqual(states, runsOut ? { AAPL: 'used', MSFT: 'expired' } : { AAPL: 'used', MSFT: 'used' });
    assert.equal(after.real!.approvalsLeft, 0);
  }
});

test('Spec recorded runs: recorded answers with no plan fail the planning run on this computer and never reach a model provider', async t => {
  const { dir } = scratch(t);
  const fixturesPath = join(dir, 'fixtures.json');
  const { plan: _plan, ...session } = recordedAaplSession('2026-12-07T14:20:00.000Z');
  writeFileSync(fixturesPath, JSON.stringify(session));
  const planner = JSON.parse(readFileSync('config/planner.json', 'utf8'));
  const plannerConfigPath = join(dir, 'planner.json');
  writeFileSync(plannerConfigPath, JSON.stringify({ ...planner, mode: 'jev-only', schedule: { ...planner.schedule, windowMinutes: 60 } }));
  const runtime = await createRuntime({ environment: 'real', dataDir: join(dir, 'data-real'), machineLockPort: await leasedLockPort(t), fixturesPath, log: () => {},
    riskConfigPath: DEFAULT_REAL_CONFIG_PATH, plannerConfigPath, llmConfigPath: 'config/llm.json', armRealOrders: true });
  try {
    await runtime.service.tick();
    await runtime.service.flush();
    const state = runtime.service.getState();
    const failed = state.loopEvents.filter(event => event.kind === 'error' && event.summary === 'Live session plan unavailable');
    assert.deepEqual(failed.map(event => event.detail), ['The recorded answers hold no plan']);
    assert.equal(state.plans.us, null);
  } finally {
    await runtime.close();
  }
});

// npm start's own script on recorded answers, as a person starts it: the dashboard address and the
// line saying whether Real orders are armed, read from its output.
// The engine holds its Real lock from its start, so it is stopped on every way out,
// a failed start included, and killed outright if it ignores the stop.
// onSpawn hands over the child as soon as it starts; afterAddress runs once the dashboard address is
// read and before the first page is fetched, so a test can make the start fail there.
async function startScript(t: { after(fn: () => Promise<void>): void }, args: string[], hooks: { onSpawn?: (child: ChildProcess) => void; afterAddress?: () => Promise<void> } = {}) {
  const child = spawn(process.execPath, ['scripts/start.ts', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  hooks.onSpawn?.(child);
  const exited = once(child, 'exit');
  async function stop() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const hard = setTimeout(() => child.kill('SIGKILL'), 5_000);
    await exited;
    clearTimeout(hard);
  }
  t.after(stop);
  try {
    return await started(child, stop, hooks.afterAddress);
  } catch (error) {
    await stop();
    throw error;
  }
}

async function started(child: ReturnType<typeof spawn>, stop: () => Promise<void>, afterAddress?: () => Promise<void>) {
  let out = '';
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`No dashboard address in time. Output: ${out}`)), 15_000);
    const read = (chunk: Buffer) => {
      out += chunk.toString();
      const match = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
      if (match && /Real order writes are/.test(out)) { clearTimeout(timer); resolve(match[1]); }
    };
    child.stdout!.on('data', read);
    child.stderr!.on('data', read);
    child.once('close', code => { clearTimeout(timer); reject(new Error(`The engine exited with ${code}. Output: ${out}`)); });
  });
  await afterAddress?.();
  const port = Number(new URL(url).port);
  const page = await (await fetch(url)).text();
  const csrf = /const CSRF_TOKEN = "([0-9a-f]+)"/.exec(page)![1];
  return {
    output: () => out,
    state: async () => (await fetch(`${url}/api/state`)).json() as Promise<any>,
    tick: () => post(port, '/api/tick', { origin: url, 'x-csrf-token': csrf }, {}),
    stop,
  };
}

test('Spec order writes: npm start on recorded Real answers holds order writes unless started with --arm-real-orders', async t => {
  const { dir } = scratch(t);
  const fixturesPath = join(dir, 'fixtures.json');
  writeFileSync(fixturesPath, JSON.stringify(recordedAaplSession('2026-12-07T14:45:00.000Z')));
  const planner = JSON.parse(readFileSync('config/planner.json', 'utf8'));
  const plannerConfigPath = join(dir, 'planner.json');
  writeFileSync(plannerConfigPath, JSON.stringify({ ...planner, schedule: { ...planner.schedule, windowMinutes: 60 } }));
  // Deciding on every check, a person's choice, so the recorded clock's 14:45 weighs a buy.
  const lockPort = await leasedLockPort(t);
  const args = (data: string) => ['--env', 'real', '--port', '0', '--data', join(dir, data), '--fixtures', fixturesPath, '--planner-config', plannerConfigPath,
    '--schedule-config', everyCheckSchedule(dir), '--real-lock-port', String(lockPort)];

  const held = await startScript(t, args('held'));
  try {
    assert.match(held.output(), /Real order writes are held/);
    // A second Real engine launched on its own, with its own folder and port, meets the first one's
    // Real lock, which is a loopback port and so names no process.
    const { code, out: secondOut } = await startToExit(args('second'));
    assert.equal(code, 1, secondOut);
    assert.match(secondOut, new RegExp(`A Real engine already runs on this computer, or another program holds its lock port: 127\\.0\\.0\\.1:${lockPort} is held by a process whose number could not be read`));
    for (let tick = 0; tick < 3; tick++) assert.equal((await held.tick()).status, 200);
    const state = await held.state();
    assert.equal(state.real.ordersArmed, false);
    assert.equal(state.aiPausedFor, 'Real order writes are not armed');
    assert.equal(state.plans.us, null);
    assert.deepEqual([state.jev.chartScreens.length, state.jev.newsScreens.length], [0, 0]);
    assert.deepEqual([state.real.approvals.length, state.orders.recentIntents.length], [0, 0]);
  } finally {
    await held.stop();
  }

  seedRecordedApproval(join(dir, 'armed'), recordedAaplSession('2026-12-07T14:45:00.000Z').plan);
  const armed = await startScript(t, [...args('armed'), '--arm-real-orders']);
  try {
    assert.match(armed.output(), /Real order writes are ARMED/);
    assert.equal((await armed.tick()).status, 200);
    const state = await armed.state();
    assert.equal(state.real.ordersArmed, true);
    assert.equal(state.aiPausedFor, null);
    assert.equal(state.plans.us?.marketView, 'Recorded Real approval test');
    assert.deepEqual(state.real.approvals.map((item: { symbol: string; state: string }) => [item.symbol, item.state]), [['AAPL', 'waiting']]);
  } finally {
    await armed.stop();
  }
});

test('Spec engines: npm start that fails after it took the Real lock is stopped, and the next Real engine takes the lock', async t => {
  const { dir } = scratch(t);
  const fixturesPath = join(dir, 'fixtures.json');
  writeFileSync(fixturesPath, JSON.stringify(recordedAaplSession('2026-12-07T14:45:00.000Z')));
  const lockPort = String(await leasedLockPort(t));
  const args = (data: string) => ['--env', 'real', '--port', '0', '--data', join(dir, data), '--fixtures', fixturesPath, '--real-lock-port', lockPort];
  let failed: ChildProcess | null = null;
  // The engine is up and holds the lock when its first page cannot be read.
  await assert.rejects(startScript(t, args('failed'), { onSpawn: child => { failed = child; }, afterAddress: async () => { throw new Error('the first page could not be read'); } }),
    /the first page could not be read/);
  const child = failed as ChildProcess | null;
  try {
    assert.ok(child && (child.exitCode !== null || child.signalCode !== null), 'the engine whose start failed has exited');
    const next = await startScript(t, args('next'));
    try {
      assert.match(next.output(), /Real order writes are held/);
    } finally {
      await next.stop();
    }
  } finally {
    // An engine still running here holds the lock and its data folder, which the scratch folder's
    // removal would wait on, so the check would hang rather than fail.
    if (child && child.exitCode === null && child.signalCode === null) {
      const gone = once(child, 'exit');
      child.kill('SIGKILL');
      await gone;
    }
  }
});

// Intent: one live Real engine per computer (docs/operator-reference.md's Real engine section), kept whole now that
// the checks that start npm start give it their own lock port, so they pass beside another run holding
// the computer's. A Real start takes the computer's lock port unless it is a recorded run, one given a
// named recorded answers file, which may name its own; a port named on any other start, Real or Demo,
// is refused. A Demo start takes no Real lock, so the port the rule answers for it goes unused.
// The check runs the launch rule on every combination of these shapes of its three inputs.
test('Spec engines: only a recorded Real run moves its lock port; every other start keeps the computer\'s, or is refused for naming one', () => {
  const valid: Record<string, number> = { '1': 1, '8080': 8080, '47301': 47301, '65535': 65535 };
  const malformed = ['', ' ', '0', '65536', '100000', '-1', '1.5', '1e3', '0x10', ' 8080', 'abc'];
  let cases = 0;
  for (const environment of ['demo', 'real'] as const) {
    for (const fixturesPath of [undefined, '', '   ', 'fixtures.json']) {
      for (const given of [undefined, ...Object.keys(valid), ...malformed]) {
        cases++;
        const label = JSON.stringify({ environment, fixturesPath, given });
        const recorded = environment === 'real' && fixturesPath === 'fixtures.json';
        const launch = () => launchLockPort(given, environment, fixturesPath);
        if (given === undefined) assert.equal(launch(), DOCUMENTED_LOCK_PORT, label);
        else if (!recorded) assert.throws(launch, /--real-lock-port needs --env real and --fixtures with a recorded answers file/, label);
        else if (Object.hasOwn(valid, given)) assert.equal(launch(), valid[given], label);
        else assert.throws(launch, /--real-lock-port must be a whole number from 1 to 65535/, label);
      }
    }
  }
  assert.equal(cases, 2 * 4 * 16);
});

// Intent: as above, through npm start as a person runs it: a lock port named on a live Real start or
// on a Demo start stops the start before it takes any lock, reads a key or stamps a store.
test('Spec engines: npm start refuses --real-lock-port on a live Real start and on a Demo start, before anything starts', async t => {
  const { dir } = scratch(t);
  const fixturesPath = join(dir, 'fixtures.json');
  writeFileSync(fixturesPath, JSON.stringify(recordedAaplSession('2026-12-07T14:45:00.000Z')));
  const lockPort = String(await leasedLockPort(t));
  for (const [name, launch] of [['live-real', ['--env', 'real']], ['demo', ['--env', 'demo', '--fixtures', fixturesPath]]] as const) {
    const data = join(dir, name);
    mkdirSync(data);
    // The check holds the folder's engine.lock, which a start takes before the Real lock, so a start
    // that wrongly went on stops there, before it reads a key or reaches eToro.
    const folderLock = acquireEngineLock(data);
    try {
      const { code, out } = await startToExit([...launch, '--port', '0', '--data', data, '--real-lock-port', lockPort]);
      assert.notEqual(code, 0, out);
      assert.match(out, /--real-lock-port needs --env real and --fixtures with a recorded answers file/, name);
    } finally {
      folderLock.release();
    }
    assert.deepEqual(readdirSync(data).filter(file => file.endsWith('.sqlite')), [], name);
  }
});

// Intent: one live Real engine per computer: with no lock port named, a live Real npm start takes the
// computer's. The check holds that port itself, so the start stops at it; the start is also given a
// risk config that does not exist, so one that got past a moved or broken lock stops there, before it
// reads any key or reaches eToro. It makes one start only, to hold the port as briefly as it can. When
// another program, such as a Real engine or another test run, already holds the port, the check is
// skipped: that program could let it go while the start is on its way.
test('Spec engines: a live Real npm start with no --real-lock-port takes the computer\'s one Real lock port', async t => {
  if (!await holdPort(t, DOCUMENTED_LOCK_PORT)) {
    t.skip(`another program holds 127.0.0.1:${DOCUMENTED_LOCK_PORT}`);
    return;
  }
  const { dir } = scratch(t);
  const { code, out } = await startToExit(['--env', 'real', '--port', '0', '--data', join(dir, 'data-real'), '--risk-config', missingRiskConfig(dir)]);
  assert.equal(code, 1, out);
  assert.match(out, new RegExp(`A Real engine already runs on this computer, or another program holds its lock port: 127\\.0\\.0\\.1:${DOCUMENTED_LOCK_PORT} is held`));
});

// A Real service on the stand-in eToro, holding the given own Vodafone positions, filled at 68.2p.
async function ownBookService(t: { after(fn: () => void): void }, owned: number[], { extra = {}, armed = true, fill = true }: { extra?: Parameters<typeof openRealService>[3]; armed?: boolean; fill?: boolean } = {}) {
  const { dir, keep } = scratch(t);
  const state: StubState = { nowMs: LONDON_OPEN, positions: owned.map(positionId => ({ positionId, instrument: VOD })), touched: [], cancelled: [], closes: [] };
  const opened = openRealService(dir, keep, state, extra, armed);
  if (!fill) {
    // Opens whose fill eToro's lookup did not describe: the position is known, its cost is not.
    for (const [i, positionId] of owned.entries()) {
      const orderId = 13_950_000 + i;
      await opened.journal.submitOpen({ open: async () => ({ orderId }) }, { symbol: 'VOD.L', instrument: VOD, units: 10, limitRate: 68.2, stopLossRate: 64, takeProfitRate: 74 });
      await opened.journal.reconcile({ lookupOpen: async () => ({ state: 'filled', orderId, positionId }), lookupClose: async () => ({ state: 'pending' }),
        portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [] }), closedPositions: async () => [] });
    }
    const service = opened.build();
    t.after(() => service.stop());
    return { ...opened, state, service };
  }
  await journalOwned(opened.journal, owned.map(positionId => ({ positionId, instrument: VOD })));
  const service = opened.build();
  t.after(() => service.stop());
  return { ...opened, state, service };
}

test('Spec approvals: while the first orders need approval a flatten close waits for a person, goes only for the approved position, and counts', async t => {
  const { state, service } = await ownBookService(t, [3_384_520_391, 3_384_520_392]);
  service.setFlatten(true, 'test');
  await service.tick();
  assert.deepEqual(state.touched, []);
  const waiting = service.getState().real!;
  assert.deepEqual(waiting.approvals.map(item => [item.kind, item.positionId, item.state]), [['close', 3_384_520_391, 'waiting'], ['close', 3_384_520_392, 'waiting']]);
  // The two journaled opens reached eToro, so 8 approvals are left.
  assert.equal(waiting.approvalsLeft, 8);
  const first = waiting.approvals[0];
  assert.deepEqual(service.decideApproval(first.id, first.token!, true, 'dashboard'), { ok: true });
  await service.tick();
  assert.deepEqual(state.closes, [{ positionId: 3_384_520_391, instrument: VOD }]);
  assert.equal(service.getState().real!.approvalsLeft, 7);
});

test('Spec order writes: a Real service not started armed asks for no approval and sends no close', async t => {
  const { state, service } = await ownBookService(t, [3_384_520_391], { armed: false });
  service.setFlatten(true, 'test');
  await service.tick();
  await service.tick();
  assert.deepEqual([state.touched, service.getState().real!.approvals, service.getState().real!.ordersArmed], [[], [], false]);
  assert.match(JSON.stringify(service.getState().orders.riskEvents), /not armed/);
});

test('Spec loss: an own position whose filled cost is not recorded leaves the book unvalued, and no buy is weighed', async t => {
  const { service } = await ownBookService(t, [3_384_520_391], { fill: false });
  await service.tick();
  const state = service.getState();
  assert.match(state.status.lastError ?? '', /filled cost or a closed trade's result is not recorded/);
  assert.equal(state.account.equityCents, null);
  // With the fill recorded, the same book is valued from it: US$250 plus 10 x (68.1 - 68.2) pence.
  const filled = await ownBookService(t, [3_384_520_391]);
  await filled.service.tick();
  assert.equal(filled.service.getState().account.equityCents, 25_000 + 865 - 867);
});

test('Spec loss: a close recorded while the tick values the book it read, or a position eToro closed before the journal knows, leaves the book unvalued until both agree', async t => {
  let during = async () => {};
  const { state, journal, service } = await ownBookService(t, [3_384_520_391], { extra: { readGbpUsdRate: async () => { await during(); return 1.27; } } });
  // The tick has read eToro's portfolio with the position in it; while it reads the pound's rate, the
  // scheduled reconciliation records the position's close at 60p.
  during = async () => {
    during = async () => {};
    await journal.submitClose({ close: async () => ({ orderId: 13_960_021 }) }, 3_384_520_391, VOD);
    await journal.reconcile({ lookupOpen: async () => ({ state: 'pending' }), closedPositions: async () => [], portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [] }),
      lookupClose: async () => ({ state: 'filled', positionId: 3_384_520_391, remainingUnits: 0,
        fill: { price: 60, units: 10, at: new Date(LONDON_OPEN).toISOString(), conversionRate: PENCE_RATE, feesUsd: 0 } }) } as never);
  };
  await service.tick();
  assert.match(service.getState().status.lastError ?? '', /eToro's positions and the journal's fills disagree/);
  assert.equal(service.getState().account.equityCents, null);
  // Once eToro lists the position gone, the book is its starting money less the close's loss: 10 units
  // sold at 60p after buying at 68.2p.
  state.positions = [];
  await service.tick();
  assert.equal(service.getState().account.equityCents, 25_000 + Math.round(10 * (60 - 68.2) * PENCE_RATE * 100));

  // eToro no longer lists an own position whose close the journal has not recorded yet, whether or not
  // its buy's fill was recorded.
  for (const fill of [true, false]) {
    const vanished = await ownBookService(t, [3_384_520_392], { fill });
    vanished.state.positions = [];
    await vanished.service.tick();
    assert.match(vanished.service.getState().status.lastError ?? '', /eToro's positions and the journal's fills disagree/, `fill recorded: ${fill}`);
    assert.equal(vanished.service.getState().account.equityCents, null, `fill recorded: ${fill}`);
  }

  // The bot's own close sold 9.9999995 of the 10 units while eToro listed the position; eToro then no
  // longer lists it. The 0.0000005 units left are real units, not roundoff, so the book stays unvalued.
  const tiny = await ownBookService(t, [3_384_520_394]);
  await tiny.journal.submitClose({ close: async () => ({ orderId: 13_960_022 }) }, 3_384_520_394, VOD);
  await tiny.journal.reconcile({ lookupOpen: async () => ({ state: 'pending' }), closedPositions: async () => [],
    portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [{ positionId: 3_384_520_394, instrument: VOD, units: 0.0000005, openRate: 68.2, stopLossRate: 64, takeProfitRate: 74, valueCents: 0, symbol: 'VOD.L' }] }),
    lookupClose: async () => ({ state: 'filled', positionId: 3_384_520_394, remainingUnits: 0.0000005,
      fill: { price: 60, units: 9.9999995, at: new Date(LONDON_OPEN).toISOString(), conversionRate: PENCE_RATE, feesUsd: 0 } }) } as never);
  tiny.state.positions = [];
  await tiny.service.tick();
  assert.match(tiny.service.getState().status.lastError ?? '', /eToro's positions and the journal's fills disagree/);
  assert.equal(tiny.service.getState().account.equityCents, null);
});

test('Spec loss: a closed trade whose result is not known - a close with no readable fill, or an own position eToro closed whose history is not read - leaves the realized result unknown', async t => {
  const { dir, keep } = scratch(t);
  const journal = keep(openJournal(join(dir, 'orders.sqlite'), () => new Date(LONDON_OPEN)));
  await journalOwned(journal, [{ positionId: 3_384_520_391, instrument: VOD }, { positionId: 3_384_520_392, instrument: VOD }]);
  assert.equal(journal.realizedPnlCents(), 0);
  const quiet = { lookupOpen: async () => ({ state: 'pending' as const }), closedPositions: async () => [],
    portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [{ positionId: 3_384_520_392, instrument: VOD, units: 10, openRate: 68, stopLossRate: 64, takeProfitRate: 74, valueCents: 865, symbol: 'VOD.L' }] }) };
  // eToro's close answer says filled but carries no conversion rate, so no fill is recorded.
  await journal.submitClose({ close: async () => ({ orderId: 13_960_001 }) }, 3_384_520_391, VOD);
  await journal.reconcile({ ...quiet, lookupClose: async () => ({ state: 'filled', positionId: 3_384_520_391, remainingUnits: 0 }) } as never);
  assert.equal(journal.realizedPnlCents(), null);
  // In a second journal eToro closed the own position itself, and its history has not listed it yet.
  const other = keep(openJournal(join(dir, 'other.sqlite'), () => new Date(LONDON_OPEN)));
  await journalOwned(other, [{ positionId: 3_384_520_393, instrument: VOD }]);
  await other.reconcile({ lookupClose: async () => ({ state: 'pending' }), closedPositions: async () => [],
    portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [] }),
    lookupOpen: async () => ({ state: 'filled-closed', orderId: 13_900_000, positionId: 3_384_520_393 }) } as never);
  assert.equal(other.awaitingCloseRecord().length, 1);
  assert.equal(other.realizedPnlCents(), null);
});

test('Spec loss: a close result the history supplies later clears the hold, while a pending close or a partial fill on a closed position keeps the result unknown', async t => {
  const { dir, keep } = scratch(t);
  const at = new Date(LONDON_OPEN).toISOString();
  const gone = { cashCents: 0, heldOrders: [], positions: [] };
  // Real's own-book recovery can value a sale from its own history row even when Demo
  // cannot use that same timestamp to establish a later exit for re-entry.
  const book = (name: string) => keep(openJournal(join(dir, name), () => new Date(LONDON_OPEN), { recoverOwnBook: true }));
  const late = book('late.sqlite');
  await journalOwned(late, [{ positionId: 3_384_520_391, instrument: VOD }]);
  await late.submitClose({ close: async () => ({ orderId: 13_960_001 }) }, 3_384_520_391, VOD);
  const history: ClosedPosition[] = [];
  const lookups = { lookupClose: async () => ({ state: 'filled', positionId: 3_384_520_391, remainingUnits: 0 }), portfolio: async () => gone,
    lookupOpen: async () => ({ state: 'filled-closed', orderId: 13_900_000, positionId: 3_384_520_391 }), closedPositions: async () => history };
  await late.reconcile(lookups as never);
  assert.equal(late.realizedPnlCents(), null);
  history.push({ positionId: 3_384_520_391, instrument: VOD, units: 10, closeRate: 68.05, closedAt: at, stopLossRate: 64, takeProfitRate: 74, exit: 'other', netProfitUsd: -1.23, feesUsd: 0 });
  await late.reconcile(lookups as never);
  assert.equal(late.realizedPnlCents(), -123);

  // The position reads closed while the app's own close still waits for its lookup.
  const pending = book('pending.sqlite');
  await journalOwned(pending, [{ positionId: 3_384_520_392, instrument: VOD }]);
  await pending.submitClose({ close: async () => ({ orderId: 13_960_002 }) }, 3_384_520_392, VOD);
  await pending.reconcile({ lookupClose: async () => ({ state: 'pending' }), portfolio: async () => gone, closedPositions: async () => [],
    lookupOpen: async () => ({ state: 'filled-closed', orderId: 13_900_000, positionId: 3_384_520_392 }) } as never);
  assert.equal(pending.awaitingCloseRecord().length, 0);
  assert.equal(pending.realizedPnlCents(), null);

  // A close filled 4 of the 10 units, then the position reads closed with no record of the other 6.
  const partial = book('partial.sqlite');
  await journalOwned(partial, [{ positionId: 3_384_520_393, instrument: VOD }]);
  await partial.submitClose({ close: async () => ({ orderId: 13_960_003 }) }, 3_384_520_393, VOD);
  await partial.reconcile({ lookupClose: async () => ({ state: 'filled', positionId: 3_384_520_393, remainingUnits: 6,
    fill: { price: 68.3, units: 4, at, conversionRate: PENCE_RATE, feesUsd: 0 } }), portfolio: async () => gone, closedPositions: async () => [],
    lookupOpen: async () => ({ state: 'filled-closed', orderId: 13_900_000, positionId: 3_384_520_393 }) } as never);
  assert.equal(partial.awaitingCloseRecord().length, 0);
  assert.equal(partial.realizedPnlCents(), null);
});

test('Spec rejections: the fifth rejection read by the scheduled reconciliation switches HALT on, and the guard refuses the next order before that', async t => {
  const { dir, keep } = scratch(t);
  const state: StubState = { nowMs: LONDON_OPEN, positions: [], touched: [], cancelled: [] };
  const { journal, realStore, real, build } = openRealService(dir, keep, state, { reconcileIntervalMs: 20 });
  const service = build();
  t.after(() => service.stop());
  // The service starts with nothing to settle: its first reconciliation and tick find no rejection.
  await service.start();
  assert.equal(service.getState().killSwitch.on, false);
  // Five buys go out after the start; eToro rejects each, which only a later lookup reads.
  for (let i = 0; i < 5; i++) {
    await journal.submitOpen({ open: async () => ({ orderId: 13_902_600 + i }) }, { symbol: 'VOD.L', instrument: etoroKey(7078 + i), units: 10, limitRate: 68.2, stopLossRate: 64, takeProfitRate: 74 });
  }
  const guard = createRealGuard({ limits: real, buyTaxBps: TAX, store: realStore, journal, now: () => new Date(state.nowMs), ordersArmed: true, broker: { quoteCosts: async () => ({ charges: [usd('marketSpread', 0.01)] }) } });
  // Unsettled, they hold nothing yet: the guard asks for approval only.
  assert.match(refused(await guard.beforeClose({ positionId: 1, instrument: VOD })), /needs a person's approval/);
  state.openLookup = { state: 'rejected', executed: false };
  // The scheduled reconciliation, with no tick between, reads the rejections and switches HALT on.
  for (let wait = 0; wait < 100 && !service.getState().killSwitch.on; wait++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.match(JSON.stringify(service.getState().killSwitch), /5 orders rejected by eToro in a row/);
  // The guard refuses the next order on the count itself, whatever the switch says.
  assert.match(refused(await guard.beforeClose({ positionId: 1, instrument: VOD })), /5 orders rejected by eToro in a row/);
});
// The eToro Real broker over its own transport and request queue, on a stand-in network that answers
// each order write as eToro's documentation shows it: a buy with its order number, a close with its
// orderForClose. The trading budget lets one write a minute through, so a write sent within a minute
// of the last waits in the queue until the test moves the clock on. Reads answer 503.
const CREDENTIALS = { app: 'example-public-key', user: 'example-private-key' };
function queuedBroker(clock: ReturnType<typeof manualClock>) {
  let orderId = 13_990_000;
  const { request, sent } = scriptedRequest(entry => {
    if (entry.method === 'GET') return { status: 503, body: '{}' };
    if (entry.url.pathname.includes('/positions/')) return { status: 200, body: JSON.stringify({ orderForClose: { orderID: ++orderId } }) };
    return { status: 200, body: JSON.stringify({ orderId: ++orderId }) };
  });
  const broker = createEtoroBroker({ send: createTransport({ request, clock, limits: { trading: 1, data: 60 }, environment: 'real', realOrdersArmed: true }),
    vault: { read: async () => CREDENTIALS, write: async () => CREDENTIALS }, environment: 'real' });
  const writes = () => sent.filter(entry => entry.method !== 'GET').map(entry => `${entry.method} ${entry.url.pathname}`);
  // Resolves once a request is waiting for its turn in the queue.
  async function queued() {
    for (let turn = 0; clock.sleeping === 0; turn++) {
      if (turn > 1_000) throw new Error('No request waits in the queue');
      await new Promise(resolve => setImmediate(resolve));
    }
  }
  return { broker, writes, queued };
}
const CLOSE_WRITE = (positionId: number) => `POST /api/v1/trading/execution/market-close-orders/positions/${positionId}`;

test('Spec approvals: an approval spent before the eToro request queue still has to be inside its ten minutes at the write', async t => {
  const { dir, keep } = scratch(t);
  const { risk, real } = loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH);
  const clock = manualClock(AT.getTime());
  const now = () => new Date(clock.now());
  const engine = createRiskEngine({ config: risk, store: keep(openRiskStore(join(dir, 'risk.sqlite'))), haltFile: join(dir, 'HALT'), now,
    real: { maxOrderCents: real.maxOrderCents, maxOpenCents: real.maxOpenCents, dayLossPauseCents: real.dayLossPauseCents, buyTaxBps: TAX }, sessionOpen: () => true });
  const journal = keep(openJournal(join(dir, 'orders.sqlite'), now));
  const { broker, writes, queued } = queuedBroker(clock);
  const market = { instrument: VOD, exchangeOpen: true, currentlyTradable: true };
  // Each close is of another stock, so the one-order-an-hour churn brake lets every one reach the queue.
  const position = (positionId: number) => ({ positionId, instrument: VOD, symbol: `VOD${positionId % 10}.L`, valueCents: 4_000 });
  const approvedFor = (ms: number) => async () => ({ approvedUntil: clock.now() + ms });
  // A first close takes the minute's one write.
  assert.equal((await engine.placeClose(journal, broker, position(3_384_520_390), market, 'ordinary', approvedFor(600_000))).intent?.state, 'accepted');
  // A close approved with 30 seconds left waits a minute in the queue, so its approval has run out at the write.
  const waiting = engine.placeClose(journal, broker, position(3_384_520_391), market, 'ordinary', approvedFor(30_000));
  await queued();
  clock.advance(60_000);
  const late = await waiting;
  assert.deepEqual([late.intent?.state, writes()], ['refused', [CLOSE_WRITE(3_384_520_390)]]);
  assert.match(late.intent?.detail ?? '', /approval expired before the write/);
  // A buy whose approval runs out at the moment its turn comes is not written either. Its turn comes
  // five seconds after it is sent, inside the quote's minute.
  clock.advance(55_000);
  const input = inputs();
  input.stock.quote!.at = new Date(clock.now() - 5_000).toISOString();
  input.account.at = new Date(clock.now() - 20_000).toISOString();
  input.account.equityCents = 25_000;
  input.account.cashCents = 25_000;
  const proposal = { side: 'buy' as const, symbol: 'AAPL', instrument: etoroKey(1001), notionalCents: 4_000, limitRate: 238.5 };
  const buying = engine.placeBuy(journal, broker, proposal, { account: input.account, stock: input.stock, plan: input.plan }, approvedFor(5_000));
  await queued();
  clock.advance(5_000);
  const buy = await buying;
  assert.deepEqual([buy.intent?.state, writes().length], ['refused', 1]);
  assert.match(buy.intent?.detail ?? '', /approval expired before the write/);
  // A close still inside its time when its turn comes is written.
  const going = engine.placeClose(journal, broker, position(3_384_520_392), market, 'ordinary', approvedFor(90_000));
  await queued();
  clock.advance(60_000);
  assert.equal((await going).intent?.state, 'accepted');
  assert.deepEqual(writes(), [CLOSE_WRITE(3_384_520_390), CLOSE_WRITE(3_384_520_392)]);
});

test('Spec rejections: five rejected orders, closes alone or closes and buys together, stop the next close and the next flatten cancel at the write itself', async t => {
  for (const kinds of [['close', 'close', 'close', 'close', 'close'], ['open', 'close', 'open', 'close', 'open']]) {
    const { dir, keep } = scratch(t);
    const { risk, real } = loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH);
    const journal = keep(openJournal(join(dir, 'orders.sqlite'), () => AT));
    const realStore = keep(openRealStore(join(dir, 'real.sqlite')));
    let guardNow = AT;
    const guard = createRealGuard({ limits: real, buyTaxBps: TAX, store: realStore, journal, now: () => guardNow, ordersArmed: true, broker: { quoteCosts: async () => ({ charges: [] }) } });
    const engine = createRiskEngine({ config: risk, store: keep(openRiskStore(join(dir, 'risk.sqlite'))), haltFile: join(dir, 'HALT'), now: () => AT,
      real: { maxOrderCents: real.maxOrderCents, maxOpenCents: real.maxOpenCents, dayLossPauseCents: real.dayLossPauseCents, buyTaxBps: TAX }, sessionOpen: () => true,
      writeHold: guard.heldReason });
    for (const [i, kind] of kinds.entries()) {
      const orderId = 13_970_000 + i;
      if (kind === 'open') await journal.submitOpen({ open: async () => ({ orderId }) }, { symbol: 'VOD.L', instrument: etoroKey(7100 + i), units: 10, limitRate: 68.2, stopLossRate: 64, takeProfitRate: 74 });
      else await journal.submitClose({ close: async () => ({ orderId }) }, 3_384_521_000 + i, VOD);
    }
    const written: string[] = [];
    const broker = {
      close: async (positionId: number, _instrument: string, _requestId: string, writeGuard?: () => void) => { writeGuard?.(); written.push(`close ${positionId}`); return { orderId: 13_904_638 }; },
      cancel: async (orderId: number, _requestId: string, writeGuard?: () => void) => { writeGuard?.(); written.push(`cancel ${orderId}`); return {}; },
    };
    const position = { positionId: 3_384_520_391, instrument: VOD, symbol: 'VOD.L', valueCents: 4_000 };
    const market = { instrument: VOD, exchangeOpen: true, currentlyTradable: true };
    // eToro's lookups answer that it rejected all five.
    await journal.reconcile({ lookupOpen: async () => ({ state: 'rejected', executed: false }), lookupClose: async () => ({ state: 'rejected' }),
      portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [] }), closedPositions: async () => [] } as never);
    assert.equal(guard.streak(), 5, kinds.join(','));
    engine.setFlatten(true, 'test');
    const close = await engine.placeClose(journal, broker as never, position, market, 'flatten');
    assert.deepEqual([close.intent?.state, written], ['refused', []]);
    assert.match(close.intent?.detail ?? '', /5 orders rejected by eToro in a row/);
    const cancel = await engine.placeCancel(journal, broker as never, { orderId: 13_902_700, instrument: VOD, symbol: 'VOD.L' });
    assert.deepEqual([cancel.intent?.state, written], ['refused', []]);
    // A person turning the kill switch off a second later starts a new run: the next close goes.
    guardNow = new Date(AT.getTime() + 1_000);
    guard.resetStreak();
    assert.equal((await engine.placeClose(journal, broker as never, { ...position, positionId: 3_384_520_392 }, market, 'flatten')).intent?.state, 'accepted');
  }
});

test('Spec rejections: a fifth rejection read while a close waits in the eToro request queue stops that close at its write', async t => {
  const { dir, keep } = scratch(t);
  const { risk, real } = loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH);
  const clock = manualClock(AT.getTime());
  const now = () => new Date(clock.now());
  const journal = keep(openJournal(join(dir, 'orders.sqlite'), now));
  const guard = createRealGuard({ limits: real, buyTaxBps: TAX, store: keep(openRealStore(join(dir, 'real.sqlite'))), journal, now, ordersArmed: true,
    broker: { quoteCosts: async () => ({ charges: [] }) } });
  const engine = createRiskEngine({ config: risk, store: keep(openRiskStore(join(dir, 'risk.sqlite'))), haltFile: join(dir, 'HALT'), now,
    real: { maxOrderCents: real.maxOrderCents, maxOpenCents: real.maxOpenCents, dayLossPauseCents: real.dayLossPauseCents, buyTaxBps: TAX }, sessionOpen: () => true,
    writeHold: guard.heldReason });
  for (const [i, kind] of ['open', 'close', 'open', 'close', 'open'].entries()) {
    const orderId = 13_987_000 + i;
    if (kind === 'open') await journal.submitOpen({ open: async () => ({ orderId }) }, { symbol: 'VOD.L', instrument: etoroKey(7500 + i), units: 10, limitRate: 68.2, stopLossRate: 64, takeProfitRate: 74 });
    else await journal.submitClose({ close: async () => ({ orderId }) }, 3_384_524_000 + i, VOD);
  }
  const rejecting = (orderIds: number[]) => ({ portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [] }), closedPositions: async () => [],
    lookupOpen: async ({ orderId }: { orderId: number }) => orderIds.includes(orderId) ? { state: 'rejected', executed: false } : { state: 'pending' },
    lookupClose: async (orderId: number) => orderIds.includes(orderId) ? { state: 'rejected' } : { state: 'pending' } }) as never;
  await journal.reconcile(rejecting([13_987_000, 13_987_001, 13_987_002, 13_987_003]));
  assert.equal(guard.streak(), 4);
  const { broker, writes, queued } = queuedBroker(clock);
  // A first close takes the minute's one write; the next waits its turn.
  const market = { instrument: VOD, exchangeOpen: true, currentlyTradable: true };
  // Each close is of another stock, so the one-order-an-hour churn brake lets both reach the queue.
  const position = (positionId: number) => ({ positionId, instrument: VOD, symbol: `VOD${positionId % 10}.L`, valueCents: 4_000 });
  assert.equal((await engine.placeClose(journal, broker, position(3_384_520_390), market)).intent?.state, 'accepted');
  const waiting = engine.placeClose(journal, broker, position(3_384_520_391), market);
  await queued();
  // The scheduled reconciliation reads eToro's fifth rejection meanwhile.
  await journal.reconcile(rejecting([13_987_004]));
  clock.advance(60_000);
  const stopped = await waiting;
  assert.deepEqual([stopped.intent?.state, writes()], ['refused', [CLOSE_WRITE(3_384_520_390)]]);
  assert.match(stopped.intent?.detail ?? '', /5 orders rejected by eToro in a row/);
});

test('Spec rejections: orders sent before a person resumed but rejected after it count toward the new run of five', async t => {
  const { dir, keep } = scratch(t);
  const { real } = loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH);
  let journalNow = AT;
  const journal = keep(openJournal(join(dir, 'orders.sqlite'), () => journalNow));
  let guardNow = AT;
  const guard = createRealGuard({ limits: real, buyTaxBps: TAX, store: keep(openRealStore(join(dir, 'real.sqlite'))), journal, now: () => guardNow, ordersArmed: true,
    broker: { quoteCosts: async () => ({ charges: [] }) } });
  for (const [i, kind] of ['open', 'close', 'open', 'close', 'open'].entries()) {
    const orderId = 13_980_000 + i;
    if (kind === 'open') await journal.submitOpen({ open: async () => ({ orderId }) }, { symbol: 'VOD.L', instrument: etoroKey(7200 + i), units: 10, limitRate: 68.2, stopLossRate: 64, takeProfitRate: 74 });
    else await journal.submitClose({ close: async () => ({ orderId }) }, 3_384_522_000 + i, VOD);
  }
  // A person turns the kill switch off while all five still wait for eToro's answer.
  guardNow = new Date(AT.getTime() + 1_000);
  guard.resetStreak();
  journalNow = new Date(AT.getTime() + 2_000);
  await journal.reconcile({ lookupOpen: async () => ({ state: 'rejected', executed: false }), lookupClose: async () => ({ state: 'rejected' }),
    portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [] }), closedPositions: async () => [] } as never);
  assert.equal(guard.streak(), 5);
  assert.match(guard.heldReason() ?? '', /5 orders rejected by eToro in a row/);
  // Rejections recorded before a later resume do not count again, even in the resume's own millisecond.
  guardNow = journalNow;
  guard.resetStreak();
  assert.deepEqual([guard.streak(), guard.heldReason()], [0, null]);
});

test('Spec rejections: the run is read in the order eToro\'s answers were recorded: a person\'s release ends no run, and answers in one millisecond keep their order', async t => {
  const { real } = loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH);
  const lookups = (answers: Map<number, string>) => ({ portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [] }), closedPositions: async () => [],
    lookupClose: async () => ({ state: 'pending' }),
    lookupOpen: async ({ orderId }: { orderId: number }) => answers.get(orderId) === 'filled'
      ? { state: 'filled', orderId, positionId: 3_384_523_000, fill: { price: 68.2, units: 10, at: AT.toISOString(), conversionRate: PENCE_RATE, feesUsd: 0 } }
      : answers.get(orderId) === 'rejected' ? { state: 'rejected', executed: false } : { state: 'pending' } }) as never;
  const buy = (i: number) => ({ symbol: 'VOD.L', instrument: etoroKey(7400 + i), units: 10, limitRate: 68.2, stopLossRate: 64, takeProfitRate: 74 });

  // Every event of this journal falls in one millisecond. eToro fills the order whose intent id sorts
  // last, then rejects the other five.
  {
    const { dir, keep } = scratch(t);
    const journal = keep(openJournal(join(dir, 'orders.sqlite'), () => AT));
    const guard = createRealGuard({ limits: real, buyTaxBps: TAX, store: keep(openRealStore(join(dir, 'real.sqlite'))), journal, now: () => AT, ordersArmed: true,
      broker: { quoteCosts: async () => ({ charges: [] }) } });
    for (let i = 0; i < 6; i++) await journal.submitOpen({ open: async () => ({ orderId: 13_985_000 + i }) }, buy(i));
    const sent = journal.ordersSince(['open'], '1970-01-01T00:00:00.000Z', 10).sort((a, b) => a.id < b.id ? -1 : 1);
    const filled = sent.pop()!;
    await journal.reconcile(lookups(new Map([[filled.orderId!, 'filled']])));
    await journal.reconcile(lookups(new Map(sent.map(intent => [intent.orderId!, 'rejected']))));
    assert.equal(guard.streak(), 5);
    assert.match(guard.heldReason() ?? '', /5 orders rejected by eToro in a row/);
  }

  // A person releases an order eToro never answered, between four rejections and a fifth.
  {
    const { dir, keep } = scratch(t);
    let journalNow = AT;
    const journal = keep(openJournal(join(dir, 'orders.sqlite'), () => journalNow));
    const guard = createRealGuard({ limits: real, buyTaxBps: TAX, store: keep(openRealStore(join(dir, 'real.sqlite'))), journal, now: () => journalNow, ordersArmed: true,
      broker: { quoteCosts: async () => ({ charges: [] }) } });
    for (let i = 0; i < 4; i++) await journal.submitOpen({ open: async () => ({ orderId: 13_986_000 + i }) }, buy(10 + i));
    await journal.reconcile(lookups(new Map([0, 1, 2, 3].map(i => [13_986_000 + i, 'rejected']))));
    journalNow = new Date(AT.getTime() + 1_000);
    const dropped = await journal.submitOpen({ open: async () => { throw new Error('socket hang up'); } }, buy(20));
    assert.equal(dropped.state, 'unknown');
    journal.operatorResolve(dropped.id, 'operator', 'Checked in eToro: no such order');
    journalNow = new Date(AT.getTime() + 2_000);
    await journal.submitOpen({ open: async () => ({ orderId: 13_986_010 }) }, buy(21));
    await journal.reconcile(lookups(new Map([[13_986_010, 'rejected']])));
    assert.equal(guard.streak(), 5);
  }

  // More orders than the guard reads at once are refused before sending between four rejections and a
  // fifth; they are not eToro's answers, so the four still count.
  {
    const { dir, keep } = scratch(t);
    const journal = keep(openJournal(join(dir, 'orders.sqlite'), () => AT));
    const guard = createRealGuard({ limits: real, buyTaxBps: TAX, store: keep(openRealStore(join(dir, 'real.sqlite'))), journal, now: () => AT, ordersArmed: true,
      broker: { quoteCosts: async () => ({ charges: [] }) } });
    for (let i = 0; i < 4; i++) await journal.submitOpen({ open: async () => ({ orderId: 13_988_000 + i }) }, buy(30 + i));
    await journal.reconcile(lookups(new Map([0, 1, 2, 3].map(i => [13_988_000 + i, 'rejected']))));
    for (let i = 0; i < 101; i++) {
      const refused = await journal.submitOpen({ open: async () => { throw new NotSentError('Kill switch on'); } }, buy(100 + i));
      assert.equal(refused.state, 'refused');
    }
    await journal.submitOpen({ open: async () => ({ orderId: 13_988_010 }) }, buy(40));
    await journal.reconcile(lookups(new Map([[13_988_010, 'rejected']])));
    assert.equal(guard.streak(), 5);
  }
});

test('Spec loss: a close recorded while a buy waits for its write stops that buy until a fresh loss check counts it', async t => {
  const at = AT.toISOString();
  // The close the scheduled reconciliation records meanwhile: one with a known loss, one at its buying
  // price, which leaves the closed trades' result unchanged, and one with no fill.
  const closeFills = { 'known loss': { price: 60, units: 10, at, conversionRate: PENCE_RATE, feesUsd: 0 },
    'break even': { price: 68.2, units: 10, at, conversionRate: PENCE_RATE, feesUsd: 0 }, 'no fill': undefined };
  for (const [name, fill] of Object.entries(closeFills)) {
    const { dir, keep } = scratch(t);
    const { risk, real } = loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH);
    const clock = manualClock(AT.getTime());
    const now = () => new Date(clock.now());
    const journal = keep(openJournal(join(dir, 'orders.sqlite'), now));
    const guard = createRealGuard({ limits: real, buyTaxBps: TAX, store: keep(openRealStore(join(dir, 'real.sqlite'))), journal, now, ordersArmed: true,
      broker: { quoteCosts: async () => ({ charges: [] }) } });
    const engine = createRiskEngine({ config: risk, store: keep(openRiskStore(join(dir, 'risk.sqlite'))), haltFile: join(dir, 'HALT'), now,
      real: { maxOrderCents: real.maxOrderCents, maxOpenCents: real.maxOpenCents, dayLossPauseCents: real.dayLossPauseCents, buyTaxBps: TAX }, sessionOpen: () => true,
      buyHold: guard.lossHold });
    await journalOwned(journal, [{ positionId: 3_384_520_391, instrument: VOD }]);
    const { broker, writes, queued } = queuedBroker(clock);
    // An earlier write took the minute's one turn 55 seconds before the buy.
    await broker.close(3_384_520_380, VOD, randomUUID());
    clock.advance(55_000);
    const input = inputs();
    const fresh = () => {
      input.stock.quote!.at = new Date(clock.now() - 5_000).toISOString();
      input.account.at = new Date(clock.now() - 20_000).toISOString();
    };
    fresh();
    input.account.equityCents = 25_000;
    input.account.cashCents = 25_000;
    // The own position the account shows, so its filled buy is not counted again as unsettled.
    input.account.positions = [{ positionId: 3_384_520_391, instrument: VOD, symbol: 'VOD.L', valueCents: 865 }];
    const proposal = { side: 'buy' as const, symbol: 'AAPL', instrument: etoroKey(1001), notionalCents: 4_000, limitRate: 238.5 };
    const buy = () => engine.placeBuy(journal, broker, proposal, { account: input.account, stock: input.stock, plan: input.plan });
    guard.markLossChecked();
    const waiting = buy();
    await queued();
    // While the buy waits its turn, the scheduled reconciliation records the position's close.
    await journal.submitClose({ close: async () => ({ orderId: 13_960_011 }) }, 3_384_520_391, VOD);
    await journal.reconcile({ lookupOpen: async () => ({ state: 'filled', orderId: 13_900_000, positionId: 3_384_520_391 }), closedPositions: async () => [],
      portfolio: async () => ({ cashCents: 0, heldOrders: [], positions: [] }),
      lookupClose: async () => ({ state: 'filled', positionId: 3_384_520_391, remainingUnits: 0, ...(fill ? { fill } : {}) }) } as never);
    clock.advance(5_000);
    const stale = await waiting;
    assert.deepEqual([stale.intent?.state, writes()], ['refused', [CLOSE_WRITE(3_384_520_380)]], name);
    assert.match(stale.intent?.detail ?? '', fill ? /A close or fill was recorded after the loss check/ : /result is not recorded/, name);
    if (fill) {
      // A fresh check that counts the close lets the next buy go: 10 units sold at the close's price
      // after buying at 68.2p.
      assert.equal(journal.realizedPnlCents(), Math.round(10 * (fill.price - 68.2) * PENCE_RATE * 100), name);
      guard.markLossChecked();
      clock.advance(60_000);
      fresh();
      const next = await buy();
      assert.equal(next.intent?.state, 'accepted', `${name}: ${JSON.stringify(next.verdict)}`);
      assert.deepEqual(writes(), [CLOSE_WRITE(3_384_520_380), 'POST /api/v2/trading/execution/orders']);
    }
  }
});

test('Spec approvals: an order whose sending is in doubt does not count toward the first ten, so the tenth established order still needs approval', async t => {
  const { dir, keep } = scratch(t);
  const store = keep(openRealStore(join(dir, 'real.sqlite')));
  const clock = manualClock(AT.getTime());
  const now = () => new Date(clock.now());
  const journal = keep(openJournal(join(dir, 'orders.sqlite'), now));
  const { risk, real } = loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH);
  const guard = createRealGuard({ limits: real, buyTaxBps: TAX, store, journal, now, ordersArmed: true, broker: { quoteCosts: async () => ({ charges: [] }) } });
  const engine = createRiskEngine({ config: risk, store: keep(openRiskStore(join(dir, 'risk.sqlite'))), haltFile: join(dir, 'HALT'), now,
    real: { maxOrderCents: real.maxOrderCents, maxOpenCents: real.maxOpenCents, dayLossPauseCents: real.dayLossPauseCents, buyTaxBps: TAX }, sessionOpen: () => true,
    writeHold: guard.heldReason });
  for (let i = 0; i < 9; i++) {
    await journal.submitOpen({ open: async () => ({ orderId: 13_980_000 + i }) }, { symbol: 'VOD.L', instrument: etoroKey(7200 + i), units: 10, limitRate: 68.2, stopLossRate: 64, takeProfitRate: 74 });
  }
  // The tenth was written, and the connection dropped before eToro answered: no order number.
  await journal.submitOpen({ open: async () => { throw new Error('socket hang up'); } }, { symbol: 'VOD.L', instrument: etoroKey(7300), units: 10, limitRate: 68.2, stopLossRate: 64, takeProfitRate: 74 });
  assert.deepEqual(journal.ordersSince(['open'], '1970-01-01T00:00:00.000Z', 20).map(intent => intent.state).filter(state => state !== 'accepted'), ['unknown']);
  assert.equal(guard.sentOrders(), 9);
  assert.equal(guard.approvalsNeeded(), true);
  // The next order, a close of an own position, goes out over eToro's request queue only once a person approves it.
  const { broker, writes } = queuedBroker(clock);
  const market = { instrument: VOD, exchangeOpen: true, currentlyTradable: true };
  const position = { positionId: 3_384_520_391, instrument: VOD, symbol: 'VOD.L', valueCents: 4_000 };
  const unapproved = await engine.placeClose(journal, broker, position, market, 'ordinary', () => guard.beforeClose(position));
  assert.deepEqual([unapproved.intent, writes()], [null, []]);
  assert.match((unapproved as { reason?: string }).reason ?? '', /needs a person's approval/);
  const asked = store.request(now(), 600_000, { kind: 'close', symbol: 'VOD.L', instrument: VOD, positionId: position.positionId, costCents: 4_000, units: null })!;
  assert.equal(store.decide(now(), asked.approval.id, asked.token, true, 'dashboard').ok, true);
  assert.equal((await engine.placeClose(journal, broker, position, market, 'ordinary', () => guard.beforeClose(position))).intent?.state, 'accepted');
  assert.deepEqual(writes(), [CLOSE_WRITE(3_384_520_391)]);
  // That approved close is the tenth order eToro answered, so the first ten are done.
  assert.deepEqual([guard.sentOrders(), guard.approvalsNeeded()], [10, false]);
  assert.equal(await guard.beforeClose({ positionId: 3_384_520_392, instrument: VOD }), null);
});

test('Spec regular hours: a Real close or buy approved in session is not written once the session reads closed at the write', async t => {
  const { dir, keep } = scratch(t);
  const { risk, real } = loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH);
  let open = true;
  const engine = createRiskEngine({ config: risk, store: keep(openRiskStore(join(dir, 'risk.sqlite'))), haltFile: join(dir, 'HALT'), now: () => AT,
    real: { maxOrderCents: real.maxOrderCents, maxOpenCents: real.maxOpenCents, dayLossPauseCents: real.dayLossPauseCents, buyTaxBps: TAX }, sessionOpen: () => open });
  const journal = keep(openJournal(join(dir, 'orders.sqlite'), () => AT));
  const written: string[] = [];
  const broker = {
    close: async (positionId: number, _instrument: string, _requestId: string, guard?: () => void) => { guard?.(); written.push(`close ${positionId}`); return { orderId: 13_904_638 }; },
    open: async (order: { symbol: string }, _requestId: string, guard?: () => void) => { guard?.(); written.push(`buy ${order.symbol}`); return { orderId: 13_902_598 }; },
  };
  const market = { instrument: VOD, exchangeOpen: true, currentlyTradable: true };
  const position = (positionId: number) => ({ positionId, instrument: VOD, symbol: 'VOD.L', valueCents: 4_000 });
  // The market gate read the session open; by the write it has closed.
  open = false;
  const late = await engine.placeClose(journal, broker as never, position(3_384_520_391), market);
  assert.deepEqual([late.intent?.state, written], ['refused', []]);
  assert.match(late.intent?.detail ?? '', /VOD.L regular session is not open at the write/);
  const input = inputs();
  input.stock.quote!.at = new Date(AT.getTime() - 5_000).toISOString();
  input.account.at = new Date(AT.getTime() - 20_000).toISOString();
  input.account.equityCents = 25_000;
  input.account.cashCents = 25_000;
  const buy = await engine.placeBuy(journal, broker as never, { side: 'buy', symbol: 'AAPL', instrument: etoroKey(1001), notionalCents: 4_000, limitRate: 238.5 },
    { account: input.account, stock: input.stock, plan: input.plan });
  assert.deepEqual([buy.verdict.approved, buy.intent?.state, written], [true, 'refused', []]);
  // Open at the write, both go.
  open = true;
  assert.equal((await engine.placeClose(journal, broker as never, position(3_384_520_392), market)).intent?.state, 'accepted');
  assert.deepEqual(written, ['close 3384520392']);
});