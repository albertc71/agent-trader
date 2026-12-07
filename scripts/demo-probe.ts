// Read-only check against eToro Demo with the Demo Read key from Credential Manager: the
// portfolio, eligibility for the watchlist, and market data for one US and one UK stock.
// It sends no order. Set PROBE_OUT to a folder to keep the parsed answers as JSON. A stock whose
// market data is incomplete is marked so and fails the run, while every answer read is still kept.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Entry } from '@napi-rs/keyring';
import { createVault } from '../src/secrets.ts';
import { createTransport } from '../src/broker/adapters/etoro/transport.ts';
import { BrokerStatusError } from '../src/broker/errors.ts';
import { createEtoroBroker } from '../src/broker/adapters/etoro/broker.ts';
import { marketDataGaps } from '../src/broker/adapters/etoro/market-data-check.ts';

const WATCHLIST = ['AAPL', 'MSFT', 'NVDA', 'AMZN', 'GOOGL', 'VOD.L', 'BARC.L', 'HSBA.L', 'BP.L', 'AZN.L'];
const MARKET_DATA = ['AAPL', 'VOD.L'];

const vault = createVault(Entry);
const readOnly = { read: vault.read, write: async (): Promise<never> => { throw new Error('The probe never writes'); } };
const broker = createEtoroBroker({ send: createTransport(), vault: readOnly });
const out: Record<string, unknown> = {};

async function step<T>(name: string, run: () => Promise<T>): Promise<T | null> {
  try {
    const value = await run();
    out[name] = value;
    return value;
  } catch (error) {
    const reason = error instanceof BrokerStatusError ? `HTTP ${error.status} ${error.detail}` : error instanceof Error ? error.message : 'failed';
    out[name] = { error: reason };
    console.log(`${name}: FAILED ${reason}`);
    process.exitCode = 1;
    return null;
  }
}

const portfolio = await step('portfolio', () => broker.portfolio());
if (portfolio) console.log(`portfolio: available cash US$${(portfolio.cashCents / 100).toFixed(2)}, ${portfolio.positions.length} open positions`);

const eligibility = await step('eligibility', () => broker.eligibility(WATCHLIST));
if (eligibility) {
  console.log('eligibility: symbol | instrument | canOpen | open positions | limit orders | canClose | quantity | units | maxUnits | minimum US$');
  for (const item of eligibility) {
    console.log(`  ${item.symbol} | ${item.instrument ?? '-'} | ${item.canOpen} | ${item.allowOpenPosition} | ${item.allowEntryOrders} | ${item.canClose} | ${item.allowedOrderQuantityType ?? '-'} | ${item.unitsQuantityType ?? '-'} | ${item.maxUnits ?? '-'} | ${item.minimumCents === null ? '-' : (item.minimumCents / 100).toFixed(2)}`);
  }
}

for (const symbol of MARKET_DATA) {
  const found = await step(`search ${symbol}`, () => broker.search(symbol));
  if (found) console.log(`search ${symbol}: ${found.map(item => `${item.instrumentId} ${item.symbol} "${item.displayName}" open=${item.isOpen} rate=${item.currentRate}`).join('; ') || 'no exact match'}`);
  const eligibilityId = broker.native(eligibility?.find(item => item.symbol === symbol)?.instrument ?? null);
  const id = found?.[0]?.instrumentId ?? eligibilityId;
  let meta = null, rate = null, daily = null;
  if (id) {
    meta = await step(`instruments ${symbol}`, () => broker.instruments([id]));
    if (meta) console.log(`instruments ${symbol}: ${JSON.stringify(meta)}`);
    rate = await step(`rates ${symbol}`, () => broker.rates([id]));
    if (rate) console.log(`rates ${symbol}: ${rate.map(item => `instrument ${item.instrumentId}${item.instrumentId === id ? ` (${symbol})` : ' (another instrument)'} ask ${item.ask} bid ${item.bid} last ${item.lastExecution} at ${item.date}`).join('; ')}`);
    daily = await step(`candles ${symbol}`, () => broker.candles(id, 'OneDay', 5));
    if (daily) console.log(`candles ${symbol} (daily, newest first): ${daily.bars.map(item => `${item.fromDate.slice(0, 10)} o${item.open} h${item.high} l${item.low} c${item.close}`).join('; ')}`);
  }
  const gaps = marketDataGaps(symbol, { search: found, eligibilityId, instruments: meta, rates: rate, candles: daily });
  out[`market data ${symbol}`] = { complete: gaps.length === 0, gaps };
  console.log(`market data ${symbol}: ${gaps.length === 0 ? 'complete' : `INCOMPLETE ${gaps.join('; ')}`}`);
  if (gaps.length > 0) process.exitCode = 1;
}

if (process.env.PROBE_OUT) writeFileSync(join(process.env.PROBE_OUT, 'demo-probe.json'), JSON.stringify(out, null, 2));
