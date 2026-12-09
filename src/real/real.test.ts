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
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { etoroKey } from '../broker/adapters/etoro/venue.ts';
import { createTransport } from '../broker/adapters/etoro/transport.ts';
import { routesFor } from '../broker/adapters/etoro/routes.ts';
import { NotSentError } from '../broker/errors.ts';
import { scriptedRequest } from '../broker/test-request.ts';
import { claimStore, claimStores, EnvironmentMismatchError } from '../environment.ts';
import { createDashboardServer } from '../loop/dashboard.ts';
import { createRuntime, EngineLockedError } from '../loop/runtime.ts';
import { openJournal } from '../orders/journal.ts';
import { DEFAULT_REAL_CONFIG_PATH, loadRealRiskConfig, parseRealRiskConfig } from './config.ts';
import { judgeCosts, createRealGuard } from './guard.ts';
import { openRealStore } from './store.ts';
import { createRiskEngine } from '../risk/engine.ts';
import { openRiskStore } from '../risk/store.ts';
import { inputs } from '../risk/test-inputs.ts';
import { LONDON_OPEN, VOD, journalOwned, openRealService, type StubState } from './test-service.ts';
import { buildRecordedBars } from '../loop/test-fixtures.ts';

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

const BUY = { kind: 'buy' as const, symbol: 'AAPL', instrument: etoroKey(1001), costCents: 4_000, units: 0.1677, limitRate: 238.5 };
const BUY_TARGET = { kind: 'buy' as const, instrument: BUY.instrument };
const fits = () => null;
const AT = new Date('2026-12-04T15:00:00Z');
const later = (ms: number) => new Date(AT.getTime() + ms);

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
  assert.match((await guard.beforeSend(order, 4_000))!, /needs a person's approval/);
  const approve = () => { const made = store.request(now, 600_000, BUY)!; store.decide(now, made.approval.id, made.token, true, 'dashboard'); return made; };
  // The order sent must be no larger than the one approved, in cost, units and limit; each change
  // uses the approval up, marked changed, and a fresh one is needed.
  approve();
  assert.match((await guard.beforeSend(order, 4_001))!, /over the US\$40.00 approved; it needs a fresh approval/);
  approve();
  assert.match((await guard.beforeSend({ ...order, units: 0.1678 }, 4_000))!, /more than the 0.1677 approved/);
  const changed = approve();
  assert.match((await guard.beforeSend({ ...order, limitRate: 238.51 }, 4_000))!, /above the 238.5 approved/);
  assert.equal(store.recent().find(item => item.id === changed.approval.id)?.state, 'changed');
  approve();
  // A buy within its approval goes, with the approval's deadline for the write to come before.
  assert.deepEqual(await guard.beforeSend({ ...order, units: 0.1676 }, 3_990), { approvedUntil: AT.getTime() + 600_000 });
  assert.equal(store.useApproved(now, BUY_TARGET, fits), null);
  const kept = store.costQuotes();
  assert.equal(kept.length, 5);
  assert.deepEqual([kept[0].spreadBps, kept[0].verdict], [21, 'within limits']);
  // A close's approval names its position, and goes to that position alone.
  assert.match((await guard.beforeClose({ positionId: 3_384_520_391, instrument: BUY.instrument }))!, /needs a person's approval/);
  const close = store.request(now, 600_000, { kind: 'close', symbol: 'AAPL', instrument: BUY.instrument, positionId: 3_384_520_391, costCents: 4_100, units: null })!;
  store.decide(now, close.approval.id, close.token, true, 'dashboard');
  assert.match((await guard.beforeClose({ positionId: 3_384_520_392, instrument: BUY.instrument }))!, /needs a person's approval/);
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
  assert.match((await guard.beforeSend(order, 4_000))!, /not armed/);
  assert.match((await guard.beforeClose({ positionId: 3_384_520_391, instrument: BUY.instrument }))!, /not armed/);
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

// A free local port for a test's machine lock, so it never meets a Real engine running here.
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise(resolve => server.close(resolve));
  return port;
}

test('Spec engines: a second Real engine on one computer is refused, and a Real engine refuses a Demo data folder', async t => {
  const { dir } = scratch(t);
  const fixturesPath = join(dir, 'fixtures.json');
  writeFileSync(fixturesPath, JSON.stringify({ now: '2026-12-07T10:00:00.000Z', portfolio: { cashCents: 25_000, heldOrders: [], positions: [] } }));
  const machineLockPort = await freePort();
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

test('Spec approvals: a Real engine asks before its first buy, sends nothing until a person approves, then sends it once within the caps', async t => {
  const { dir } = scratch(t);
  const fixturesPath = join(dir, 'fixtures.json');
  writeFileSync(fixturesPath, JSON.stringify(recordedAaplSession('2026-12-07T14:45:00.000Z')));
  // The recorded clock stands still at 14:45, after the US plan's 14:00-14:30 window, so the planner
  // config widens that window to an hour for the first tick to write the plan.
  const planner = JSON.parse(readFileSync('config/planner.json', 'utf8'));
  const plannerConfigPath = join(dir, 'planner.json');
  writeFileSync(plannerConfigPath, JSON.stringify({ ...planner, schedule: { ...planner.schedule, windowMinutes: 60 } }));
  const runtime = await createRuntime({ environment: 'real', dataDir: join(dir, 'data-real'), machineLockPort: await freePort(), fixturesPath, log: () => {},
    riskConfigPath: DEFAULT_REAL_CONFIG_PATH, plannerConfigPath, llmConfigPath: 'config/llm.json', armRealOrders: true });
  try {
    const { service } = runtime;
    // The first tick starts the scheduled plan in the background; the buy is weighed once it is saved.
    for (let tick = 0; tick < 5 && service.getState().real!.approvals.length === 0; tick++) {
      await service.tick();
      await new Promise(resolve => setTimeout(resolve, 20));
    }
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
test('Spec recorded runs: recorded answers with no plan fail the planning run on this computer and never reach a model provider', async t => {
  const { dir } = scratch(t);
  const fixturesPath = join(dir, 'fixtures.json');
  const { plan: _plan, ...session } = recordedAaplSession('2026-12-07T14:45:00.000Z');
  writeFileSync(fixturesPath, JSON.stringify(session));
  const planner = JSON.parse(readFileSync('config/planner.json', 'utf8'));
  const plannerConfigPath = join(dir, 'planner.json');
  writeFileSync(plannerConfigPath, JSON.stringify({ ...planner, schedule: { ...planner.schedule, windowMinutes: 60 } }));
  const runtime = await createRuntime({ environment: 'real', dataDir: join(dir, 'data-real'), machineLockPort: await freePort(), fixturesPath, log: () => {},
    riskConfigPath: DEFAULT_REAL_CONFIG_PATH, plannerConfigPath, llmConfigPath: 'config/llm.json', armRealOrders: true });
  try {
    await runtime.service.tick();
    await runtime.service.flush();
    const state = runtime.service.getState();
    const failed = state.loopEvents.filter(event => event.kind === 'error' && /Planner failed for US/.test(event.summary));
    assert.deepEqual(failed.map(event => event.detail), ['The recorded answers hold no plan']);
    assert.equal(state.plans.us, null);
  } finally {
    await runtime.close();
  }
});

// npm start's own script on recorded answers, as a person starts it: the dashboard address and the
// line saying whether Real orders are armed, read from its output.
async function startScript(args: string[]) {
  const child = spawn(process.execPath, ['scripts/start.ts', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`No dashboard address in time. Output: ${out}`)), 15_000);
    const read = (chunk: Buffer) => {
      out += chunk.toString();
      const match = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
      if (match && /Real order writes are/.test(out)) { clearTimeout(timer); resolve(match[1]); }
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('exit', code => { clearTimeout(timer); reject(new Error(`The engine exited with ${code}. Output: ${out}`)); });
  });
  const port = Number(new URL(url).port);
  const page = await (await fetch(url)).text();
  const csrf = /const CSRF_TOKEN = "([0-9a-f]+)"/.exec(page)![1];
  return {
    output: () => out,
    state: async () => (await fetch(`${url}/api/state`)).json() as Promise<any>,
    tick: () => post(port, '/api/tick', { origin: url, 'x-csrf-token': csrf }, {}),
    async stop() {
      child.removeAllListeners('exit');
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill('SIGTERM');
      await exited;
    },
  };
}

test('Spec order writes: npm start on recorded Real answers holds every order and every planner and Jev call unless started with --arm-real-orders', async t => {
  const { dir } = scratch(t);
  const fixturesPath = join(dir, 'fixtures.json');
  writeFileSync(fixturesPath, JSON.stringify(recordedAaplSession('2026-12-07T14:45:00.000Z')));
  const planner = JSON.parse(readFileSync('config/planner.json', 'utf8'));
  const plannerConfigPath = join(dir, 'planner.json');
  writeFileSync(plannerConfigPath, JSON.stringify({ ...planner, schedule: { ...planner.schedule, windowMinutes: 60 } }));
  const args = (data: string) => ['--env', 'real', '--port', '0', '--data', join(dir, data), '--fixtures', fixturesPath, '--planner-config', plannerConfigPath];

  const held = await startScript(args('held'));
  try {
    assert.match(held.output(), /Real order writes are held/);
    // A second Real engine launched on its own, with its own folder and port, meets the computer's one
    // Real lock, which is a loopback port and so names no process.
    const second = spawn(process.execPath, ['scripts/start.ts', ...args('second')], { stdio: ['ignore', 'pipe', 'pipe'] });
    let secondOut = '';
    second.stdout.on('data', chunk => { secondOut += chunk; });
    second.stderr.on('data', chunk => { secondOut += chunk; });
    // A second engine that wrongly starts is stopped, so the check fails instead of waiting forever.
    const stopLate = setTimeout(() => second.kill(), 20_000);
    const [code] = await once(second, 'exit');
    clearTimeout(stopLate);
    assert.equal(code, 1, secondOut);
    assert.match(secondOut, /A Real engine already runs on this computer, or another program holds its lock port: 127.0.0.1:47301 is held by a process whose number could not be read/);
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

  const armed = await startScript([...args('armed'), '--arm-real-orders']);
  try {
    assert.match(armed.output(), /Real order writes are ARMED/);
    let state = await armed.state();
    for (let tick = 0; tick < 5 && state.real.approvals.length === 0; tick++) {
      assert.equal((await armed.tick()).status, 200);
      await new Promise(resolve => setTimeout(resolve, 50));
      state = await armed.state();
    }
    assert.equal(state.real.ordersArmed, true);
    assert.equal(state.aiPausedFor, null);
    assert.equal(state.plans.us?.marketView, 'Recorded Real approval test');
    assert.deepEqual(state.real.approvals.map((item: { symbol: string; state: string }) => [item.symbol, item.state]), [['AAPL', 'waiting']]);
  } finally {
    await armed.stop();
  }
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
  assert.match((await guard.beforeClose({ positionId: 1, instrument: VOD }))!, /needs a person's approval/);
  state.openLookup = { state: 'rejected', executed: false };
  // The scheduled reconciliation, with no tick between, reads the rejections and switches HALT on.
  for (let wait = 0; wait < 100 && !service.getState().killSwitch.on; wait++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.match(JSON.stringify(service.getState().killSwitch), /5 orders rejected by eToro in a row/);
  // The guard refuses the next order on the count itself, whatever the switch says.
  assert.match((await guard.beforeClose({ positionId: 1, instrument: VOD }))!, /5 orders rejected by eToro in a row/);
});
test('Spec approvals: an approval spent before the eToro request queue still has to be inside its ten minutes at the write', async t => {
  const { dir, keep } = scratch(t);
  const { risk, real } = loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH);
  let clock = AT.getTime();
  const engine = createRiskEngine({ config: risk, store: keep(openRiskStore(join(dir, 'risk.sqlite'))), haltFile: join(dir, 'HALT'), now: () => new Date(clock),
    real: { maxOrderCents: real.maxOrderCents, maxOpenCents: real.maxOpenCents, dayLossPauseCents: real.dayLossPauseCents, buyTaxBps: TAX }, sessionOpen: () => true });
  const journal = keep(openJournal(join(dir, 'orders.sqlite'), () => new Date(clock)));
  const written: string[] = [];
  let queued = 0;
  const broker = {
    // The request waits its turn in the queue for `queued` ms before the final check and the write.
    close: async (positionId: number, _instrument: string, _requestId: string, guard?: () => void) => { clock += queued; guard?.(); written.push(`close ${positionId}`); return { orderId: 13_904_638 }; },
    open: async (order: { symbol: string }, _requestId: string, guard?: () => void) => { clock += queued; guard?.(); written.push(`buy ${order.symbol}`); return { orderId: 13_902_598 }; },
  };
  const market = { instrument: VOD, exchangeOpen: true, currentlyTradable: true };
  const position = (positionId: number) => ({ positionId, instrument: VOD, symbol: 'VOD.L', valueCents: 4_000 });
  const approvedFor = (ms: number) => async () => ({ approvedUntil: clock + ms });
  // A close approved with one second left, which waits two seconds in the queue, is not written.
  queued = 2_000;
  const late = await engine.placeClose(journal, broker as never, position(3_384_520_391), market, 'ordinary', approvedFor(1_000));
  assert.deepEqual([late.intent?.state, written], ['refused', []]);
  assert.match(late.intent?.detail ?? '', /approval expired before the write/);
  // A buy whose approval runs out at the moment of the write is not written either.
  queued = 0;
  const input = inputs();
  input.stock.quote!.at = new Date(clock - 5_000).toISOString();
  input.account.at = new Date(clock - 20_000).toISOString();
  input.account.equityCents = 25_000;
  input.account.cashCents = 25_000;
  const proposal = { side: 'buy' as const, symbol: 'AAPL', instrument: etoroKey(1001), notionalCents: 4_000, limitRate: 238.5 };
  const buy = await engine.placeBuy(journal, broker as never, proposal, { account: input.account, stock: input.stock, plan: input.plan }, async () => ({ approvedUntil: clock }));
  assert.deepEqual([buy.intent?.state, written], ['refused', []]);
  // Inside its time, the close goes.
  queued = 2_000;
  assert.equal((await engine.placeClose(journal, broker as never, position(3_384_520_392), market, 'ordinary', approvedFor(3_000))).intent?.state, 'accepted');
  assert.deepEqual(written, ['close 3384520392']);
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

test('Spec approvals: an order whose sending is in doubt does not count toward the first ten, so the tenth established order still needs approval', async t => {
  const { dir, keep } = scratch(t);
  const store = keep(openRealStore(join(dir, 'real.sqlite')));
  const journal = keep(openJournal(join(dir, 'orders.sqlite'), () => AT));
  const { real } = loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH);
  const guard = createRealGuard({ limits: real, buyTaxBps: TAX, store, journal, now: () => AT, ordersArmed: true, broker: { quoteCosts: async () => ({ charges: [] }) } });
  for (let i = 0; i < 9; i++) {
    await journal.submitOpen({ open: async () => ({ orderId: 13_980_000 + i }) }, { symbol: 'VOD.L', instrument: etoroKey(7200 + i), units: 10, limitRate: 68.2, stopLossRate: 64, takeProfitRate: 74 });
  }
  // The tenth was written, and the connection dropped before eToro answered: no order number.
  await journal.submitOpen({ open: async () => { throw new Error('socket hang up'); } }, { symbol: 'VOD.L', instrument: etoroKey(7300), units: 10, limitRate: 68.2, stopLossRate: 64, takeProfitRate: 74 });
  assert.deepEqual(journal.ordersSince(['open'], '1970-01-01T00:00:00.000Z', 20).map(intent => intent.state).filter(state => state !== 'accepted'), ['unknown']);
  assert.equal(guard.sentOrders(), 9);
  assert.equal(guard.approvalsNeeded(), true);
  assert.match((await guard.beforeClose({ positionId: 3_384_520_391, instrument: VOD }))!, /needs a person's approval/);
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