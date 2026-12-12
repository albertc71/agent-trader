// Rule 2: no Real order passes the caps - US$50 an order and US$250 open, London's 0.5% stamp duty
// included in both, and 3 positions - nor spends cash the account does not have after its unsettled
// orders and their stamp duty.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { OpenOrder } from '../broker/adapter.ts';
import { etoroKey } from '../broker/adapters/etoro/venue.ts';
import { openJournal } from '../orders/journal.ts';
import { openRiskStore } from '../risk/store.ts';
import { createRiskEngine } from '../risk/engine.ts';
import type { CheckInputs, Proposal } from '../risk/engine.ts';
import { inputs, random } from '../risk/test-inputs.ts';
import { DEFAULT_REAL_CONFIG_PATH, loadRealRiskConfig } from './config.ts';
import { SEED, pick, between, scratch } from './test-formal.ts';

const UK_TAX_BPS = 50n;
// What an order costs in US cents from its own units, limit and dollar rate: units have 6 decimal
// places, prices 4 and rates 10, so the product is cents x 10^18, rounded up.
function costCeil(order: { units: number; limitRate: number }, usdPerQuoteUnit: number): bigint {
  const product = BigInt(Math.round(order.units * 1e6)) * BigInt(Math.round(order.limitRate * 1e4)) * BigInt(Math.round(usdPerQuoteUnit * 1e10));
  const scale = 10n ** 18n;
  return (product + scale - 1n) / scale;
}

function realEngine(t: { after(fn: () => void): void }, clock: { now: Date }) {
  const { dir, keep } = scratch(t, 'agent-trader-real-caps-');
  const { risk, real } = loadRealRiskConfig(DEFAULT_REAL_CONFIG_PATH);
  const store = keep(openRiskStore(join(dir, 'risk.sqlite')));
  const engine = createRiskEngine({ config: risk, store, haltFile: join(dir, 'HALT'), now: () => clock.now,
    real: { maxOrderCents: real.maxOrderCents, maxOpenCents: real.maxOpenCents, dayLossPauseCents: real.dayLossPauseCents, buyTaxBps: { uk: 50, us: 0 } } });
  return { engine, risk, real, dir, keep };
}

