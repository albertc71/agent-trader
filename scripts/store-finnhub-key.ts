// Copies the Finnhub key from FINNHUB_API_KEY into this app's Credential Manager entry. It prints
// the entry name only, never the value.
//
// A program given a secret may have its output kept private, so only the exit code tells what
// went wrong: 2 no value arrived, 3 the value has surrounding spaces, 4 the Credential Manager
// write failed. A key kept by pasting often ends in a line break, so trailing line breaks are
// dropped before the value is checked; other surrounding spaces are still refused.
import { Entry } from '@napi-rs/keyring';
import { storeFinnhubKey } from '../src/secrets.ts';

const key = (process.env.FINNHUB_API_KEY ?? '').replace(/[\r\n]+$/, '');

if (key === '') {
  console.error('FINNHUB_API_KEY is empty or not set');
  process.exitCode = 2;
} else if (key !== key.trim()) {
  console.error('The Finnhub key has surrounding spaces');
  process.exitCode = 3;
} else {
  try {
    console.log(`Stored Credential Manager entry ${storeFinnhubKey(Entry, key)} under agent-trader`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Key setup failed');
    process.exitCode = 4;
  }
}
