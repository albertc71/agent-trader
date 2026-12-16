// Copies a Saxo application key (the AppKey of a PKCE application, sent as client_id) from one
// environment variable into its key store entry under agent-trader, once:
//   npm run keys:store-saxo -- sim    (SAXO_SIM_APP_KEY  -> saxo-sim-app-key)
//   npm run keys:store-saxo -- live   (SAXO_LIVE_APP_KEY -> saxo-live-app-key)
// The variable is read only here. Sessions read the key store alone, and no Saxo password is stored.
// It prints the entry name only, never the key.
import { Entry } from '../src/keyring.ts';
import { KEY_STORE, storeSaxoAppKey } from '../src/secrets.ts';

const environment = process.argv[2];
if (environment !== 'sim' && environment !== 'live') {
  console.error('Usage: npm run keys:store-saxo -- <sim|live>');
  process.exit(1);
}
const envName = environment === 'sim' ? 'SAXO_SIM_APP_KEY' : 'SAXO_LIVE_APP_KEY';
const key = (process.env[envName] ?? '').replace(/[\r\n]+$/, '');
if (key === '') {
  console.error(`${envName} is empty or not set`);
  process.exit(2);
}
try {
  console.log(`Stored ${KEY_STORE} entry ${storeSaxoAppKey(Entry, environment, key)} under agent-trader`);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Key setup failed');
  process.exit(4);
}
