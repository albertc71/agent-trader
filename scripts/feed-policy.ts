import { parseArgs } from 'node:util';
import { readFeedPolicy, setFeedPolicy } from '../src/market/feed-policy.ts';
import { openFeedCopyRegistry } from '../src/market/feed-copy-registry.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { data: { type: 'string', default: 'data' } } });
const [command = 'show'] = positionals;
if (positionals.length > 1 || (command !== 'show' && command !== 'tiingo')) throw new Error('Use show or tiingo');
if (command === 'show') console.log(JSON.stringify(readFeedPolicy(values.data)));
else {
  if (openFeedCopyRegistry(values.data).isDisabled()) throw new Error('Feed polling is disabled after purge');
  const policy = setFeedPolicy(values.data, 'tiingo');
  console.log(JSON.stringify(policy));
}
