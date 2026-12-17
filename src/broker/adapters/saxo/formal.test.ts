// Formal verification for Saxo OpenAPI adapter (Part 1 of AGT-265):
// 1. Every Saxo order payload sets ManualOrder: false and every entry attaches <= 1 Stop + <= 1 Limit.
// 2. Transport enforces <= 1 order/s on POST/PATCH/DELETE /trade/v2/orders and <= 120 req/min per
//    service group (trade, port, ref, chart, dm, cs), honouring X-RateLimit-* / 429 waits, with zero write retries.
// 3. Any PreTradeDisclaimers (precheck or placement) blocks the order, fetches GET /dm/v2/disclaimers,
//    never auto-accepts, and recurring disclaimers block unattended buys.
// 4. Zero Saxo market, account, position or order data reaches any AI model request.
// 5. Unknown/409/408/5xx/timeout outcomes are never resent across restarts and reconciliations.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { buildSaxoBuyOrder, createSaxoBroker } from './broker.ts';
import { saxoRoutes } from './routes.ts';
import { createSaxoStandIn } from './stand-in.ts';
import { createSaxoTransport } from './transport.ts';
import { SAXO_SERVICE_GROUPS } from './venue.ts';
import type { SaxoServiceGroup } from './venue.ts';
import { BrokerStatusError, NotSentError } from '../../errors.ts';
import { manualClock, scriptedRequest } from '../../test-request.ts';
import { openJournal } from '../../../orders/journal.ts';
import { ORDER_GAP_MS } from '../../../risk/brakes.ts';
import { openMarketStore } from '../../../market/store.ts';
import { buildSnapshot, type Snapshot } from '../../../market/snapshot.ts';
import { buildAnalystContext, runSessionPlan } from '../../../planner/agents.ts';
import { loadPlannerConfig } from '../../../planner/config.ts';
import { createJevScreener } from '../../../jev/client.ts';
import { createLlmCaller } from '../../../llm/caller.ts';
import { SaxoModelFenceError } from '../../model-fence.ts';

function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(next: () => number, items: readonly T[]): T => items[Math.floor(next() * items.length)];
const between = (next: () => number, min: number, max: number) => min + Math.floor(next() * (max - min + 1));

