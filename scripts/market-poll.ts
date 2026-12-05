// Polls eToro Demo market data, Finnhub company news and SEC EDGAR filings for the watchlist into
// a SQLite file, for the given number of minutes. It reads only; it sends no order.
//   node scripts/market-poll.ts [--minutes 5] [--db data/market.sqlite] [--broker-only | --sec-only]
// --broker-only reads eToro alone: it never looks up the Finnhub key and calls neither news feed.
// --sec-only reads SEC filings once for the US stocks and nothing else, and prints when each SEC
// request started and the User-Agent it carried.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { Entry } from '@napi-rs/keyring';
import { createVault, readFinnhubKey } from '../src/secrets.ts';
import { createTransport } from '../src/broker/transport.ts';
import { createEtoroBroker } from '../src/broker/etoro.ts';
import { openMarketStore } from '../src/market/store.ts';
import { createPoller } from '../src/market/poller.ts';
import { createJsonGetter } from '../src/news/http.ts';
import { createFinnhub, FINNHUB_HOST } from '../src/news/finnhub.ts';
import { createEdgar, SEC_HOST } from '../src/news/edgar.ts';
import { WATCHLIST } from '../src/watchlist.ts';

const { values } = parseArgs({ options: { minutes: { type: 'string', default: '5' }, db: { type: 'string', default: 'data/market.sqlite' }, 'broker-only': { type: 'boolean', default: false }, 'sec-only': { type: 'boolean', default: false } } });
const minutes = Number(values.minutes);
if (!Number.isFinite(minutes) || minutes <= 0) throw new Error('--minutes must be a positive number');

mkdirSync(dirname(values.db), { recursive: true });
const vault = createVault(Entry);
const readOnly = { read: vault.read, write: async (): Promise<never> => { throw new Error('The poller never writes'); } };
const broker = createEtoroBroker({ send: createTransport(), vault: readOnly });
const store = openMarketStore(values.db);
const brokerOnly = values['broker-only'];
const secOnly = values['sec-only'];
if (brokerOnly && secOnly) throw new Error('Choose --broker-only or --sec-only, not both');
let finnhubKey: string | null = null;
if (!brokerOnly && !secOnly) {
  // The news key is optional, so a Credential Manager failure stops only the Finnhub reads. Its
  // error text is not printed: it could carry the entry it failed on.
  try { finnhubKey = readFinnhubKey(Entry, process.env); } catch { console.log('The Finnhub key could not be read: US news is not polled this run.'); }
}
const finnhub = finnhubKey ? createFinnhub({ getJson: createJsonGetter({ hosts: [FINNHUB_HOST] }), key: finnhubKey }) : null;
// Each SEC request's start and the User-Agent it carried, to show the request rate and the header.
const secStarts: { at: string; path: string; userAgent: string }[] = [];
const secGet = createJsonGetter({ hosts: [SEC_HOST] });
const edgar = brokerOnly ? null : createEdgar({ getJson: (url, headers) => { secStarts.push({ at: new Date().toISOString(), path: url.pathname, userAgent: headers['user-agent'] ?? '' }); return secGet(url, headers); } });
if (brokerOnly) console.log('Broker only: no news or filings are polled this run.');
else if (secOnly) console.log('SEC only: one round of filings, no eToro or Finnhub calls.');
else if (!finnhub) console.log('No Finnhub key: US news is not polled this run.');

const startedAt = new Date().toISOString();
const before = store.counts();
const poller = createPoller({ broker, store, stocks: WATCHLIST, finnhub: secOnly ? null : finnhub, edgar });
if (secOnly) {
  console.log(`Reading SEC filings once from ${startedAt} into ${values.db}`);
  await poller.pollFilings();
} else {
  console.log(`Polling for ${minutes} minutes from ${startedAt} into ${values.db}`);
  await poller.runUntil(Date.now() + minutes * 60_000);
}

const after = store.counts();
console.log('Rows added: ' + Object.keys(after).map(table => `${table} +${after[table] - before[table]}`).join(', '));
const log = store.db.prepare('SELECT at, source, target, ok, detail FROM fetch_log WHERE at >= ? ORDER BY seq').all(startedAt) as Record<string, any>[];
for (const row of log) console.log(`${row.at} ${row.ok ? 'ok  ' : 'FAIL'} ${row.source} ${row.target}: ${row.detail ?? ''}`);
// The open flags this run recorded, which decide which stocks are quoted every 30 seconds.
const flags = store.db.prepare(`SELECT f.at, i.symbol, f.open, f.source FROM session_flags f JOIN instruments i ON i.instrument_id = f.instrument_id
  WHERE f.at >= ? ORDER BY f.seq`).all(startedAt) as Record<string, any>[];
for (const row of flags) console.log(`${row.at} flag ${row.symbol}: ${row.open === null ? 'no flag' : row.open ? 'open' : 'closed'} (${row.source})`);
for (const start of secStarts) console.log(`${start.at} sec request start ${start.path} User-Agent: ${start.userAgent}`);
if (log.some(row => !row.ok)) process.exitCode = 1;
store.close();
