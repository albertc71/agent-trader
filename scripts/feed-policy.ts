import { parseArgs } from 'node:util';
import { readFeedPolicy, setFeedPolicy } from '../src/market/feed-policy.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { data: { type: 'string', default: 'data' } } });
const [command = 'show'] = positionals;
if (positionals.length > 1 || (command !== 'show' && command !== 'tiingo' && command !== 'legacy')) throw new Error('Use show, tiingo or legacy');
if (command === 'show') console.log(JSON.stringify(readFeedPolicy(values.data)));
else {
  const policy = setFeedPolicy(values.data, command as 'tiingo' | 'legacy');
  console.log(JSON.stringify(policy));
}