// Rule 1 (property test, seed 202612151, 500 cases)
test('Formal verification (property, seed 202612151, 500 cases): every Saxo order sets ManualOrder: false and attaches <= 1 Stop + <= 1 Limit', async t => {
  const next = random(202612151);
  const standIn = createSaxoStandIn({
    instruments: [
      {
        uic: 211, symbol: 'AAPL', saxoSymbol: 'AAPL:xnas', description: 'Apple', exchangeId: 'XNAS', currency: 'USD',
        format: { Decimals: 2, TickSize: 0.01 },
      },
      {
        uic: 2568, symbol: 'VOD.L', saxoSymbol: 'VOD:xlon', description: 'Vodafone', exchangeId: 'XLON', currency: 'GBX',
        format: { Decimals: 2, TickSizeScheme: { DefaultTickSize: 0.5, Elements: [{ HighPrice: 100, TickSize: 0.05 }, { HighPrice: 500, TickSize: 0.1 }] } },
      },
    ],
  });
  const origin = await standIn.start();
  t.after(() => standIn.close());

  let simNow = Date.parse('2026-12-15T10:00:00.000Z');
  const clock = { now: () => simNow, sleep: async (ms: number) => { simNow += ms; } };
  const broker = createSaxoBroker({
    send: createSaxoTransport({ standInOrigin: origin, environment: 'sim', clock }),
    vault: { read: async () => ({ accessToken: 'tok' }), write: async () => ({ accessToken: 'tok' }) },
    environment: 'sim',
    now: () => simNow,
  });

  // 1) Pure payload builder across 400 random whole-share orders and tick schemes
  for (let i = 0; i < 400; i++) {
    const uic = pick(next, [211, 2568]);
    const limit = Number((20 + next() * 500).toFixed(4));
    const stop = Number((limit * (0.85 + next() * 0.1)).toFixed(4));
    const target = Number((limit * (1.05 + next() * 0.15)).toFixed(4));
    const units = between(next, 1, 500);
    const uuid = `9558c3ac-554e-4474-a30d-${String(i).padStart(12, '0')}`;
    const format = uic === 211
      ? { Decimals: 2, TickSize: 0.01 }
      : { Decimals: 2, TickSizeScheme: { DefaultTickSize: 0.5, Elements: [{ HighPrice: 100, TickSize: 0.05 }, { HighPrice: 500, TickSize: 0.1 }] } };
    const order = buildSaxoBuyOrder({ accountKey: 'acct-1', uic, units, limitRate: limit, stopLossRate: stop, takeProfitRate: target, format, externalReference: uuid });
    assert.equal(order.ManualOrder, false);
    assert.equal(order.OrderDuration.DurationType, 'ImmediateOrCancel');
    assert.equal(order.AssetType, 'Stock');
    assert.equal(Number.isSafeInteger(order.Amount), true);
    assert.ok(order.ExternalReference.length <= 50);
    const related = order.Orders ?? [];
    assert.ok(related.length <= 2);
    assert.equal(related.filter(r => r.OrderType === 'Stop').length <= 1, true);
    assert.equal(related.filter(r => r.OrderType === 'Limit').length <= 1, true);
    for (const r of related) {
      assert.equal(r.ManualOrder, false);
      assert.equal(r.OrderDuration.DurationType, 'GoodTillCancel');
      assert.ok(r.ExternalReference.length <= 50);
    }
  }

  // 2) Full wire path (100 operations: open, editStops, close) asserting every wire order body has ManualOrder: false
  for (let i = 0; i < 34; i++) {
    const reqBase = i * 3;
    const uuid = (k: number) => `a558c3ac-554e-4474-a30d-${String(k).padStart(12, '0')}`;
    const limit = 40 + (i % 10);
    const opened = await broker.open({ symbol: 'AAPL', instrument: 'saxo:211', units: 1, limitRate: limit, stopLossRate: limit - 2, takeProfitRate: limit + 4 }, uuid(reqBase));
    const lookup = await broker.lookupOpen({ orderId: opened.orderId, instrument: 'saxo:211' });
    assert.equal(lookup.state, 'filled');
    if (lookup.state !== 'filled') continue;
    await broker.editStops(lookup.positionId, { stopLossRate: limit - 1.5 }, uuid(reqBase + 1));
    await broker.close(lookup.positionId, 'saxo:211', uuid(reqBase + 2));
  }

  const writeReqs = standIn.state.requests.filter(r => (r.method === 'POST' || r.method === 'PATCH') && r.path === '/trade/v2/orders');
  assert.ok(writeReqs.length >= 100);
  for (const req of writeReqs) {
    const body = req.body as Record<string, any>;
    assert.equal(body.ManualOrder, false, `ManualOrder !== false on ${req.method} ${req.path}`);
    if (Array.isArray(body.Orders)) {
      assert.ok(body.Orders.filter((o: any) => o.OrderType === 'Stop').length <= 1);
      assert.ok(body.Orders.filter((o: any) => o.OrderType === 'Limit').length <= 1);
      for (const child of body.Orders) assert.equal(child.ManualOrder, false);
    }
  }
});