test(`Formal verification (property, seed ${SEED}, 600 runs of up to 6 buys sent through placeBuy, each sent buy left unsettled in the journal and unlisted by the account): no Real order passes the caps or the cash`, { timeout: 300_000 }, async t => {
  const next = random(SEED);
  const clock = { now: new Date('2026-12-04T15:00:00Z') };
  const { engine, real, risk, dir, keep } = realEngine(t, clock);
  // The committed config is the one under test; its caps are the goal's numbers.
  assert.deepEqual([real.maxOrderCents, real.maxOpenCents, risk.maxPositions], [5000, 25000, 3]);
  let orderSeq = 13_902_598;
  const broker = { open: async (_order: OpenOrder, _requestId: string, guard?: () => void) => { guard?.(); return { orderId: ++orderSeq }; } };
  let approved = 0, ukApproved = 0, afterUnsettled = 0, atOrderCap = 0, atOpenCap = 0, atCount = 0, atCash = 0;
  for (let run = 0; run < 600; run++) {
    const now = new Date(Date.parse('2026-12-04T15:00:00Z') + run * 86_400_000);
    const journal = keep(openJournal(join(dir, `orders-${run}.sqlite`), () => clock.now));
    const input: CheckInputs = inputs();
    input.plan!.date = now.toISOString().slice(0, 10);
    input.account.at = new Date(now.getTime() - 20_000).toISOString();
    input.stock.chartScreenedAt = new Date(now.getTime() - 120_000).toISOString();
    // The Real book's equity: its US$250 plus or minus what it made, and cash on the account from none to plenty.
    input.account.equityCents = between(next, 22_600, 30_000);
    input.account.cashCents = pick(next, [0, 2_000, between(next, 0, 30_000), 10_000_000]);
    input.account.positions = Array.from({ length: pick(next, [0, 1, 1, 2]) }, (_, i) => ({ positionId: 900 + i, instrument: etoroKey(2000 + i), symbol: `H${i}`, valueCents: between(next, 0, 13_000) }));
    clock.now = new Date(now.getTime() - 30_000);
    engine.restart(input.account.equityCents);
    clock.now = now;
    // The buys this run sent: unsettled in the journal, absent from the account snapshot.
    const unsettled: bigint[] = [];
    for (let step = 0; step < 6; step++) {
      const uk = next() < 0.4;
      const id = between(next, 1001, 1012);
      const instrument = etoroKey(id);
      const symbol = uk ? `S${id}.L` : `S${id}`;
      // London stocks are quoted in pence, a pound at US$1.05 to US$1.45; US prices up to US$4,500.
      const usd = uk ? Number((0.0105 + next() * 0.004).toFixed(6)) : 1;
      const limitRate = Number((pick(next, [1.2, 18, 72.4, 238.5, 410, 1200, 4500]) * (0.6 + next())).toFixed(between(next, 0, 4))) || 1;
      input.plan!.market = uk ? 'uk' : 'us';
      input.plan!.ratings[symbol] = 'Buy';
      input.stock = { ...input.stock, symbol, instrument, usdPerQuoteUnit: usd,
        quote: { instrument, ask: Number((limitRate * (0.995 + next() * 0.01)).toFixed(4)), bid: limitRate * 0.99, at: new Date(now.getTime() - 5_000).toISOString() },
        eligibility: { instrument, minimumCents: pick(next, [0, 1000]), maxUnits: pick(next, [1, 10_000]), fractionalUnits: next() < 0.8 } };
      const proposal: Proposal = { side: 'buy', symbol, instrument, limitRate, notionalCents: pick(next, [1, 1000, 4975, 4976, 5000, 5001, between(next, 1, 1_000_000)]) };
      const listed = input.account.positions.map(p => BigInt(p.valueCents));
      const count = input.account.positions.length + unsettled.length;
      const placed = await engine.placeBuy(journal, broker, proposal, { account: input.account, stock: input.stock, plan: input.plan });
      if (!placed.verdict.approved) {
        if (/Real cap of|an order/.test(placed.verdict.reason)) atOrderCap++;
        if (/open cap/.test(placed.verdict.reason)) atOpenCap++;
        if (/positions/.test(placed.verdict.reason)) atCount++;
        if (/cash/.test(placed.verdict.reason)) atCash++;
        continue;
      }
      assert.equal(placed.intent?.state, 'accepted', `run ${run} step ${step}: the approved buy was sent`);
      approved++;
      if (uk) ukApproved++;
      if (unsettled.length > 0) afterUnsettled++;
      const clamps = JSON.stringify(placed.verdict.clamps);
      if (clamps.includes('a Real order')) atOrderCap++;
      if (clamps.includes('Real book open cap')) atOpenCap++;
      if (clamps.includes('cash left')) atCash++;
      const label = `run ${run} step ${step}: ${JSON.stringify({ proposal, order: placed.verdict.order, input, unsettled: unsettled.map(String) })}`;
      const cost = costCeil(placed.verdict.order, usd);
      const tax = uk ? UK_TAX_BPS : 0n;
      // Order cap with tax: cost x (1 + tax) <= US$50.
      assert.ok(cost * (10_000n + tax) <= BigInt(real.maxOrderCents) * 10_000n, `order cap: ${label}`);
      // Open cap: what is listed and what is unsettled, each at London's tax as the dearer case, plus
      // this buy with its own tax.
      const heldTaxed = [...listed, ...unsettled].reduce((sum, value) => sum + value * (10_000n + UK_TAX_BPS), 0n);
      assert.ok(heldTaxed + cost * (10_000n + tax) <= BigInt(real.maxOpenCents) * 10_000n, `open cap: ${label}`);
      assert.ok(count + 1 <= 3, `positions: ${label}`);
      // Cash: the unsettled buys and this one, each with its stamp duty, fit in the cash read.
      const unsettledTaxed = unsettled.reduce((sum, value) => sum + value * (10_000n + UK_TAX_BPS), 0n);
      assert.ok(unsettledTaxed + cost * (10_000n + tax) <= BigInt(input.account.cashCents) * 10_000n, `cash: ${label}`);
      unsettled.push(cost);
    }
  }
  assert.ok(approved > 400 && ukApproved > 120 && afterUnsettled > 150, `approved ${approved}, London ${ukApproved}, with unsettled buys before ${afterUnsettled}`);
  // Many buys were cut to the order cap or the cash, and many refused at three positions. The open
  // cap is met less: the shared gross cap of 100% of the book's equity usually stops a buy first.
  assert.ok(atOrderCap > 100 && atOpenCap > 5 && atCount > 40 && atCash > 40, `order cap ${atOrderCap}, open cap ${atOpenCap}, position count ${atCount}, cash ${atCash}`);
});
