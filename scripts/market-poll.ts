// Polls eToro Demo market data, Finnhub company news and SEC EDGAR filings for the watchlist into
// a SQLite file, for the given number of minutes. It reads only; it sends no order.
//   node scripts/market-poll.ts [--minutes 5] [--db data/market.sqlite] [--broker-only | --sec-only | --news-only]
// --broker-only reads eToro alone: it never looks up the Finnhub key and calls neither news feed.
// --sec-only reads SEC filings once for the US stocks and nothing else, and prints when each SEC
// request started and the User-Agent it carried.
// --news-only reads Finnhub news once for the US stocks and nothing else, and prints for each stock
// how many items it read, how many were new and how many were seen again.
// Every eToro request prints when it started, after waiting for its rate budget, repeats included;
// the log lines after it give each call's result, under the time it was asked for. A start and the
// result of the call it belongs to carry the same call number.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { Entry } from '@napi-rs/keyring';
import { createVault, readFinnhubKey } from '../src/secrets.ts';
import { createTransport } from '../src/broker/adapters/etoro/transport.ts';
import type { RequestStart } from '../src/broker/budget.ts';
import { createEtoroBroker } from '../src/broker/adapters/etoro/broker.ts';
import { openMarketStore } from '../src/market/store.ts';
import { currentCall } from '../src/market/poller.ts';
import { runMarketPoll } from '../src/market/providers.ts';
import type { PollMode } from '../src/market/providers.ts';
import { createJsonGetter } from '../src/news/http.ts';
import { createFinnhub, FINNHUB_HOST } from '../src/news/finnhub.ts';
import { createEdgar, createSubmissionsGetter } from '../src/news/edgar.ts';
import { WATCHLIST } from '../src/watchlist.ts';
import { refuseRecordedIbkrStores } from '../src/environment.ts';

const { values } = parseArgs({ options: { minutes: { type: 'string', default: '5' }, db: { type: 'string', default: 'data/market.sqlite' },
  'broker-only': { type: 'boolean', default: false }, 'sec-only': { type: 'boolean', default: false }, 'news-only': { type: 'boolean', default: false } } });
const minutes = Number(values.minutes);
if (!Number.isFinite(minutes) || minutes <= 0) throw new Error('--minutes must be a positive number');
const chosen = (['broker-only', 'sec-only', 'news-only'] as const).filter(flag => values[flag]);
if (chosen.length > 1) throw new Error(`Choose one of --broker-only, --sec-only and --news-only, not ${chosen.join(' and ')}`);
const mode: PollMode = chosen[0] ?? 'all';

refuseRecordedIbkrStores([values.db]);
mkdirSync(dirname(values.db), { recursive: true });
const store = openMarketStore(values.db);
const brokerStarts: (RequestStart & { call: number | null })[] = [];
// Each SEC request's start and the User-Agent it carried, to show the request rate and the header.
const secStarts: { at: string; path: string; userAgent: string }[] = [];
const make = {
  finnhubKey: () => readFinnhubKey(Entry, process.env),
  broker: () => {
    const vault = createVault(Entry);
    const readOnly = { read: vault.read, write: async (): Promise<never> => { throw new Error('The poller never writes'); } };
    return createEtoroBroker({ send: createTransport({ onRequestStart: start => brokerStarts.push({ ...start, call: currentCall() }) }), vault: readOnly });
  },
  finnhub: (key: string) => createFinnhub({ getJson: createJsonGetter({ hosts: [FINNHUB_HOST] }), key }),
  edgar: () => {
    const secGet = createSubmissionsGetter();
    return createEdgar({ getJson: (url, headers) => { secStarts.push({ at: new Date().toISOString(), path: url.pathname, userAgent: headers['user-agent'] ?? '' }); return secGet(url, headers); } });
  },
};
const say = (line: string) => console.log(line);
say({ all: `Polling for ${minutes} minutes`, 'broker-only': `Broker only: no news or filings, for ${minutes} minutes`,
  'sec-only': 'SEC only: one round of filings, no eToro or Finnhub calls', 'news-only': 'News only: one round of Finnhub news, no eToro or SEC calls' }[mode]);

const startedAt = new Date().toISOString();
const before = store.counts();
say(`Started ${startedAt}, into ${values.db}`);
await runMarketPoll({ mode, minutes, make, store, stocks: WATCHLIST, say });

const after = store.counts();
say('Rows added: ' + Object.keys(after).map(table => `${table} +${after[table] - before[table]}`).join(', '));
for (const start of brokerStarts) say(`${new Date(start.at).toISOString()} call ${start.call ?? '-'} etoro request start ${start.method} ${start.path}${start.attempt > 1 ? ` (attempt ${start.attempt})` : ''}`);
const log = store.db.prepare('SELECT at, source, target, ok, detail, call_id FROM fetch_log WHERE at >= ? ORDER BY seq').all(startedAt) as Record<string, any>[];
for (const row of log) say(`${row.at} ${row.call_id ? `call ${row.call_id} ` : ''}${row.ok ? 'ok  ' : 'FAIL'} ${row.source} ${row.target}: ${row.detail ?? ''}`);
// The open flags this run recorded, which inside each exchange's regular hours decide which stocks are
// quoted every 30 seconds.
const flags = store.db.prepare(`SELECT f.at, i.symbol, f.open, f.source FROM session_flags f JOIN instruments i ON i.instrument_id = f.instrument_id
  WHERE f.at >= ? ORDER BY f.seq`).all(startedAt) as Record<string, any>[];
for (const row of flags) say(`${row.at} flag ${row.symbol}: ${row.open === null ? 'no flag' : row.open ? 'open' : 'closed'} (${row.source})`);
for (const start of secStarts) say(`${start.at} sec request start ${start.path} User-Agent: ${start.userAgent}`);
if (log.some(row => !row.ok)) process.exitCode = 1;
store.close();