// Rule 2 (property test, seed 202612152, 400 steps across all 6 service groups and order writes)
test('Formal verification (property, seed 202612152, 400 interleaved steps): <= 1 order/s, <= 120 req/min per group, zero write retries', { timeout: 30_000 }, async () => {
  const next = random(202612152);
  const clock = manualClock(1_000_000);
  const starts: { group: SaxoServiceGroup; orderWrite: boolean; at: number }[] = [];
  let writeAttempts = 0;

  const groupPaths: Record<SaxoServiceGroup, () => ReturnType<typeof saxoRoutes.clientsMe>> = {
    trade: () => saxoRoutes.infoPrices([211]),
    port: () => saxoRoutes.positionsMe('acct-1'),
    ref: () => saxoRoutes.instrumentDetail(211),
    chart: () => saxoRoutes.charts(211, 'OneDay', 10),
    dm: () => saxoRoutes.disclaimers({ uic: 211 }),
    cs: () => saxoRoutes.orderActivities({ accountKey: 'acct-1' }),
  };

  const { request } = scriptedRequest(entry => {
    const path = entry.url.pathname.replace('/sim/openapi', '');
    const orderWrite = (entry.method === 'POST' || entry.method === 'PATCH' || entry.method === 'DELETE') && path.startsWith('/trade/v2/orders') && !path.endsWith('/precheck');
    const group: SaxoServiceGroup = path.startsWith('/port/') ? 'port' : path.startsWith('/ref/') ? 'ref' : path.startsWith('/chart/') ? 'chart' : path.startsWith('/dm/') ? 'dm' : path.startsWith('/cs/') ? 'cs' : 'trade';
    starts.push({ group, orderWrite, at: clock.now() });
    const rlHeaders: Record<string, string> = {
      'x-ratelimit-appday-remaining': '9999990',
      'x-ratelimit-appday-reset': '82119',
    };
    if (!orderWrite && next() < 0.08) {
      rlHeaders['x-ratelimit-session-remaining'] = '0';
      rlHeaders['x-ratelimit-session-reset'] = '2';
    }
    if (orderWrite) {
      writeAttempts++;
      if (next() < 0.2) return { status: 429, headers: { 'x-ratelimit-sessionorders-remaining': '0', 'x-ratelimit-sessionorders-reset': '2', ...rlHeaders }, body: '{}' };
      return { status: 201, headers: { 'x-ratelimit-sessionorders-remaining': '0', 'x-ratelimit-sessionorders-reset': '1', ...rlHeaders }, body: '{"OrderId":"1"}' };
    }
    if (next() < 0.15) return { status: 429, headers: { 'retry-after': '1', ...rlHeaders }, body: '{}' };
    return { status: 200, headers: rlHeaders, body: '{"Data":[]}' };
  });

  const send = createSaxoTransport({ request, standInOrigin: 'http://127.0.0.1:1', clock, environment: 'sim' });
  const creds = { accessToken: 'tok' };
  let writesSent = 0;

  for (let step = 0; step < 400; step++) {
    const isWrite = next() < 0.2;
    let p: Promise<unknown>;
    if (isWrite) {
      writesSent++;
      const kind = between(next, 0, 2);
      const req = kind === 0 ? saxoRoutes.placeOrder() : kind === 1 ? saxoRoutes.editOrder() : saxoRoutes.cancelOrders([1], 'acct-1');
      p = send({ ...req, credentials: creds, requestId: `b558c3ac-554e-4474-a30d-${String(step).padStart(12, '0')}`, body: {} }).catch(() => undefined);
    } else {
      const g = pick(next, SAXO_SERVICE_GROUPS);
      p = send({ ...groupPaths[g](), credentials: creds }).catch(() => undefined);
    }

    let done = false;
    void p.then(() => { done = true; });
    for (let guard = 0; guard < 100 && !done; guard++) {
      await tick();
      if (!done && clock.sleeping > 0) clock.advance(1_000);
    }
    await p;
    if (next() < 0.3) clock.advance(between(next, 50, 500));
  }

  // Zero write retries: every logical write sent exactly once
  assert.equal(writeAttempts, writesSent);

  // Rolling 1-second window for order writes
  const orderTimes = starts.filter(s => s.orderWrite).map(s => s.at);
  for (let i = 1; i < orderTimes.length; i++) {
    assert.ok(orderTimes[i] - orderTimes[i - 1] >= 1_000, `Two order writes within 1 s: ${orderTimes[i - 1]} and ${orderTimes[i]}`);
  }

  // Rolling 60-second window <= 120 per service group
  for (const group of SAXO_SERVICE_GROUPS) {
    const times = starts.filter(s => s.group === group).map(s => s.at);
    for (let i = 0; i < times.length; i++) {
      const windowCount = times.filter(t => t > times[i] - 60_000 && t <= times[i]).length;
      assert.ok(windowCount <= 120, `Group ${group} exceeded 120 req/min: ${windowCount}`);
    }
  }
});

