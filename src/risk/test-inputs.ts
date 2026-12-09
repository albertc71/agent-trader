// Shared inputs for the risk engine's tests: a US$100,000 eToro Demo account, a made-up AAPL
// quote, and a plan for the US session of Friday 4 December 2026.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { instrumentKey } from '../broker/adapter.ts';
import { loadRiskConfig } from './config.ts';
import { openRiskStore } from './store.ts';
import { createRiskEngine } from './engine.ts';
import type { AccountInputs, CheckInputs, Plan, Proposal, StockInputs } from './engine.ts';

// eToro's instrument with this numeric id, by its venue-scoped key.
export const etoro = (id: number) => instrumentKey('etoro', id);

export const NOW = new Date('2026-12-04T15:00:00Z');

export const AAPL_BUY: Proposal = { side: 'buy', symbol: 'AAPL', instrument: etoro(1001), notionalCents: 400_000, limitRate: 238.5 };

// The portfolio as read 20 seconds before each check.
export const account = (): AccountInputs => ({ at: '2026-12-04T14:59:40Z', equityCents: 10_000_000, cashCents: 9_000_000, heldOrders: [], positions: [] });

export const stock = (): StockInputs => ({
  symbol: 'AAPL',
  instrument: etoro(1001),
  exchangeOpen: true,
  currentlyTradable: true,
  quote: { instrument: etoro(1001), ask: 238.53, bid: 238.41, at: '2026-12-04T14:59:30Z' },
  usdPerQuoteUnit: 1,
  eligibility: { instrument: etoro(1001), minimumCents: 1000, maxUnits: 10_000, fractionalUnits: true },
  chartCondition: true,
  entryMatch: 0.86,
  invalidated: 0.1,
  chartScreenedAt: '2026-12-04T14:57:00Z',
  news: [],
});

// Vodafone on the London session: quoted in pence, with the pound at US$1.2715, so one penny is
// US$0.012715.
export const VOD_BUY: Proposal = { side: 'buy', symbol: 'VOD.L', instrument: etoro(3001), notionalCents: 300_000, limitRate: 72.4 };
export const vodStock = (): StockInputs => ({ ...stock(), symbol: 'VOD.L', instrument: etoro(3001), quote: { instrument: etoro(3001), ask: 72.36, bid: 72.3, at: '2026-12-04T10:59:40Z' }, chartScreenedAt: '2026-12-04T10:57:00Z',
  usdPerQuoteUnit: 0.012715, eligibility: { instrument: etoro(3001), minimumCents: 1000, maxUnits: 10_000, fractionalUnits: true } });
export const VOD_NOW = new Date('2026-12-04T11:00:00Z');
// The portfolio as read 20 s before VOD_NOW.
export const vodAccount = (): AccountInputs => ({ ...account(), at: '2026-12-04T10:59:40Z' });
export const ukPlan = (): Plan => ({ ...plan(), market: 'uk' });

export const plan = (): Plan => ({ date: '2026-12-04', market: 'us', ratings: { AAPL: 'Buy', MSFT: 'Overweight', NVDA: 'Hold', 'VOD.L': 'Buy' } });

export const inputs = (): CheckInputs => ({ account: account(), stock: stock(), plan: plan(), pending: [] });

// An engine on the committed config/risk.json with its own scratch store and halt file.
// Databases the test opens are passed to keep, so they close before the folder is removed: Windows
// refuses to remove an open database.
export function engineFor(t: { after(fn: () => void): void }, clock: { now: Date } = { now: NOW }) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-risk-'));
  const open: { close(): void }[] = [];
  t.after(() => { for (const item of open.reverse()) item.close(); rmSync(dir, { recursive: true, force: true }); });
  const keep = <T extends { close(): void }>(item: T) => { open.push(item); return item; };
  const config = loadRiskConfig();
  const store = keep(openRiskStore(join(dir, 'risk.sqlite')));
  const haltFile = join(dir, 'HALT');
  const engine = createRiskEngine({ config, store, haltFile, now: () => clock.now });
  return { dir, config, store, haltFile, engine, clock, keep };
}

// Seeded generator: mulberry32.
export function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const OPEN_MARKET = (id: number) => ({ instrument: etoro(id), exchangeOpen: true, currentlyTradable: true });
export const heldPosition = (i: number) => ({ positionId: 3384520391 + i, instrument: etoro(2001 + i), symbol: `S${i}`, valueCents: 70_000 });

// The i-th of many US stocks the plan rates Buy, each with its own proposal and inputs, for tests that
// need more orders in a day than the churn brakes allow one stock (one order per stock an hour).
export function nthStock(i: number, base: () => CheckInputs = inputs): { proposal: Proposal; input: CheckInputs } {
  const symbol = `T${i}`;
  const instrument = etoro(5000 + i);
  const input = base();
  input.stock = { ...input.stock, symbol, instrument, quote: { ...input.stock.quote!, instrument }, eligibility: { ...input.stock.eligibility!, instrument } };
  input.plan = { ...input.plan!, ratings: { ...input.plan!.ratings, [symbol]: 'Buy' } };
  return { proposal: { ...AAPL_BUY, symbol, instrument, notionalCents: 10_000 }, input };
}

export const MSFT_BUY: Proposal = { ...AAPL_BUY, symbol: 'MSFT', instrument: etoro(1004) };
export const msftInputs = (snapshot: CheckInputs['account']) => {
  const { stock: aapl } = inputs();
  return { account: snapshot, plan: inputs().plan, stock: { ...aapl, symbol: 'MSFT', instrument: MSFT_BUY.instrument, quote: { ...aapl.quote!, instrument: MSFT_BUY.instrument }, eligibility: { ...aapl.eligibility!, instrument: MSFT_BUY.instrument } } };
};
