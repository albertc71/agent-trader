import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createOfflineIbkrEngine } from '../src/broker/adapters/ibkr/offline-engine.ts';
import type { RecordedReadInput } from '../src/broker/adapters/ibkr/recorded-runtime.ts';

const { values } = parseArgs({ options: { input: { type: 'string' } }, strict: true });
if (!values.input) throw new Error('--input must name a local recorded-answer JSON file');
const input: unknown = JSON.parse(readFileSync(values.input, 'utf8'));
if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid recorded-answer input');
const engine = createOfflineIbkrEngine(input as RecordedReadInput);
try {
  console.log(JSON.stringify({ mode: 'offline', orders: 'disabled', account: engine.readAccount() }));
} finally {
  engine.close();
}