// Rule 3 (bounded check: all combinations of PreTradeDisclaimers source x follow-up)
test('Formal verification (bounded, 12 disclaimer combinations): any PreTradeDisclaimers blocks, fetches GET /dm/v2/disclaimers, never auto-accepts, and blocks unattended buys', async t => {
  const sources = ['precheck-body', 'precheck-error', 'placement-error'] as const;
  const followUpModes = ['still-present', 'cleared-on-server'] as const;
  const tokenVariants = ['single-token', 'multi-token'] as const;
  let cases = 0;

  for (const source of sources) {
    for (const followUp of followUpModes) {
      for (const variant of tokenVariants) {
        cases++;
        const tokens = variant === 'single-token' ? [`tok-${cases}-a`] : [`tok-${cases}-a`, `tok-${cases}-b`];
        const ctx = `ctx-${cases}`;
        let hit = 0;
        const standIn = createSaxoStandIn({
          disclaimers: {
            211: tokens.map((tok, i) => ({ DisclaimerToken: tok, Title: `Legal ${i}`, Body: 'Read carefully' })),
          },
          onRequest: req => {
            if (req.path === '/trade/v2/orders/precheck' && (source === 'precheck-body' || source === 'precheck-error')) {
              hit++;
              if (hit === 1 || followUp === 'still-present') {
                return source === 'precheck-body'
                  ? { status: 200, body: { PreTradeDisclaimers: { DisclaimerContext: ctx, DisclaimerTokens: tokens } } }
                  : { status: 400, body: { ErrorInfo: { ErrorCode: 'PreTradeDisclaimers' }, PreTradeDisclaimers: { DisclaimerContext: ctx, DisclaimerTokens: tokens } } };
              }
            }
            if (req.method === 'POST' && req.path === '/trade/v2/orders' && source === 'placement-error') {
              hit++;
              if (hit === 1 || followUp === 'still-present') {
                return { status: 400, body: { ErrorInfo: { ErrorCode: 'PreTradeDisclaimers' }, PreTradeDisclaimers: { DisclaimerContext: ctx, DisclaimerTokens: tokens } } };
              }
            }
            return null;
          },
        });
        const origin = await standIn.start();
        const broker = createSaxoBroker({
          send: createSaxoTransport({ standInOrigin: origin, environment: 'sim' }),
          vault: { read: async () => ({ accessToken: 'tok' }), write: async () => ({ accessToken: 'tok' }) },
          environment: 'sim',
        });

        try {
          await assert.rejects(
            broker.open({ symbol: 'AAPL', instrument: 'saxo:211', units: 1, limitRate: 40, stopLossRate: 38, takeProfitRate: 42 }, `c558c3ac-554e-4474-a30d-${String(cases).padStart(12, '0')}`),
            NotSentError,
          );
          assert.equal(standIn.state.requests.filter(r => r.path === '/dm/v2/disclaimers' && r.method === 'POST').length, 0);
          const dmGets = standIn.state.requests.filter(r => r.path === '/dm/v2/disclaimers' && r.method === 'GET');
          assert.equal(dmGets.length >= 1, true);
          assert.equal(dmGets[0].query.DisclaimerTokens, tokens.join(','));
          assert.equal(standIn.state.positions.length, 0);

          // Follow-up unattended buy stays blocked for that Uic even if tokens are cleared
          await assert.rejects(
            broker.open({ symbol: 'AAPL', instrument: 'saxo:211', units: 1, limitRate: 40, stopLossRate: 38, takeProfitRate: 42 }, `d558c3ac-554e-4474-a30d-${String(cases).padStart(12, '0')}`),
            NotSentError,
          );
        } finally {
          await standIn.close();
        }
      }
    }
  }
  assert.equal(cases, 12);
  void t;
});

