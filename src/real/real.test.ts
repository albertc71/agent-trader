// Intent: the Real engine's goal. Real caps in their own config, refused if looser; eToro's costs
// asked before each buy, refused above a 0.5% spread or 1% total cost with London's stamp duty
// counted; each of the first 10 Real buys approved by a person on the dashboard with a single-use
// token, Origin and CSRF checks and a 10-minute expiry; five rejections in a row switch HALT on;
// stores stamped with their environment and refused by the other; one Real engine per computer.
// eToro answers are shaped as eToro's documentation shows them for the Real account.
import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { etoroKey } from '../broker/adapters/etoro/venue.ts';
import { claimStore, EnvironmentMismatchError } from '../environment.ts';
import { createDashboardServer } from '../loop/dashboard.ts';
import { createRuntime, EngineLockedError } from '../loop/runtime.ts';
import { openJournal } from '../orders/journal.ts';
import { DEFAULT_REAL_CONFIG_PATH, loadRealRiskConfig, parseRealRiskConfig } from './config.ts';
import { judgeCosts, createRealGuard } from './guard.ts';
import { openRealStore } from './store.ts';
import { LONDON_OPEN, openRealService, type StubState } from './test-service.ts';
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
});

const BUY = { symbol: 'AAPL', instrument: etoroKey(1001), costCents: 4_000, units: 0.1677, limitRate: 238.5 };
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
  assert.equal(store.useApproved(later(4000), BUY.instrument)?.state, 'used');
  assert.equal(store.useApproved(later(5000), BUY.instrument), null);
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
  const guard = createRealGuard({ limits: real, buyTaxBps: TAX, store, journal, now: () => now,
    broker: { quoteCosts: async () => ({ charges: [usd('marketSpread', 0.08)] }) } });
  const order = { symbol: 'AAPL', instrument: BUY.instrument, units: 0.1677, limitRate: 238.5, stopLossRate: 220, takeProfitRate: 260 };
  assert.equal(guard.approvalsNeeded(), true);
  assert.match((await guard.beforeSend(order, 4_000))!, /needs a person's approval/);
  const opened = store.request(now, 600_000, BUY)!;
  store.decide(now, opened.approval.id, opened.token, true, 'dashboard');
  assert.match((await guard.beforeSend(order, 4_001))!, /over the US\$40.00 approved/);
  // The refused attempt used the approval; a new one is needed.
  const again = store.request(now, 600_000, BUY)!;
  store.decide(now, again.approval.id, again.token, true, 'dashboard');
  assert.equal(await guard.beforeSend(order, 3_990), null);
  assert.equal(store.useApproved(now, BUY.instrument), null);
  const kept = store.costQuotes();
  assert.equal(kept.length, 3);
  assert.deepEqual([kept[0].spreadBps, kept[0].verdict], [21, 'within limits']);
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
      if (rejected === 5) assert.match(JSON.stringify(service.getState().killSwitch), /5 buys rejected by eToro in a row/);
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
});

test('Spec engines: a second Real engine on one computer is refused, and a Real engine refuses a Demo data folder', async t => {
  const { dir } = scratch(t);
  const fixturesPath = join(dir, 'fixtures.json');
  writeFileSync(fixturesPath, JSON.stringify({ now: '2026-12-07T10:00:00.000Z', portfolio: { cashCents: 25_000, heldOrders: [], positions: [] } }));
  const machineLockDir = join(dir, 'machine');
  const options = (data: string, environment: 'demo' | 'real') => ({ environment, dataDir: join(dir, data), machineLockDir, fixturesPath, log: () => {},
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
  const runtime = await createRuntime({ environment: 'real', dataDir: join(dir, 'data-real'), machineLockDir: join(dir, 'machine'), fixturesPath, log: () => {},
    riskConfigPath: DEFAULT_REAL_CONFIG_PATH, plannerConfigPath, llmConfigPath: 'config/llm.json' });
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