import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createRecordedReadOnly } from '../src/broker/adapters/ibkr/recorded-runtime.ts';
import type { RecordedReadInput } from '../src/broker/adapters/ibkr/recorded-runtime.ts';

const { values } = parseArgs({ options: { input: { type: 'string' } }, strict: true });
if (!values.input) throw new Error('--input must name a local recorded-answer JSON file');
const input: unknown = JSON.parse(readFileSync(values.input, 'utf8'));
if (!input || typeof input !== 'object' || Array.isArray(input) || !Array.isArray((input as Record<string, unknown>).events)) {
  throw new Error('Invalid recorded-answer input');
}
const result = createRecordedReadOnly(input as RecordedReadInput).readAccount();
console.log(JSON.stringify(result));