// Rule 4 (bounded check: all model routes x all Saxo data shapes = 0 model calls)
test('Formal verification (bounded, 24 model route x Saxo data combinations): zero Saxo data reaches any model', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'saxo-model-fence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openMarketStore(join(dir, 'market.sqlite'), 'saxo-sim');
  // node:test runs after hooks in registration order, and Windows cannot remove an open database.
  let saxoSnap: Snapshot;
  try {
    store.putInstrument('AAPL', 211, 'Apple', '2026-12-15T14:00:00.000Z');
    saxoSnap = buildSnapshot(store, { symbol: 'AAPL', market: 'US', cik: 320193 }, new Date('2026-12-15T14:35:00.000Z'));
  } finally { store.close(); }

  let modelSends = 0;
  const routes = ['claude-api', 'claude-cli', 'providers', 'jev-news', 'jev-chart', 'llm-caller'] as const;
  const payloads = [
    { kind: 'code-only-snapshot', snap: saxoSnap },
    { kind: 'saxo-key', snap: { ...saxoSnap, instrument: 'saxo:211' } },
    { kind: 'saxo-venue', snap: { ...saxoSnap, venue: 'saxo' } },
    { kind: 'saxo-account', snap: { ...saxoSnap, AccountKey: 'saxo-sim-acct-1', CashAvailableForTrading: 10000 } },
  ];

  let cases = 0;
  for (const route of routes) {
    for (const payload of payloads) {
      cases++;
      if (route === 'claude-api' || route === 'claude-cli' || route === 'providers') {
        const config = { ...loadPlannerConfig(), mode: route };
        assert.throws(() => buildAnalystContext([payload.snap as any]), SaxoModelFenceError);
        await assert.rejects(
          runSessionPlan({
            config,
            market: 'us',
            trigger: 'scheduled',
            snapshots: [payload.snap as any],
            sendApi: async () => { modelSends++; throw new Error('unexpected api send'); },
            sendCli: async () => { modelSends++; throw new Error('unexpected cli send'); },
          }),
          SaxoModelFenceError,
        );
      } else if (route === 'jev-news') {
        const jev = createJevScreener({ client: { async systemOne() { modelSends++; throw new Error('unexpected jev news'); } } });
        await assert.rejects(
          jev.screenNewsItem({
            item: { headline: 'AAPL update', summary: JSON.stringify(payload.snap), ageMinutes: 5, ageBucket: 'fresh' },
            theses: { AAPL: 'long' },
          }),
          SaxoModelFenceError,
        );
      } else if (route === 'jev-chart') {
        const jev = createJevScreener({ client: { async systemOne() { modelSends++; throw new Error('unexpected jev chart'); } } });
        await assert.rejects(
          jev.screenChart({
            symbol: 'AAPL',
            buckets: payload.snap as any,
            entry: 'breakout_above_prior_high',
            invalidation: 'below prior low',
          }),
          SaxoModelFenceError,
        );
      } else {
        const caller = createLlmCaller({
          routes: { analyst: { role: 'analyst', provider: 'openai', model: 'gpt-5', needsKey: true, effort: 'low', maxOutputTokens: 100, baseUrl: 'https://example.invalid', rates: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } } as any,
          allowFableModels: false,
          readKey: () => 'fake-key',
          purposePrefix: 'test',
          timeoutMs: 1000,
          maxOutputBytes: 4096,
          fetch: async () => { modelSends++; throw new Error('unexpected llm http'); },
        });
        await assert.rejects(
          caller.call({ role: 'analyst', name: 'test', system: 'sys', request: JSON.stringify(payload.snap), outputSchema: {} }),
          SaxoModelFenceError,
        );
      }
    }
  }
  assert.equal(cases, 24);
  assert.equal(modelSends, 0);
});

