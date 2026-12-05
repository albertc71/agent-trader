// Copies the Finnhub key from FINNHUB_API_KEY into this app's Credential Manager entry. It prints
// the entry name only, never the value.
import { Entry } from '@napi-rs/keyring';
import { storeFinnhubKey } from '../src/secrets.ts';

try {
  console.log(`Stored Credential Manager entry ${storeFinnhubKey(Entry, process.env.FINNHUB_API_KEY ?? '')} under agent-trader`);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Key setup failed');
  process.exitCode = 1;
}
