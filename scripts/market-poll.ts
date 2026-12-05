// Polls eToro Demo market data, Finnhub company news and SEC EDGAR filings for the watchlist into
// a SQLite file, for the given number of minutes. It reads only; it sends no order.
//   node scripts/market-poll.ts [--minutes 5] [--db data/market.sqlite] [--broker-only]
// --broker-only reads eToro alone: it never looks up the Finnhub key and calls neither news feed.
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

const { values } = parseArgs({ options: { minutes: { type: 'string', default: '5' }, db: { type: 'string', default: 'data/market.sqlite' }, 'broker-only': { type: 'boolean', default: false } } });
const minutes = Number(values.minutes);
if (!Number.isFinite(minutes) || minutes <= 0) throw new Error('--minutes must be a positive number');

mkdirSync(dirname(values.db), { recursive: true });
const vault = createVault(Entry);
const readOnly = { read: vault.read, write: async (): Promise<never> => { throw new Error('The poller never writes'); } };
const broker = createEtoroBroker({ send: createTransport(), vault: readOnly });
const store = openMarketStore(values.db);
const brokerOnly = values['broker-only'];
const finnhubKey = brokerOnly ? null : readFinnhubKey(Entry, process.env);
const finnhub = finnhubKey ? createFinnhub({ getJson: createJsonGetter({ hosts: [FINNHUB_HOST] }), key: finnhubKey }) : null;
const edgar = brokerOnly ? null : createEdgar({ getJson: createJsonGetter({ hosts: [SEC_HOST] }) });
if (brokerOnly) console.log('Broker only: no news or filings are polled this run.');
else if (!finnhub) console.log('No Finnhub key: US news is not polled this run.');

const startedAt = new Date().toISOString();
const before = store.counts();
const poller = createPoller({ broker, store, stocks: WATCHLIST, finnhub, edgar });
console.log(`Polling for ${minutes} minutes from ${startedAt} into ${values.db}`);
await poller.runUntil(Date.now() + minutes * 60_000);

const after = store.counts();
console.log('Rows added: ' + Object.keys(after).map(table => `${table} +${after[table] - before[table]}`).join(', '));
const log = store.db.prepare('SELECT at, source, target, ok, detail FROM fetch_log WHERE at >= ? ORDER BY seq').all(startedAt) as Record<string, any>[];
for (const row of log) console.log(`${row.at} ${row.ok ? 'ok  ' : 'FAIL'} ${row.source} ${row.target}: ${row.detail ?? ''}`);
if (log.some(row => !row.ok)) process.exitCode = 1;
store.close();
