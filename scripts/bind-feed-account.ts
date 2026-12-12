import { parseArgs } from 'node:util';
import { Entry } from '../src/keyring.ts';
import { readAnthropicKey, readTypesafeKey } from '../src/secrets.ts';
import { setDeploymentBinding } from '../src/market/deployment-binding-store.ts';
import { readTiingoKey } from '../src/market/tiingo.ts';

const { values } = parseArgs({ options: {
  data: { type: 'string', default: 'data' },
  provider: { type: 'string' },
  'account-type': { type: 'string' },
  'account-evidence': { type: 'string' },
} });
if (values.provider !== 'anthropic-api' && values.provider !== 'typesafe' && values.provider !== 'tiingo') throw new Error('Provider must be anthropic-api, typesafe or tiingo');
if (!values['account-type']?.trim() || !values['account-evidence']?.trim()) throw new Error('Account type and written account-evidence reference are required');
const key = values.provider === 'anthropic-api' ? readAnthropicKey(Entry, process.env) : values.provider === 'typesafe' ? readTypesafeKey(Entry, process.env) : readTiingoKey(Entry);
if (!key) throw new Error('The selected model provider credential is not configured');
setDeploymentBinding(values.data, values.provider, values['account-type'], key, values['account-evidence']);
console.log('Deployment credential bound to the supplied account-evidence reference. Written dataset clearance remains required.');
