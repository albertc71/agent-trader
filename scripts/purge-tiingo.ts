import { parseArgs } from 'node:util';
import { openFeedCopyRegistry } from '../src/market/feed-copy-registry.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    data: { type: 'string', multiple: true },
    copy: { type: 'string' },
    'confirm-purge': { type: 'boolean', default: false },
  },
});
const command = positionals[0] ?? 'inventory';
if (positionals.length > 1 || !['inventory', 'register', 'purge'].includes(command)) throw new Error('Use inventory, register, or purge');
const dirs = values.data?.length ? values.data : ['data'];
if (command === 'register' && (dirs.length !== 1 || !values.copy)) throw new Error('Register one existing copy with --copy and one --data directory');
if (command === 'purge' && !values['confirm-purge']) throw new Error('Purge requires --confirm-purge');
for (const dir of dirs) {
  const registry = openFeedCopyRegistry(dir);
  if (command === 'inventory') console.log(JSON.stringify({ data: dir, disabled: registry.isDisabled(), copies: registry.inventory() }));
  else if (command === 'register') { registry.registerExisting(values.copy!); console.log('Existing feed copy registered.'); }
  else { registry.purge(); console.log('Registered feed copies removed; feed polling remains disabled.'); }
}
