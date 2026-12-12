import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { readFromReplay } from '../src/broker/adapters/ibkr/sdk-reader.ts';
import type { ReplayScript } from '../src/broker/adapters/ibkr/sdk-reader.ts';

// One read of an account summary and its positions, orders and executions from recorded replies, through the
// SDK adapter and its read-only view. It takes no order, loop or credential option and opens no connection.
const { values } = parseArgs({ options: { replay: { type: 'string' } }, strict: true });
if (!values.replay) throw new Error('--replay must name a local recorded-replies JSON file');
const script = JSON.parse(readFileSync(values.replay, 'utf8')) as ReplayScript;
if (!script || typeof script.account !== 'string' || typeof script.replies !== 'object') throw new Error('Invalid recorded replies');
console.log(JSON.stringify(await readFromReplay(script)));
