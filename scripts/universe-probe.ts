// Read-only eligibility check of research universe candidates against eToro Demo, with the Demo Read
// key from Credential Manager. It sends no order. Run it in the main checkout, then pass its answer
// to the research worktree's universe command.
//   npm run probe:universe -- <symbols.txt> --out <eligibility.json>
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Entry } from '../src/keyring.ts';
import { createVault } from '../src/secrets.ts';
import { createTransport } from '../src/broker/adapters/etoro/transport.ts';
import { createEtoroBroker } from '../src/broker/adapters/etoro/broker.ts';
import { ETORO } from '../src/broker/adapters/etoro/venue.ts';
import type { Eligibility } from '../src/broker/adapter.ts';

// Symbols per eligibility request, so one long list never becomes one oversized request.
const CHUNK = 50;

const { values, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: 'string' } } });
if (!positionals[0] || !values.out) throw new Error('Name the symbols file and --out');
const symbols = [...new Set(readFileSync(positionals[0], 'utf8').split(/\s+/).map(s => s.trim().toUpperCase()).filter(Boolean))];
const vault = createVault(Entry);
const readOnly = { read: vault.read, write: async (): Promise<never> => { throw new Error('The probe never writes'); } };
const broker = createEtoroBroker({ send: createTransport(), vault: readOnly });
const eligibility: Eligibility[] = [];
for (let i = 0; i < symbols.length; i += CHUNK) eligibility.push(...await broker.eligibility(symbols.slice(i, i + CHUNK)));
writeFileSync(values.out, `${JSON.stringify({ venue: ETORO, at: new Date().toISOString(), eligibility }, null, 2)}\n`);
console.log(`${eligibility.filter(e => e.canOpen).length} of ${symbols.length} can be opened; wrote ${values.out}`);