// Rule 5 (property test, seed 202612155, 250 sequences): unknown/409/408/5xx/timeout never resent across restarts
test('Formal verification (property, seed 202612155, 250 sequences across restarts & reconciliations): 409/408/5xx/timeout orders are never resent', { timeout: 60_000 }, async t => {
  const next = random(202612155);
  type Outcome = '201' | '409' | '408' | '503' | 'timeout' | '400';
  const OUTCOMES: readonly Outcome[] = ['201', '409', '408', '503', 'timeout', '400'];

  const dir = mkdtempSync(join(tmpdir(), 'saxo-never-resend-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let stats = { sent: 0, held: 0, restarts: 0, unknown409: 0 };

  for (let run = 0; run < 250; run++) {
    const runDir = join(dir, `r-${run}`);
    mkdirSync(runDir, { recursive: true });
    const dbPath = join(runDir, 'orders.sqlite');
    let nextOutcome: Outcome = '201';
    let auditState: 'none' | 'cancelled' | 'filled' = 'none';
    let orderSeq = 10_000 + run * 20;
    let simNow = Date.parse('2026-12-15T10:00:00.000Z');
    let orderWrites = 0;

    const { request } = scriptedRequest(entry => {
      const path = entry.url.pathname.replace('/sim/openapi', '');
      if (path === '/port/v1/clients/me') return { status: 200, body: '{"ClientKey":"ck"}' };
      if (path === '/port/v1/accounts/me') return { status: 200, body: '{"Data":[{"AccountKey":"ak","IsDefault":true,"Active":true}]}' };
      if (path === '/ref/v1/instruments/details/211/Stock') return { status: 200, body: '{"Uic":211,"Format":{"Decimals":2,"TickSize":0.01}}' };
      if (path === '/trade/v2/orders/precheck') return { status: 200, body: '{"EstimatedCashRequired":40}' };
      if (path === '/port/v1/orders/me') return { status: 200, body: '{"Data":[]}' };
      if (path === '/port/v1/positions/me') return { status: 200, body: '{"Data":[]}' };
      if (path === '/port/v1/closedpositions/me') return { status: 200, body: '{"Data":[]}' };
      if (path === '/cs/v1/audit/orderactivities') {
        const oid = entry.url.searchParams.get('OrderId');
        const extRef = entry.url.searchParams.get('ExternalReference');
        if (auditState === 'none' || (!oid && !extRef)) return { status: 200, body: '{"Data":[]}' };
        return {
          status: 200,
          body: JSON.stringify({
            Data: [{
              OrderId: Number(oid || (10_000 + run * 20)),
              ExternalReference: extRef ?? '',
              Uic: 211,
              Status: auditState === 'cancelled' ? 'Cancelled' : 'FinalFill',
              FilledAmount: auditState === 'cancelled' ? 0 : 1,
              ExecutionPrice: 40,
              PositionId: 77_000 + run,
            }],
          }),
        };
      }
      if (entry.method === 'POST' && path === '/trade/v2/orders') {
        orderWrites++;
        if (nextOutcome === '201') return { status: 201, body: JSON.stringify({ OrderId: String(++orderSeq), Orders: [{ OrderId: String(++orderSeq) }, { OrderId: String(++orderSeq) }] }) };
        if (nextOutcome === '400') return { status: 400, body: '{"ErrorInfo":{"ErrorCode":"InvalidOrder"}}' };
        if (nextOutcome === 'timeout') return 'network-error';
        return { status: Number(nextOutcome), body: '{"ErrorInfo":{"ErrorCode":"DuplicateOrder"}}' };
      }
      return { status: 200, body: '{}' };
    });

    const openStack = () => {
      const journal = openJournal(dbPath, () => new Date(simNow), { owner: 'saxo-sim', recoverOwnBook: true });
      const broker = createSaxoBroker({
        send: createSaxoTransport({ request, standInOrigin: 'http://127.0.0.1:1', clock: { now: () => simNow, sleep: async ms => { simNow += ms; } }, environment: 'sim' }),
        vault: { read: async () => ({ accessToken: 'tok' }), write: async () => ({ accessToken: 'tok' }) },
        environment: 'sim',
        accountKey: 'ak',
        clientKey: 'ck',
        now: () => simNow,
      });
      return { journal, broker };
    };

    let stack = openStack();
    let maybeLive = false;
    const steps = between(next, 2, 7);
    try {
      for (let s = 0; s < steps; s++) {
        const verb = pick(next, ['submit', 'submit', 'reconcile', 'restart'] as const);
        if (verb === 'restart') {
          stack.journal.close();
          stack = openStack();
          stats.restarts++;
          continue;
        }
        if (verb === 'reconcile') {
          auditState = pick(next, ['none', 'cancelled'] as const);
          await stack.journal.reconcile(stack.broker);
          // Only a confirmed cancelled order with an OrderId frees maybeLive
          const unresolved = stack.journal.unresolved();
          if (unresolved.length === 0) maybeLive = false;
          continue;
        }
        nextOutcome = pick(next, OUTCOMES);
        const beforeWrites = orderWrites;
        const intent = await stack.journal.submitOpen(stack.broker, {
          symbol: 'AAPL', instrument: 'saxo:211', units: 1, limitRate: 40, stopLossRate: 38, takeProfitRate: 42,
        }).catch(() => null);
        const didWrite = orderWrites - beforeWrites;
        assert.ok(didWrite <= 1);
        simNow += ORDER_GAP_MS + 1_000;
        if (didWrite === 0) {
          assert.equal(maybeLive, true);
          stats.held++;
        } else {
          assert.equal(maybeLive, false, `Run ${run} step ${s}: resent while previous order outcome was unknown!`);
          stats.sent++;
          if (nextOutcome !== '400') {
            maybeLive = true;
            if (nextOutcome === '409' || nextOutcome === '408' || nextOutcome === '503' || nextOutcome === 'timeout') {
              stats.unknown409++;
              assert.equal(intent?.state, 'unknown');
            }
          }
        }
      }
    } finally {
      stack.journal.close();
    }
  }
  assert.ok(stats.sent > 100 && stats.held > 100 && stats.unknown409 > 100 && stats.restarts > 50, JSON.stringify(stats));
});
