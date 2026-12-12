import test from 'node:test';
import assert from 'node:assert/strict';
import type { Proposal } from './engine.ts';
import { NOW, engineFor, random, etoro } from './test-inputs.ts';
import { SEED, pick, between, randomCase, forStock, independentCost, pendingSum } from './test-formal.ts';

test(`Formal verification (property, seed ${SEED + 1}, 500 cases of up to 12 buys): no order passes the size caps`, t => {
  const next = random(SEED + 1);
  const clock = { now: NOW };
  const { engine, config } = engineFor(t, clock);
  const perStockBps = BigInt(Math.round(config.perStockPct * 100));
  const grossBps = BigInt(Math.round(config.grossPct * 100));
  let approvals = 0, refusedAtCap = 0, halvedSteps = 0, haltedSteps = 0;
  for (let i = 0; i < 500; i++) {
    const { now, input, peak, uk } = randomCase(next, i);
    clock.now = new Date(now.getTime() - 30_000);
    engine.restart(next() < 0.7 ? input.account.equityCents : peak);
    clock.now = now;
    const equity = BigInt(input.account.equityCents);
    for (let step = 0; step < 12; step++) {
      const id = pick(next, [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010, 2000]);
      const instrument = etoro(id);
      const proposal: Proposal = { side: 'buy', symbol: `S${id}${uk ? '.L' : ''}`, instrument, limitRate: input.stock.quote!.ask,
        notionalCents: Math.max(1, pick(next, [Math.floor(input.account.equityCents / 10), between(next, 1, input.account.equityCents), 1000])) };
      input.plan!.ratings[proposal.symbol] = 'Buy';
      forStock(input, proposal);
      const held = new Set([...input.account.positions.map(item => item.instrument), ...input.pending.map(item => item.instrument)]);
      const gross = BigInt([...input.account.positions, ...input.pending].reduce((sum, item) => sum + ('valueCents' in item ? item.valueCents : item.notionalCents), 0));
      const verdict = engine.check(proposal, input);
      const label = `case ${i} step ${step}: ${JSON.stringify({ proposal, input })}`;
      if (!verdict.approved) { if (verdict.gate === 6) refusedAtCap++; if (verdict.gate === 7 && /^Halted/.test(verdict.reason)) haltedSteps++; continue; }
      approvals++;
      if (verdict.clamps.some(clamp => clamp.gate === 7)) halvedSteps++;
      const cost = independentCost(verdict.order, input.stock.usdPerQuoteUnit!).ceil;
      assert.equal(BigInt(verdict.costCents), cost, `cost: ${label}`);
      assert.ok(cost * 10_000n <= equity * perStockBps, `per stock: ${label}`);
      assert.ok((gross + cost) * 10_000n <= equity * grossBps, `gross: ${label}`);
      assert.ok(input.account.positions.length + input.pending.length + 1 <= config.maxPositions, `positions: ${label}`);
      assert.ok(!held.has(instrument), `one per stock: ${label}`);
      assert.ok(cost + BigInt(pendingSum(input)) <= BigInt(input.account.cashCents), `leverage 1: ${label}`);
      input.account.positions.push({ positionId: 10_000 + step, instrument, symbol: proposal.symbol, valueCents: verdict.costCents });
      input.account.cashCents -= verdict.costCents;
    }
  }
  assert.ok(approvals > 300 && refusedAtCap > 500, `approved ${approvals}, refused at the caps ${refusedAtCap}`);
  assert.ok(halvedSteps > 30 && haltedSteps > 20, `halved ${halvedSteps}, halted ${haltedSteps}`);
});
